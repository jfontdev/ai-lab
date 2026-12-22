#!/usr/bin/env python3
"""Measure native llama-server completions using AI Lab's literal-prompt corpus."""

import argparse
import fcntl
import http.client
import json
import os
import re
import socket
import subprocess
import sys
import threading
import time
from pathlib import Path

from llama_bench import resolve_model, verified_artifact
from run import (BenchmarkError, HERE, Host, Ollama, aggregate, append_json,
                 check_cold_budget, command as system_command, ensure_idle, make_plan, metrics, now,
                 safety_reason, sha256, summarize, tokenizer_probe_plan, write_json,
                 gemma4_text_prompt, quality_only_plan, quality_score, cold_warm_plan)


def sse_events(response):
    lines = []
    for raw in response:
        line = raw.decode("utf-8").rstrip("\r\n")
        if line.startswith("data:"):
            lines.append(line[5:].lstrip(" "))
        elif not line and lines:
            data = "\n".join(lines)
            lines = []
            if data == "[DONE]":
                return
            yield json.loads(data)
    if lines:
        data = "\n".join(lines)
        if data != "[DONE]":
            yield json.loads(data)


GEMMA4_CHANNEL_OPEN = "<|channel>"
GEMMA4_CHANNEL_CLOSE = "<channel|>"


class Gemma4VisibleText:
    """Discard marked thinking blocks in single-turn, tools-free chat."""

    def __init__(self):
        self.buffer = ""
        self.in_channel = False
        self.trim_after_channel = False

    def feed(self, text, done=False):
        self.buffer += text
        visible = []
        while self.buffer:
            if self.trim_after_channel:
                self.buffer = self.buffer.lstrip()
                if not self.buffer:
                    break
                self.trim_after_channel = False
            tag = GEMMA4_CHANNEL_CLOSE if self.in_channel else GEMMA4_CHANNEL_OPEN
            before, found, after = self.buffer.partition(tag)
            if found:
                if self.in_channel:
                    self.trim_after_channel = True
                else:
                    visible.append(before.rstrip())
                self.buffer = after
                self.in_channel = not self.in_channel
                continue
            if done:
                if not self.in_channel:
                    visible.append(self.buffer)
                self.buffer = ""
                break
            overlap = next((length for length in range(len(tag) - 1, 0, -1)
                            if self.buffer.endswith(tag[:length])), 0)
            boundary = len(self.buffer) - overlap
            if not self.in_channel:
                boundary = len(self.buffer[:boundary].rstrip())
                visible.append(self.buffer[:boundary])
            self.buffer = self.buffer[boundary:]
            break
        return "".join(visible)


def native_metrics(item):
    timings = item["timings"]
    prompt, cached = timings["prompt_n"], timings.get("cache_n")
    total = prompt + cached if isinstance(cached, int) else item.get("tokens_evaluated", prompt)
    terminal = {"prompt_eval_count": total, "prompt_eval_duration": round(timings["prompt_ms"] * 1e6),
                "eval_count": timings["predicted_n"], "eval_duration": round(timings["predicted_ms"] * 1e6),
                "done_reason": item.get("stop_type")}
    if isinstance(cached, int):
        terminal["prompt_eval_cached_count"] = cached
    result = metrics(terminal)
    # Native prompt_n counts evaluated tokens even when cache_n is unavailable.
    if cached is None and timings["prompt_ms"] > 0:
        result["prefill_tps"] = prompt * 1000 / timings["prompt_ms"]
        result["prefill_basis"] = "native-prompt-n"
        result["prompt_uncached_count"] = prompt
    return terminal, result


