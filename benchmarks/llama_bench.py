#!/usr/bin/env python3
"""Run an isolated llama-bench process with AI Lab's existing resource guard."""

import argparse
import fcntl
import http.client
import json
import os
import re
import subprocess
import sys
import time
from pathlib import Path

from run import (BenchmarkError, Host, Ollama, aggregate, append_json, check_cold_budget,
                 ensure_idle, now, safety_reason, write_json)


def resolve_model(store, tag, client):
    # Explicit registry tags prevent paths outside the local model store.
    installed = next((model for model in client.json("/api/tags")["models"] if model["name"] == tag), None)
    if installed is None:
        raise BenchmarkError(f"{tag} is absent from the running Ollama inventory")
    name, separator, version = tag.rpartition(":")
    parts = name.split("/")
    if not separator or len(parts) not in {1, 2} or any(
        not re.fullmatch(r"[A-Za-z0-9_-][A-Za-z0-9_.-]*", part) for part in [*parts, version]
    ):
        raise BenchmarkError("Expected an explicit local registry model tag (model:tag or namespace/model:tag)")
    if len(parts) == 1:
        parts.insert(0, "library")
    manifest = store.joinpath("manifests", "registry.ollama.ai", *parts, version)
    layers = json.loads(manifest.read_text())["layers"]
    models = [layer for layer in layers if layer["mediaType"] == "application/vnd.ollama.image.model"]
    if len(models) != 1:
        raise BenchmarkError("Expected exactly one GGUF model layer")
    layer = models[0]
    if not re.fullmatch(r"sha256:[0-9a-f]{64}", layer["digest"]):
        raise BenchmarkError("Invalid model layer digest")
    blob = store / "blobs" / layer["digest"].replace(":", "-")
    with blob.open("rb") as stream:
        if stream.read(4) != b"GGUF" or blob.stat().st_size != layer["size"]:
            raise BenchmarkError("Model layer size or GGUF signature does not match the manifest")
    return {"name": tag, "digest": installed["digest"], "gguf_digest": layer["digest"],
            "size": layer["size"], "path": str(blob), "details": installed["details"]}


def verified_artifact(model, manifest):
    report = json.loads(manifest.read_text())
    source = report.get("source", {})
    if (report.get("verified") is not True or report.get("metadata_verified") is not True
            or source.get("name") != model["name"] or source.get("gguf_digest") != model["gguf_digest"]
            or f"sha256:{report.get('source_file_sha256')}" != model["gguf_digest"]):
        raise BenchmarkError("Derived artifact does not match the installed model's verified source")
    artifact = report["artifact"]
    path = Path(artifact["path"])
    stat = path.stat()
    if (stat.st_size != artifact["size"] or stat.st_mtime_ns != artifact["mtime_ns"]
            or not re.fullmatch(r"[0-9a-f]{64}", artifact["sha256"])):
        raise BenchmarkError("Derived artifact changed since verification; prepare or verify it again")
    with path.open("rb") as stream:
        if stream.read(4) != b"GGUF":
            raise BenchmarkError("Derived artifact is not a GGUF")
    return {**model, "original_gguf_path": model["path"], "original_gguf_size": model["size"],
            "path": str(path), "size": stat.st_size, "derived_sha256": artifact["sha256"],
            "verification_manifest": str(manifest.resolve()),
            "tokenizer_variant": report.get("tokenizer_variant", "original"),
            "metadata_changes": report.get("metadata_changes", [])}


