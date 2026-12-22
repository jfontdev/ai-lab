#!/usr/bin/env python3
"""Copy and verify the text tensors of AI Lab's audited Gemma 4 GGUFs."""

import argparse
import collections
import fcntl
import gc
import hashlib
import http.client
import json
import os
import sys
import threading
import time
from pathlib import Path
from types import SimpleNamespace

import gguf

from llama_bench import resolve_model
from run import (BenchmarkError, GIB, Host, Ollama, aggregate, append_json, ensure_idle,
                 now, safety_reason, write_json)


EXPECTED = {
    "gemma4:e2b": (601, {"a": 749, "v": 658, "mm": 4}),
    "gemma4:e4b": (720, {"a": 749, "v": 658, "mm": 4}),
    "gemma4:26b": (658, {"v": 355, "mm": 1}),
}
CHUNK_SIZE = 4 * 1024**2
TOKENIZER_MODEL_KEY = "tokenizer.ggml.model"


class CopyGuard:
    """Observe host conditions while the GGUF reader/writer performs disk I/O."""

    def __init__(self, client, host):
        self.client = client
        self.host = host
        self.initial = host.sample()
        self.started = time.monotonic()
        self.samples = [{"elapsed_s": 0, **self.initial}]
        self.stop = threading.Event()
        self.failure = None
        self.limits = SimpleNamespace(min_ram_gib=1, max_swap_growth_mib=256,
                                      vram_reserve_gib=2, max_temp_c=90)
        self.thread = threading.Thread(target=self.monitor, daemon=True)

    def __enter__(self):
        if self.initial["ram_available_bytes"] < 2 * GIB:
            raise BenchmarkError("Insufficient system RAM to prepare GGUF")
        if reason := safety_reason(self.initial, self.initial, self.limits):
            raise BenchmarkError(reason)
        self.thread.start()
        return self

    def __exit__(self, *_):
        self.stop.set()
        self.thread.join()

    def monitor(self):
        next_check = self.started
        while not self.stop.wait(0.25):
            try:
                sample = self.host.sample()
                self.samples.append({"elapsed_s": time.monotonic() - self.started, **sample})
                reason = safety_reason(sample, self.initial, self.limits)
                if reason:
                    self.failure = reason
                    return
                if time.monotonic() >= next_check:
                    next_check = time.monotonic() + 1
                    if self.client.residents():
                        self.failure = "Ollama became busy while preparing the artifact"
                        return
            except (OSError, ValueError, KeyError, BenchmarkError, http.client.HTTPException) as error:
                self.failure = f"Monitoring failed: {error}"
                return

    def check(self):
        if self.failure:
            raise BenchmarkError(self.failure)


def tensor_hash(stream, tensor, guard):
    # Read bounded chunks after releasing the GGUFReader's memory maps.
    stream.seek(tensor["offset"])
    remaining = tensor["bytes"]
    digest = hashlib.sha256()
    while remaining:
        guard.check()
        block = stream.read(min(CHUNK_SIZE, remaining))
        if not block:
            raise BenchmarkError(f"Unexpected end of tensor {tensor['name']}")
        digest.update(block)
        remaining -= len(block)
    return digest.hexdigest()


def file_hash(path, guard):
    digest = hashlib.sha256()
    with path.open("rb") as stream:
        sequential_hint(stream)
        while block := stream.read(CHUNK_SIZE):
            guard.check()
            digest.update(block)
    return digest.hexdigest()


def sequential_hint(stream):
    # Advise Linux that this is a one-off sequential read. Avoid forcing any
    # cache eviction, in particular on Ollama's original model files.
    if hasattr(os, "posix_fadvise") and hasattr(os, "POSIX_FADV_NOREUSE"):
        os.posix_fadvise(stream.fileno(), 0, 0, os.POSIX_FADV_NOREUSE)


def field_hashes(reader):
    hashes = {}
    for name, field in reader.fields.items():
        if name.startswith("GGUF."):
            continue
        digest = hashlib.sha256()
        for part in field.parts:
            digest.update(memoryview(part).cast("B"))
        hashes[name] = digest.hexdigest()
    return hashes


def select_tensors(reader, tag):
    expected_count, expected_removed = EXPECTED[tag]
    if reader.get_field(gguf.Keys.General.ARCHITECTURE).contents() != "gemma4":
        raise BenchmarkError("Expected Gemma 4 architecture")
    removed = collections.Counter()
    selected = []
    for tensor in reader.tensors:
        prefix = tensor.name.partition(".")[0]
        if prefix in {"a", "v", "mm"}:
            removed[prefix] += 1
        else:
            selected.append(tensor)
    if len(selected) != expected_count or dict(removed) != expected_removed:
        raise BenchmarkError("Tensor inventory differs from the audited combined GGUF")
    return selected, dict(removed)