class ServerGuard:
    def __init__(self, process, host, ollama, initial, args):
        self.process, self.host, self.ollama, self.initial, self.args = process, host, ollama, initial, args
        self.started = time.monotonic()
        self.deadline = self.started + args.timeout
        self.samples = [{"elapsed_s": 0, **initial}]
        self.failure = None
        self.stopped = threading.Event()
        self.worker = threading.Thread(target=self.monitor, daemon=True)

    def monitor(self):
        next_check = self.started
        while not self.stopped.wait(self.args.interval):
            try:
                sample = self.host.sample()
                self.samples.append({"elapsed_s": time.monotonic() - self.started, **sample})
                reason = safety_reason(sample, self.initial, self.args)
                if reason or time.monotonic() >= self.deadline:
                    raise BenchmarkError(reason or "llama-server operation exceeded deadline")
                if time.monotonic() >= next_check:
                    next_check = time.monotonic() + 1
                    if self.ollama.residents():
                        raise BenchmarkError("Ollama became busy during isolated server experiment")
            except (OSError, ValueError, KeyError, BenchmarkError, http.client.HTTPException) as error:
                self.failure = str(error)
                if self.process.poll() is None:
                    self.process.terminate()
                return

    def check(self):
        if self.failure:
            raise BenchmarkError(self.failure)
        if self.process.poll() is not None:
            raise BenchmarkError(f"llama-server exited with {self.process.returncode}")

    def __enter__(self):
        self.worker.start()
        return self

    def __exit__(self, *_):
        self.stopped.set()
        if self.process.poll() is None:
            self.process.terminate()
            try:
                self.process.wait(timeout=5)
            except subprocess.TimeoutExpired:
                self.process.kill()
                self.process.wait()
        self.worker.join()


def wait_ready(client, guard):
    while True:
        guard.check()
        try:
            if client.json("/health").get("status") == "ok":
                return
        except (OSError, ValueError, BenchmarkError, http.client.HTTPException):
            pass
        time.sleep(0.25)


def request_completion(client, guard, case, model, args, request_id):
    guard.check()
    guard.deadline = time.monotonic() + args.timeout
    initial = guard.host.sample()
    sample_index = len(guard.samples)
    prompt = gemma4_text_prompt(case["prompt"]) if args.gemma4_chat else case["prompt"]
    tokens = client.json("/tokenize", {"content": prompt, "add_special": not args.explicit_token_ids,
                                      "parse_special": True})["tokens"]
    payload = {"prompt": tokens if args.explicit_token_ids else prompt, "n_predict": case["num_predict"], "stream": True,
               "cache_prompt": not args.disable_prompt_cache, "temperature": 0, "seed": args.seed, "top_k": 64,
               "top_p": 0.95, "min_p": 0, "repeat_penalty": 1.0, "id_slot": 0}
    record = {"request_id": request_id, "timestamp_utc": now(), "model": model["name"],
              "digest": model["digest"], "case": case, "prompt_sha256": sha256(case["prompt"]),
              "request": payload, "tokenized_prompt_count": len(tokens),
              "tokenized_prompt_sha256": sha256(json.dumps(tokens)), "ttft_first_s": None,
              "ttft_visible_s": None, "terminal": None, "status": "failed"}
    if args.gemma4_chat:
        payload["preserved_tokens"] = [GEMMA4_CHANNEL_OPEN, GEMMA4_CHANNEL_CLOSE]
        record["rendered_prompt"] = prompt
        record["rendered_prompt_sha256"] = sha256(prompt)
    connection = client.connection(timeout=args.timeout)
    started = time.monotonic()
    parts = []
    raw_parts = []
    visibility = Gemma4VisibleText() if args.gemma4_chat else None
    try:
        connection.request("POST", "/completion", json.dumps(payload).encode("utf-8"),
                           {"Content-Type": "application/json"})
        with connection.getresponse() as response:
            record["headers_s"] = time.monotonic() - started
            if response.status != 200:
                raise BenchmarkError(f"Native completion HTTP {response.status}")
            for item in sse_events(response):
                guard.check()
                if item.get("error"):
                    raise BenchmarkError(f"llama-server completion error: {item['error']}")
                content = item.get("content", "")
                if not isinstance(content, str):
                    raise BenchmarkError("Invalid native SSE content")
                if content and record["ttft_first_s"] is None:
                    record["ttft_first_s"] = time.monotonic() - started
                done = item.get("stop") is True
                if visibility is not None:
                    raw_parts.append(content)
                    content = visibility.feed(content, done=done)
                if content and record["ttft_visible_s"] is None:
                    record["ttft_visible_s"] = time.monotonic() - started
                parts.append(content)
                if done:
                    record["native_terminal"] = {key: item[key] for key in ("timings", "stop_type", "tokens_evaluated", "tokens_cached", "tokens_predicted", "truncated") if key in item}
                    terminal, measured = native_metrics(item)
                    record["terminal"] = terminal
                    record.update(measured)
                    if case["num_predict"] == 1:
                        record["generation_tps"] = None
                    record["status"] = "ok"
                    break
            if record["status"] != "ok":
                raise BenchmarkError("Native SSE stream ended without a terminal record")
    except (OSError, ValueError, KeyError, BenchmarkError, http.client.HTTPException, KeyboardInterrupt) as error:
        record["error"] = guard.failure or str(error) or "Interrupted"
    finally:
        connection.close()
        record["elapsed_s"] = time.monotonic() - started
        record["output"] = "".join(parts)
        if visibility is not None:
            record["raw_output"] = "".join(raw_parts)
        record["memory_and_thermal"] = aggregate([{"elapsed_s": 0, **initial}, *guard.samples[sample_index:]])
    if "scorer" in case and record["status"] == "ok":
        record["quality_score"] = quality_score(case, record["output"])
    return record