def execute(args):
    binary = args.binary.resolve(strict=True)
    env = {**os.environ, "LD_LIBRARY_PATH": str(binary.parent)}
    version = subprocess.run([binary, "--version"], env=env, capture_output=True, text=True, timeout=15, check=True)
    devices = subprocess.run([binary, "--list-devices"], env=env, capture_output=True, text=True, timeout=15, check=True)
    if not re.search(rf"^\s*{re.escape(args.device)}:\s+AMD Radeon 890M", devices.stdout + devices.stderr, re.M):
        raise BenchmarkError(f"Expected Radeon 890M device {args.device} was not enumerated")

    client = Ollama("http://127.0.0.1:11434")
    ensure_idle(client)
    host = Host()
    model = resolve_model(args.model_store, args.model, client)
    if args.derived_manifest:
        model = verified_artifact(model, args.derived_manifest)
    initial = host.sample()
    check_cold_budget(initial, model, args)
    if reason := safety_reason(initial, initial, args):
        raise BenchmarkError(reason)

    command = [str(binary), "--offline", "-m", model["path"], "-dev", args.device,
               "-ngl", "99", "-fa", "off", "-ctk", "f16", "-ctv", "f16",
               "-t", "12", "-b", "512", "-ub", "512", "-lm", "mmap",
               "-p", str(args.prompt), "-n", str(args.generation),
               "-pg", f"{args.prompt},{args.generation}", "-r", str(args.repeats), "-o", "json", "--progress", "-v"]
    args.output.mkdir(parents=True, exist_ok=False)
    metadata = {"started_utc": now(), "model": model, "version": version.stdout + version.stderr,
                "devices": devices.stdout + devices.stderr, "command": command, "host": host.metadata(),
                "settings": {key: str(value) if isinstance(value, Path) else value for key, value in vars(args).items()}}
    write_json(args.output / "metadata.json", metadata)
    samples = [{"elapsed_s": 0, **initial}]
    failure = None
    started = time.monotonic()
    with (args.output / "bench.json").open("w") as stdout, (args.output / "runtime.log").open("w") as stderr:
        child = subprocess.Popen(command, env=env, stdout=stdout, stderr=stderr)
        next_check = started
        try:
            while child.poll() is None:
                elapsed = time.monotonic() - started
                sample = host.sample()
                samples.append({"elapsed_s": elapsed, **sample})
                failure = safety_reason(sample, initial, args)
                if failure or elapsed >= args.timeout:
                    raise BenchmarkError(failure or "llama-bench deadline exceeded")
                if time.monotonic() >= next_check:
                    next_check = time.monotonic() + 1
                    if client.residents():
                        raise BenchmarkError("Ollama became busy during the benchmark")
                time.sleep(args.interval)
            if child.returncode:
                raise BenchmarkError(f"llama-bench exited with {child.returncode}")
        except (OSError, ValueError, KeyError, BenchmarkError, http.client.HTTPException, KeyboardInterrupt) as error:
            failure = str(error) or "Interrupted by operator"
        finally:
            if child.poll() is None:
                child.terminate()
                try:
                    child.wait(timeout=5)
                except subprocess.TimeoutExpired:
                    child.kill()
                    child.wait()
    with (args.output / "samples.jsonl").open("w") as stream:
        for sample in samples:
            append_json(stream, sample)
    if failure is None:
        try:
            results = json.loads((args.output / "bench.json").read_text())
            if not isinstance(results, list) or not results:
                raise BenchmarkError("Missing benchmark result rows")
        except (ValueError, BenchmarkError) as error:
            failure = str(error)
    metadata.update({"finished_utc": now(), "elapsed_s": time.monotonic() - started,
                     "returncode": child.returncode, "failure": failure,
                     "memory_and_thermal": aggregate(samples), "final_host": host.sample()})
    write_json(args.output / "metadata.json", metadata)
    if failure:
        raise BenchmarkError(failure)
    print(f"Results: {args.output}")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--binary", type=Path, required=True)
    parser.add_argument("--device", choices=["Vulkan0", "ROCm0"], required=True)
    parser.add_argument("--model", default="gemma4:e2b")
    parser.add_argument("--model-store", type=Path, default=Path("/usr/share/ollama/.ollama/models"))
    parser.add_argument("--derived-manifest", type=Path, help="Use a verified text-only copy of the selected model")
    parser.add_argument("--prompt", type=int, default=512, choices=[128, 512, 2048])
    parser.add_argument("--generation", type=int, default=128, choices=[128, 256])
    parser.add_argument("--repeats", type=int, default=1, choices=[1, 3, 5])
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument("--timeout", type=int, default=240)
    parser.set_defaults(interval=0.25, start_ram_gib=2, min_ram_gib=1,
                        vram_reserve_gib=2, max_swap_growth_mib=256, max_temp_c=90)
    args = parser.parse_args()
    if args.timeout <= 0:
        parser.error("Timeout must be positive")
    try:
        lock_path = Path(f"/tmp/ai-lab-benchmark-{os.getuid()}.lock")
        with os.fdopen(os.open(lock_path, os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW, 0o600), "w") as lock:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            execute(args)
    except (OSError, ValueError, KeyError, BenchmarkError, http.client.HTTPException, subprocess.SubprocessError) as error:
        print(f"Benchmark stopped: {error}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