def tensor_identity(tensor):
    return {"name": tensor.name, "type": tensor.tensor_type.name,
            "shape": [int(dim) for dim in tensor.shape], "bytes": int(tensor.n_bytes)}


def write_text_gguf(reader, selected, source_path, path, guard, native_tokenizer=False):
    if native_tokenizer:
        model = reader.get_field(TOKENIZER_MODEL_KEY)
        pre = reader.get_field("tokenizer.ggml.pre")
        merges = reader.get_field("tokenizer.ggml.merges")
        if (model is None or model.contents() != "llama" or pre is None or pre.contents() != "gemma4"
                or merges is None or not merges.data):
            raise BenchmarkError("Native Gemma tokenizer requires the audited BPE vocabulary and merge ranks")
    writer = gguf.GGUFWriter(path, arch="gemma4", endianess=reader.endianess)
    try:
        for name, field in reader.fields.items():
            if name == gguf.Keys.General.ARCHITECTURE or name.startswith("GGUF."):
                continue
            if name == gguf.Keys.General.ALIGNMENT:
                writer.add_custom_alignment(reader.alignment)
                continue
            value_type = field.types[0]
            sub_type = field.types[-1] if value_type == gguf.GGUFValueType.ARRAY else None
            value = "gemma4" if native_tokenizer and name == TOKENIZER_MODEL_KEY else field.contents()
            writer.add_key_value(name, value, value_type, sub_type=sub_type)
        for tensor in selected:
            writer.add_tensor_info(tensor.name, tensor.data.shape, tensor.data.dtype,
                                   tensor.data.nbytes, tensor.tensor_type)
        guard.check()
        writer.write_header_to_file()
        writer.write_kv_data_to_file()
        writer.write_ti_data_to_file()
    finally:
        writer.close()
    # GGUFWriter has emitted the typed descriptors and aligned relative offsets.
    # Stream exactly the described bytes rather than touching large mmap views.
    with source_path.open("rb") as source, path.open("ab") as target:
        sequential_hint(source)
        alignment = int(reader.alignment)
        target.write(bytes((-target.tell()) % alignment))
        for tensor in selected:
            source.seek(int(tensor.data_offset))
            remaining = int(tensor.n_bytes)
            while remaining:
                guard.check()
                block = source.read(min(CHUNK_SIZE, remaining))
                if not block:
                    raise BenchmarkError(f"Unexpected end of tensor {tensor.name}")
                target.write(block)
                remaining -= len(block)
            target.write(bytes((-int(tensor.n_bytes)) % alignment))
        guard.check()


def snapshot(reader, tensors):
    return {"endianess": reader.endianess, "alignment": reader.alignment,
            "fields": field_hashes(reader),
            "tokenizer_model": (reader.get_field(TOKENIZER_MODEL_KEY).contents()
                                if reader.get_field(TOKENIZER_MODEL_KEY) else None),
            "tensors": [{**tensor_identity(t), "offset": int(t.data_offset)} for t in tensors]}


def verify_text_gguf(source_path, expected, path, guard, native_tokenizer=False):
    output = gguf.GGUFReader(path, "r")
    actual = snapshot(output, output.tensors)
    del output
    gc.collect()
    if actual["endianess"] != expected["endianess"] or actual["alignment"] != expected["alignment"]:
        raise BenchmarkError("GGUF alignment or endianness changed")
    changed = sorted(key for key in expected["fields"].keys() | actual["fields"].keys()
                     if expected["fields"].get(key) != actual["fields"].get(key))
    allowed = [TOKENIZER_MODEL_KEY] if native_tokenizer else []
    if changed != allowed or (native_tokenizer and (expected["tokenizer_model"] != "llama"
                                                     or actual["tokenizer_model"] != "gemma4")):
        raise BenchmarkError(f"Unexpected GGUF metadata changes: {changed}")
    source_tensors, copied_tensors = expected["tensors"], actual["tensors"]
    identity = lambda value: {key: item for key, item in value.items() if key != "offset"}
    if [identity(t) for t in source_tensors] != [identity(t) for t in copied_tensors]:
        raise BenchmarkError("Copied tensor names, types, shapes or byte lengths differ")
    checked = []
    with source_path.open("rb") as original, path.open("rb") as derived:
        sequential_hint(original)
        sequential_hint(derived)
        for source, copied in zip(source_tensors, copied_tensors):
            expected_hash = tensor_hash(original, source, guard)
            actual_hash = tensor_hash(derived, copied, guard)
            if expected_hash != actual_hash:
                raise BenchmarkError(f"Tensor SHA-256 mismatch: {source['name']}")
            checked.append({**identity(source), "source_sha256": expected_hash, "derived_sha256": actual_hash})
    return checked