def campaign(args):
    ollama = Ollama("http://127.0.0.1:11434")
    ensure_idle(ollama)
    host = Host()
    model = resolve_model(args.model_store, args.model, ollama)
    if args.derived_manifest:
        model = verified_artifact(model, args.derived_manifest)
    initial = host.sample()
    check_cold_budget(initial, model, args)
    if reason := safety_reason(initial, initial, args):
        raise BenchmarkError(reason)
    with socket.socket() as test_socket:
        # A previous owned instance may leave loopback connections in TIME_WAIT.
        # SO_REUSEADDR still rejects an active listener on the selected port.
        test_socket.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        test_socket.bind(("127.0.0.1", args.port))
    binary = args.binary.resolve(strict=True)
    env = {key: value for key, value in os.environ.items() if not key.startswith("LLAMA_ARG_")}
    env["LD_LIBRARY_PATH"] = str(binary.parent)
    version = subprocess.run([binary, "--version"], env=env, capture_output=True, text=True, timeout=15, check=True)
    devices = subprocess.run([binary, "--list-devices"], env=env, capture_output=True, text=True, timeout=15, check=True)
    if not re.search(rf"^\s*{re.escape(args.device)}:\s+AMD Radeon 890M", devices.stdout + devices.stderr, re.M):
        raise BenchmarkError(f"Expected GPU {args.device} not enumerated")
    command = [str(binary), "--offline", "-m", model["path"], "-dev", args.device,
               "-ngl", "99", "-fa", "off", "-ctk", "f16", "-ctv", "f16", "-t", "12", "-tb", "12",
               "-b", "512", "-ub", "512", "-lm", "mmap", "-c", str(args.context), "-np", "1",
               "--host", "127.0.0.1", "--port", str(args.port), "--no-warmup", "--no-context-shift", "--fit", "off"]
    corpus = json.loads((HERE / "cases.json").read_text())
    plan = (tokenizer_probe_plan() if args.tokenizer_probe else
            list(make_plan(corpus, args.targets, args.limits, args.repeats, False)))
    if args.quality_only:
        plan = quality_only_plan(corpus, max(args.limits))
    elif args.cold_warm_only:
        plan = cold_warm_plan(plan, args.warm_repeats)
    args.output.mkdir(parents=True, exist_ok=False)
    metadata = {"schema_version": 1, "started_utc": now(), "runtime": "llama-server", "model": model,
                "version": version.stdout + version.stderr, "devices": devices.stdout + devices.stderr,
                "command": command, "host": host.metadata(), "corpus_sha256": sha256((HERE / "cases.json").read_text()),
                "runner_sha256": sha256(Path(__file__).read_text()), "planned_requests": len(plan),
                "git_commit": system_command("git", "-C", str(HERE.parent), "rev-parse", "HEAD"),
                "arguments": {key: str(value) if isinstance(value, Path) else value for key, value in vars(args).items()}}
    write_json(args.output / "metadata.json", metadata)
    client = Ollama(f"http://127.0.0.1:{args.port}")
    failure = None
    records = []
    with (args.output / "runtime.log").open("w") as log, (args.output / "requests.jsonl").open("w") as stream:
        started = time.monotonic()
        process = subprocess.Popen(command, env=env, stdout=log, stderr=subprocess.STDOUT)
        guard = ServerGuard(process, host, ollama, initial, args)
        try:
            with guard:
                wait_ready(client, guard)
                metadata["server_startup_s"] = time.monotonic() - started
                print(f"Server ready in {metadata['server_startup_s']:.2f} s", flush=True)
                for index, case in enumerate(plan, 1):
                    print(f"[{index}/{len(plan)}] {args.model} {args.device} {case['case_id']}", flush=True)
                    record = request_completion(client, guard, case, model, args, index)
                    records.append(record)
                    append_json(stream, record)
                    if record["status"] != "ok":
                        raise BenchmarkError(record["error"])
                    print(f"  {record.get('generation_tps')} tok/s; TTFT={record.get('ttft_visible_s')}s", flush=True)
        except (OSError, ValueError, KeyError, BenchmarkError, http.client.HTTPException, KeyboardInterrupt) as error:
            failure = guard.failure or str(error) or "Interrupted by operator"
        finally:
            summarize(args.output, records)
            with (args.output / "samples.jsonl").open("w") as samples:
                for sample in guard.samples:
                    append_json(samples, sample)
            metadata.update({"finished_utc": now(), "failure": failure, "completed_requests": len(records),
                             "memory_and_thermal": aggregate(guard.samples), "final_host": host.sample(),
                             "server_returncode": process.returncode})
            write_json(args.output / "metadata.json", metadata)
    if failure:
        raise BenchmarkError(failure)
    print(f"Results: {args.output}")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--binary", type=Path, required=True)
    parser.add_argument("--device", choices=["Vulkan0", "ROCm0"], required=True)
    parser.add_argument("--model", required=True)
    parser.add_argument("--model-store", type=Path, default=Path("/usr/share/ollama/.ollama/models"))
    parser.add_argument("--derived-manifest", type=Path)
    parser.add_argument("--port", type=int, default=18081)
    parser.add_argument("--targets", type=int, nargs="+", choices=[128, 512, 2048], default=[128, 512, 2048])
    parser.add_argument("--limits", type=int, nargs="+", choices=[32, 64, 128, 256], default=[128])
    parser.add_argument("--repeats", type=int, default=1, choices=[1, 3, 5])
    parser.add_argument("--gemma4-chat", action="store_true", help="Render a single Gemma 4 user turn using the pinned Ollama format")
    parser.add_argument("--quality-only", action="store_true", help="Run only the versioned quality cases")
    parser.add_argument("--explicit-token-ids", action="store_true",
                        help="Tokenize without automatic special tokens and pass the exact IDs to /completion")
    parser.add_argument("--tokenizer-probe", action="store_true", help="Check simple literal input token counts with one output token")
    parser.add_argument("--cold-warm-only", action="store_true", help="Only perform the first literal prompt and its identical warm repetitions")
    parser.add_argument("--warm-repeats", type=int, default=1, help="Number of identical warm requests in a cold-warm-only plan")
    parser.add_argument("--disable-prompt-cache", action="store_true", help="Disable prompt cache reuse for native completion requests")
    parser.add_argument("--context", type=int, default=4096)
    parser.add_argument("--seed", type=int, default=42)
    parser.add_argument("--timeout", type=int, default=240)
    parser.add_argument("--output", type=Path, required=True)
    parser.set_defaults(interval=0.25, min_ram_gib=1, start_ram_gib=2, vram_reserve_gib=2,
                        max_swap_growth_mib=256, max_temp_c=90)
    args = parser.parse_args()
    if args.gemma4_chat and (not args.explicit_token_ids or not args.model.startswith("gemma4:")):
        parser.error("Gemma 4 chat requires a Gemma 4 model and --explicit-token-ids")
    if args.quality_only and (args.tokenizer_probe or args.cold_warm_only):
        parser.error("Choose quality-only or a reduced performance plan")
    if args.tokenizer_probe and args.cold_warm_only:
        parser.error("Choose either tokenizer-probe or cold-warm-only")
    if args.warm_repeats < 1 or (args.warm_repeats != 1 and not args.cold_warm_only):
        parser.error("Positive --warm-repeats requires --cold-warm-only when greater than one")
    if args.timeout <= 0 or args.context < max(args.targets) + max(args.limits) + 128:
        parser.error("Positive timeout and adequate context required")
    try:
        lock_path = Path(f"/tmp/ai-lab-benchmark-{os.getuid()}.lock")
        with os.fdopen(os.open(lock_path, os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW, 0o600), "w") as lock:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            campaign(args)
    except (OSError, ValueError, KeyError, BenchmarkError, http.client.HTTPException, subprocess.SubprocessError) as error:
        print(f"Benchmark stopped: {error}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
