#!/usr/bin/env python3
"""Compare Gemma 4 vocabulary-only tokenization against pinned reference vectors."""

import argparse
import gc
import json
import os
import re
import subprocess
import sys
from pathlib import Path

import gguf

from derive_gemma_text import field_hashes
from llama_bench import resolve_model
from run import BenchmarkError, Ollama, ensure_idle, now, sha256, write_json


MODEL_KEY = "tokenizer.ggml.model"
PRE_KEY = "tokenizer.ggml.pre"


def reference_cases(path):
    # The pinned Go fixture uses quoted strings or raw backtick strings and decimal IDs.
    pattern = r'\{name:\s*"([^"\n]+)",\s*input:\s*("(?:\\.|[^"\\])*"|`[^`]*`),\s*want:\s*\[\]int32\{([^}]*)\}\}'
    cases = []
    for name, encoded, tokens in re.findall(pattern, path.read_text()):
        prompt = encoded[1:-1] if encoded.startswith("`") else json.loads(encoded)
        cases.append({"name": name, "prompt": prompt, "expected_ids": [int(t) for t in tokens.split(",") if t.strip()]})
    if not cases:
        raise BenchmarkError("No tokenizer reference vectors found")
    return cases


def create_vocab(source, output):
    reader = gguf.GGUFReader(source, "r")
    if (reader.get_field(MODEL_KEY).contents() != "llama"
            or reader.get_field(PRE_KEY).contents() != "gemma4"):
        raise BenchmarkError("Expected the audited Ollama Gemma tokenizer metadata")
    merges = reader.get_field("tokenizer.ggml.merges")
    if merges is None or not merges.data:
        raise BenchmarkError("Gemma 4 BPE requires merge ranks")
    merge_count = len(merges.data)
    expected = field_hashes(reader)
    writer = gguf.GGUFWriter(output, arch="gemma4", endianess=reader.endianess)
    try:
        for name, field in reader.fields.items():
            if name == gguf.Keys.General.ARCHITECTURE or name.startswith("GGUF."):
                continue
            if name == gguf.Keys.General.ALIGNMENT:
                writer.add_custom_alignment(int(reader.alignment))
                continue
            value_type = field.types[0]
            subtype = field.types[-1] if value_type == gguf.GGUFValueType.ARRAY else None
            writer.add_key_value(name, "gemma4" if name == MODEL_KEY else field.contents(), value_type, sub_type=subtype)
        writer.write_header_to_file()
        writer.write_kv_data_to_file()
        writer.write_ti_data_to_file()
    finally:
        writer.close()
    alignment = int(reader.alignment)
    del reader
    gc.collect()
    with output.open("ab") as stream:
        stream.write(bytes((-stream.tell()) % alignment))
    copied = gguf.GGUFReader(output, "r")
    actual = field_hashes(copied)
    changed = sorted(key for key in expected.keys() | actual.keys() if expected.get(key) != actual.get(key))
    if changed != [MODEL_KEY] or copied.tensors or copied.get_field(MODEL_KEY).contents() != "gemma4":
        raise BenchmarkError(f"Unexpected vocabulary metadata changes: {changed}")
    return {"metadata_changes": changed, "merge_count": merge_count, "tensor_count": 0}


def tokenize(binary, model, text):
    env = {**os.environ, "LD_LIBRARY_PATH": str(binary.parent)}
    result = subprocess.run([binary, "--offline", "-m", model, "--stdin", "--ids", "--no-bos", "--no-escape"],
                            input=text, capture_output=True, text=True, env=env, timeout=30, check=True)
    return json.loads(result.stdout.strip())


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--binary", type=Path, required=True)
    parser.add_argument("--reference", type=Path, required=True)
    parser.add_argument("--model", default="gemma4:e2b")
    parser.add_argument("--output", type=Path, required=True)
    args = parser.parse_args()
    try:
        client = Ollama("http://127.0.0.1:11434")
        ensure_idle(client)
        model = resolve_model(Path("/usr/share/ollama/.ollama/models"), args.model, client)
        source = Path(model["path"])
        args.output.mkdir(parents=True, exist_ok=False)
        alternative = args.output / "vocab-native.gguf"
        report = {"started_utc": now(), "model": model, "reference_sha256": sha256(args.reference.read_text()),
                  "reference_file": str(args.reference), "variant": create_vocab(source, alternative), "cases": []}
        for case in reference_cases(args.reference):
            before = tokenize(args.binary, source, case["prompt"])
            after = tokenize(args.binary, alternative, case["prompt"])
            report["cases"].append({**case, "original_ids": before, "native_ids": after,
                                    "original_match": before == case["expected_ids"],
                                    "native_match": after == case["expected_ids"]})
        report["finished_utc"] = now()
        report["counts"] = {"cases": len(report["cases"]),
                            "original_matches": sum(c["original_match"] for c in report["cases"]),
                            "native_matches": sum(c["native_match"] for c in report["cases"])}
        write_json(args.output / "audit.json", report)
        print(json.dumps(report["counts"]))
        for case in report["cases"]:
            if not case["native_match"]:
                print(case["name"], case["expected_ids"], case["native_ids"])
    except (OSError, ValueError, KeyError, BenchmarkError, subprocess.SubprocessError) as error:
        print(f"Tokenizer audit stopped: {error}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