def derive(args):
    client = Ollama("http://127.0.0.1:11434")
    ensure_idle(client)
    model = resolve_model(args.model_store, args.model, client)
    source = Path(model["path"])
    original_stat = source.stat()
    output = args.output.resolve()
    if output.is_relative_to(args.model_store.resolve()):
        raise BenchmarkError("Derived artifacts must be outside the Ollama model store")
    partial = output / "text.gguf.partial"
    final = output / "text.gguf"
    report = {"started_utc": now(), "source": model, "verified": False, "failure": None,
              "tokenizer_variant": "gemma4-bpe" if args.native_gemma_tokenizer else "original",
              "metadata_changes": [{"key": TOKENIZER_MODEL_KEY, "from": "llama", "to": "gemma4"}]
                                  if args.native_gemma_tokenizer else []}
    if args.resume:
        previous = json.loads((output / "verification.json").read_text())
        if (previous.get("verified") or previous.get("source", {}).get("gguf_digest") != model["gguf_digest"]
                or previous.get("tokenizer_variant", "original") != report["tokenizer_variant"]
                or not partial.is_file() or final.exists()):
            raise BenchmarkError("Resume requires a failed verification of this model and an existing partial GGUF")
        attempt = len(list(output.glob("verification-aborted-*.json"))) + 1
        archived = output / f"verification-aborted-{attempt}.json"
        (output / "verification.json").rename(archived)
        (output / "samples.jsonl").rename(output / f"samples-aborted-{attempt}.jsonl")
        report["resumed_from"] = str(archived)
    else:
        output.mkdir(parents=True, exist_ok=False)
    guard = CopyGuard(client, Host())
    try:
        with guard:
            reader = gguf.GGUFReader(source, "r")
            selected, removed = select_tensors(reader, args.model)
            report.update({"source_tensor_count": len(reader.tensors), "removed_tensors": removed,
                           "retained_tensor_count": len(selected),
                           "retained_tensor_bytes": sum(int(t.n_bytes) for t in selected)})
            if not args.resume:
                print(f"Copying {len(selected)} text tensors ({report['retained_tensor_bytes']} bytes)", flush=True)
                write_text_gguf(reader, selected, source, partial, guard, args.native_gemma_tokenizer)
            else:
                print("Resuming verification of the preserved partial GGUF", flush=True)
            expected = snapshot(reader, selected)
            del selected, reader
            gc.collect()
            print("Validating metadata and SHA-256 of every retained tensor", flush=True)
            report["tensors"] = verify_text_gguf(source, expected, partial, guard, args.native_gemma_tokenizer)
            # Validate the original content-addressed blob, too, using a bounded read.
            original_hash = file_hash(source, guard)
            if f"sha256:{original_hash}" != model["gguf_digest"]:
                raise BenchmarkError("Source file hash differs from the Ollama manifest")
            derived_hash = file_hash(partial, guard)
            guard.check()
            after = source.stat()
            if (after.st_ino, after.st_size, after.st_mtime_ns) != (original_stat.st_ino, original_stat.st_size, original_stat.st_mtime_ns):
                raise BenchmarkError("Original GGUF changed during derivation")
            partial.rename(final)
            report["artifact"] = {"path": str(final), "size": final.stat().st_size,
                                  "mtime_ns": final.stat().st_mtime_ns, "sha256": derived_hash}
            report["metadata_verified"] = True
            report["source_file_sha256"] = original_hash
            report["verified"] = True
    except (OSError, ValueError, KeyError, BenchmarkError, KeyboardInterrupt) as error:
        report["failure"] = str(error) or "Interrupted by operator"
    finally:
        report["finished_utc"] = now()
        report["memory_and_thermal"] = aggregate(guard.samples)
        with (output / "samples.jsonl").open("w") as stream:
            for sample in guard.samples:
                append_json(stream, sample)
        write_json(output / "verification.json", report)
    if not report["verified"]:
        raise BenchmarkError(report["failure"] or "Artifact verification failed")
    print(f"Verified text GGUF: {final}")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--model", choices=list(EXPECTED), required=True)
    parser.add_argument("--model-store", type=Path, default=Path("/usr/share/ollama/.ollama/models"))
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument("--native-gemma-tokenizer", action="store_true",
                        help="Change only tokenizer.ggml.model from llama to gemma4, verified explicitly")
    parser.add_argument("--resume", action="store_true", help="Verify an existing partial artifact without rewriting it")
    args = parser.parse_args()
    try:
        lock_path = Path(f"/tmp/ai-lab-benchmark-{os.getuid()}.lock")
        with os.fdopen(os.open(lock_path, os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW, 0o600), "w") as lock:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            derive(args)
    except (OSError, ValueError, KeyError, BenchmarkError, http.client.HTTPException) as error:
        print(f"Derivation stopped: {error}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
