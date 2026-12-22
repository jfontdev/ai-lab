#!/usr/bin/env python3
"""Sequential, resource-monitored inference benchmarks for a local Ollama API."""

import argparse
import csv
import fcntl
import hashlib
import http.client
import json
import math
import os
import platform
import re
import shlex
import socket
import statistics
import subprocess
import sys
import threading
import time
from datetime import datetime, timezone
from pathlib import Path
from urllib.parse import urlsplit


HERE = Path(__file__).resolve().parent
GIB = 1024**3
MIB = 1024**2
DEFAULT_MODELS = ["gemma4:e2b", "gemma4:e4b", "gemma4:26b"]
TERMINAL_FIELDS = (
    "model", "done_reason", "total_duration", "load_duration",
    "prompt_eval_count", "prompt_eval_cached_count", "prompt_eval_duration",
    "eval_count", "eval_duration",
)
SERVICE_ENV = {
    "OLLAMA_VULKAN", "OLLAMA_LLM_LIBRARY", "OLLAMA_CONTEXT_LENGTH",
    "OLLAMA_NUM_PARALLEL", "OLLAMA_MAX_LOADED_MODELS", "OLLAMA_MAX_QUEUE",
    "OLLAMA_KEEP_ALIVE", "OLLAMA_FLASH_ATTENTION", "OLLAMA_KV_CACHE_TYPE",
    "OLLAMA_GPU_OVERHEAD", "HIP_VISIBLE_DEVICES", "ROCR_VISIBLE_DEVICES",
    "HSA_OVERRIDE_GFX_VERSION", "GGML_VK_VISIBLE_DEVICES",
}


class BenchmarkError(Exception):
    pass


def now():
    return datetime.now(timezone.utc).isoformat()


def sha256(text):
    return hashlib.sha256(text.encode("utf-8")).hexdigest()


def write_json(path, value):
    path.write_text(json.dumps(value, ensure_ascii=False, indent=2) + "\n")


def append_json(stream, value):
    stream.write(json.dumps(value, ensure_ascii=False) + "\n")
    stream.flush()


def command(*args):
    try:
        result = subprocess.run(args, text=True, capture_output=True, timeout=5, check=False)
        return result.stdout.strip() if result.returncode == 0 else None
    except (OSError, subprocess.TimeoutExpired):
        return None


def read_text(path):
    try:
        return Path(path).read_text().strip()
    except OSError:
        return None


def number(path, scale=1):
    value = read_text(path)
    try:
        return int(value) / scale if scale != 1 else int(value)
    except (TypeError, ValueError):
        return None


def sensor_path(name):
    for path in Path("/sys/class/hwmon").glob("hwmon*/name"):
        if read_text(path) == name:
            return path.parent
    return None


class Host:
    def __init__(self):
        self.gpu = next((p for p in sorted(Path("/sys/class/drm").glob("card[0-9]*/device"))
                         if (p / "mem_info_vram_total").is_file()), None)
        self.gpu_sensor = sensor_path("amdgpu")
        self.cpu_sensor = sensor_path("k10temp")
        self.dimm_sensors = [path.parent for path in Path("/sys/class/hwmon").glob("hwmon*/name")
                             if read_text(path) == "spd5118"]

    def sample(self):
        mem = {}
        for line in Path("/proc/meminfo").read_text().splitlines():
            key, _, value = line.partition(":")
            if key in {"MemTotal", "MemAvailable", "SwapTotal", "SwapFree"}:
                mem[key] = int(value.split()[0]) * 1024
        sample = {
            "ram_total_bytes": mem["MemTotal"],
            "ram_available_bytes": mem["MemAvailable"],
            "swap_used_bytes": mem["SwapTotal"] - mem["SwapFree"],
            "load_1m": os.getloadavg()[0],
            "cpu0_clock_mhz": number("/sys/devices/system/cpu/cpu0/cpufreq/scaling_cur_freq", 1000),
        }
        if self.gpu:
            for label, file in (
                ("vram_total_bytes", "mem_info_vram_total"),
                ("vram_used_bytes", "mem_info_vram_used"),
                ("gtt_total_bytes", "mem_info_gtt_total"),
                ("gtt_used_bytes", "mem_info_gtt_used"),
                ("gpu_busy_pct", "gpu_busy_percent"),
            ):
                sample[label] = number(self.gpu / file)
        if self.gpu_sensor:
            sample["gpu_temp_c"] = number(self.gpu_sensor / "temp1_input", 1000)
            sample["gpu_power_w"] = number(self.gpu_sensor / "power1_average", 1000000)
            sample["gpu_clock_mhz"] = number(self.gpu_sensor / "freq1_input", 1000000)
        if self.cpu_sensor:
            sample["cpu_temp_c"] = number(self.cpu_sensor / "temp1_input", 1000)
        if self.dimm_sensors:
            readings = [number(path / "temp1_input", 1000) for path in self.dimm_sensors]
            limits = [number(path / "temp1_max", 1000) for path in self.dimm_sensors]
            sample["dimm_temp_c"] = max((value for value in readings if value is not None), default=None)
            sample["dimm_temp_limit_c"] = min((value for value in limits if value is not None and value > 0), default=None)
        return sample

    def metadata(self):
        packages = command("dpkg-query", "-W", "-f=${Package} ${Version}\\n",
                           "mesa-vulkan-drivers", "libvulkan1", "libdrm-amdgpu1", "linux-firmware")
        env = command("systemctl", "show", "ollama", "-p", "Environment", "--value")
        allowed_env = {}
        for entry in shlex.split(env or ""):
            key, _, value = entry.partition("=")
            if key in SERVICE_ENV:
                allowed_env[key] = value
        cpu = next((line.partition(":")[2].strip()
                    for line in Path("/proc/cpuinfo").read_text().splitlines()
                    if line.startswith("model name")), None)
        return {
            "kernel": platform.release(), "architecture": platform.machine(),
            "os": platform.freedesktop_os_release().get("PRETTY_NAME"),
            "cpu": cpu, "logical_cpus": os.cpu_count(),
            "system_product": read_text("/sys/class/dmi/id/product_name"),
            "bios_version": read_text("/sys/class/dmi/id/bios_version"),
            "gpu_pci_device": str(self.gpu.resolve().name) if self.gpu else None,
            "gpu_vendor": read_text(self.gpu / "vendor") if self.gpu else None,
            "gpu_device": read_text(self.gpu / "device") if self.gpu else None,
            "packages": packages, "ollama_explicit_service_environment": allowed_env,
            "initial": self.sample(),
        }


class Ollama:
    def __init__(self, base_url):
        url = urlsplit(base_url)
        if (url.scheme != "http" or url.hostname not in {"127.0.0.1", "localhost", "::1"}
                or url.username or url.password or url.path not in {"", "/"}
                or url.query or url.fragment):
            raise BenchmarkError("Use a local HTTP loopback Ollama URL, without credentials or path")
        self.hostname = url.hostname
        self.port = url.port or 11434
        self.base_url = base_url.rstrip("/")

    def connection(self, timeout=5):
        return http.client.HTTPConnection(self.hostname, self.port, timeout=timeout)

    def json(self, path, body=None):
        connection = self.connection()
        try:
            connection.request("POST" if body is not None else "GET", path,
                               body=json.dumps(body).encode() if body is not None else None,
                               headers={"Content-Type": "application/json"})
            with connection.getresponse() as response:
                if response.status != 200:
                    raise BenchmarkError(f"{path}: HTTP {response.status}")
                return json.load(response)
        finally:
            connection.close()

    def residents(self):
        models = self.json("/api/ps")["models"]
        return [{key: model.get(key) for key in ("name", "model", "digest", "size", "size_vram", "context_length")}
                for model in models]


def same_model(resident, model):
    return (resident.get("digest") == model["digest"]
            and model["name"] in {resident.get("name"), resident.get("model")})


def ensure_idle(client, timeout=0):
    deadline = time.monotonic() + timeout
    while client.residents():
        if time.monotonic() >= deadline:
            raise BenchmarkError("Ollama already has a resident model; allow its session to finish before benchmarking")
        time.sleep(0.5)


def safety_reason(sample, initial, args):
    if sample["ram_available_bytes"] < args.min_ram_gib * GIB:
        return "RAM available below threshold"
    if sample["swap_used_bytes"] - initial["swap_used_bytes"] > args.max_swap_growth_mib * MIB:
        return "swap growth above threshold"
    total, used = sample.get("vram_total_bytes"), sample.get("vram_used_bytes")
    if total is not None and used is not None and total - used < args.vram_reserve_gib * GIB:
        return "dedicated GPU memory headroom below threshold"
    for key in ("cpu_temp_c", "gpu_temp_c"):
        if sample.get(key) is not None and sample[key] >= args.max_temp_c:
            return f"{key} reached threshold"
    dimm, dimm_limit = sample.get("dimm_temp_c"), sample.get("dimm_temp_limit_c")
    if dimm is not None and dimm_limit is not None and dimm >= dimm_limit:
        return "DIMM temperature reached sensor high threshold"
    return None


def check_cold_budget(sample, model, args):
    if sample["ram_available_bytes"] < args.start_ram_gib * GIB:
        raise BenchmarkError("Insufficient available system RAM to load a model")
    total, used = sample.get("vram_total_bytes"), sample.get("vram_used_bytes")
    if total is None or used is None:
        raise BenchmarkError("GPU memory counters unavailable; cannot validate the cold-load budget")
    if model["size"] + args.vram_reserve_gib * GIB > total - used:
        raise BenchmarkError(f"{model['name']} exceeds the estimated dedicated GPU memory budget")


def performance_prompt(corpus, target, identifier):
    paragraph = corpus["performance"]["paragraph"]
    # English prose is approximately one token per word for these models. Record
    # the runtime's actual token counts instead of assuming this estimate is exact.
    repetitions = {128: 2, 512: 11, 2048: 47}[target]
    passages = "\n".join(f"Note {i + 1}: {paragraph}" for i in range(repetitions))
    return (f"Benchmark case {identifier}. Ignore the identifier.\n{passages}\n\n"
            + corpus["performance"]["instruction"])


def make_plan(corpus, targets, limits, repeats, quality):
    first = performance_prompt(corpus, targets[0], "initial")
    yield {"case_id": "cold", "phase": "cold", "target_prompt_tokens": targets[0],
           "repetition": 1, "prompt": first, "num_predict": limits[0]}
    yield {"case_id": "warm-same-prompt", "phase": "warm-same-prompt",
           "target_prompt_tokens": targets[0], "repetition": 1,
           "prompt": first, "num_predict": limits[0]}
    for target in targets:
        for limit in limits:
            for repetition in range(1, repeats + 1):
                identifier = f"{target}-{limit}-{repetition}"
                yield {"case_id": f"perf-{target}-{limit}", "phase": "warm-varied-prompt",
                       "target_prompt_tokens": target, "repetition": repetition,
                       "prompt": performance_prompt(corpus, target, identifier), "num_predict": limit}
    if quality:
        for case in corpus["quality"]:
            yield {"case_id": case["id"], "phase": "quality", "repetition": 1,
                   "prompt": case["prompt"], "num_predict": max(limits),
                   "scorer": case["scorer"], "expected": case["expected"]}


def cold_warm_plan(plan, warm_repeats):
    cold, warm = plan[:2]
    return [cold, *[{**warm, "repetition": repetition}
                    for repetition in range(1, warm_repeats + 1)]]


def gemma4_text_prompt(prompt):
    """Single user turn, no tools, images or thinking, matching Ollama v0.20.5."""
    return "<bos><|turn>user\n" + prompt.strip() + "<turn|>\n<|turn>model\n"


def quality_only_plan(corpus, limit):
    return [{"case_id": case["id"], "phase": "cold" if index == 0 else "quality",
             "repetition": 1, "prompt": case["prompt"], "num_predict": limit,
             "scorer": case["scorer"], "expected": case["expected"]}
            for index, case in enumerate(corpus["quality"])]


def tokenizer_probe_plan():
    # A single generated token keeps this a lightweight check of input token counts.
    prompts = [("one-word", "hello"), ("repeat-128", " ".join(["hello"] * 128)),
               ("repeat-512", " ".join(["hello", "world"] * 256)),
               ("hello-512", " ".join(["hello"] * 512)),
               ("hello-2048", " ".join(["hello"] * 2048))]
    return [{"case_id": case, "phase": "cold" if index == 0 else "warm-varied-prompt",
             "repetition": 1, "prompt": prompt, "num_predict": 1}
            for index, (case, prompt) in enumerate(prompts)]


def quality_score(case, text):
    if case["scorer"] == "exact":
        return int(text.strip() == case["expected"])
    if case["scorer"] == "json":
        try:
            actual = json.loads(text)
        except json.JSONDecodeError:
            return 0
        return int(json.dumps(actual, sort_keys=True) == json.dumps(case["expected"], sort_keys=True))
    raise BenchmarkError(f"Unknown scorer {case['scorer']}")


def rate(count, duration):
    return count * 1e9 / duration if isinstance(count, int) and isinstance(duration, int) and duration > 0 else None


def metrics(terminal):
    prompt_count = terminal.get("prompt_eval_count")
    cached = terminal.get("prompt_eval_cached_count")
    uncached = (prompt_count - cached if isinstance(prompt_count, int) and isinstance(cached, int)
                and 0 <= cached <= prompt_count else None)
    return {
        "generation_tps": rate(terminal.get("eval_count"), terminal.get("eval_duration")),
        "prefill_tps": rate(uncached if uncached is not None else prompt_count,
                            terminal.get("prompt_eval_duration")),
        "prompt_uncached_count": uncached,
        "prefill_basis": "uncached" if uncached is not None else "reported-count-cache-unknown",
    }


def parse_stream(response, started, record):
    output = []
    thinking = []
    for line in response:
        if not line.strip():
            continue
        item = json.loads(line)
        received = time.monotonic() - started
        if not isinstance(item, dict):
            raise BenchmarkError("NDJSON record is not an object")
        if item.get("error"):
            raise BenchmarkError(f"Ollama error: {item['error']}")
        message = item.get("message", {})
        visible = item.get("response", message.get("content", ""))
        hidden = item.get("thinking", message.get("thinking", ""))
        if not isinstance(visible, str) or not isinstance(hidden, str):
            raise BenchmarkError("Invalid response/thinking fields in NDJSON")
        if (visible or hidden) and record["ttft_first_s"] is None:
            record["ttft_first_s"] = received
        if visible and record["ttft_visible_s"] is None:
            record["ttft_visible_s"] = received
        output.append(visible)
        thinking.append(hidden)
        if item.get("done") is True:
            record["terminal"] = {key: item[key] for key in TERMINAL_FIELDS if key in item}
            record["output"] = "".join(output)
            record["thinking"] = "".join(thinking)
            return
    raise BenchmarkError("Ollama stream ended without a terminal record")


def aggregate(samples):
    result = {"sample_count": len(samples)}
    for key, operation, label in (
        ("ram_available_bytes", min, "min_ram_available_bytes"),
        ("swap_used_bytes", max, "peak_swap_used_bytes"),
        ("vram_used_bytes", max, "peak_vram_bytes"),
        ("gtt_used_bytes", max, "peak_gtt_bytes"),
        ("cpu_temp_c", max, "peak_cpu_c"), ("gpu_temp_c", max, "peak_gpu_c"),
        ("dimm_temp_c", max, "peak_dimm_c"),
        ("gpu_busy_pct", max, "peak_gpu_busy_pct"), ("gpu_power_w", max, "peak_gpu_power_w"),
    ):
        values = [sample[key] for sample in samples if sample.get(key) is not None]
        result[label] = operation(values) if values else None
    result["max_swap_growth_bytes"] = max(0, result["peak_swap_used_bytes"] - samples[0]["swap_used_bytes"])
    return result


def run_request(client, host, model, case, args, request_id, last):
    before = client.residents()
    if case["phase"] == "cold":
        if before:
            raise BenchmarkError("Cold trial requires an empty model inventory in /api/ps")
    elif len(before) != 1 or not same_model(before[0], model):
        raise BenchmarkError("Expected the benchmark's own warm model to be the only resident")
    initial = host.sample()
    if case["phase"] == "cold":
        check_cold_budget(initial, model, args)
    reason = safety_reason(initial, initial, args)
    if reason:
        raise BenchmarkError(reason)
    payload = {"model": model["name"], "prompt": case["prompt"], "stream": True,
               "keep_alive": 0 if last else "2m",
               "options": {"num_ctx": args.context, "num_predict": case["num_predict"],
                           "temperature": 0, "seed": args.seed}}
    if "thinking" in model["capabilities"]:
        payload["think"] = False
    chat = getattr(args, "gemma4_chat", False)
    if getattr(args, "raw", False) or chat:
        payload["options"].update({"num_thread": 12, "num_batch": 512, "top_k": 64,
                                   "top_p": 0.95, "min_p": 0, "repeat_penalty": 1.0})
    if chat:
        payload.pop("prompt")
        payload["messages"] = [{"role": "user", "content": case["prompt"]}]
    elif getattr(args, "raw", False):
        payload["raw"] = True
    record = {"request_id": request_id, "timestamp_utc": now(),
              "model": model["name"], "digest": model["digest"], "case": case,
              "prompt_sha256": sha256(case["prompt"]), "request": payload,
              "residents_before": before, "ttft_first_s": None, "ttft_visible_s": None,
              "terminal": None, "status": "failed"}
    if chat:
        record["rendered_prompt"] = gemma4_text_prompt(case["prompt"])
        record["rendered_prompt_sha256"] = sha256(record["rendered_prompt"])
    samples = [{"elapsed_s": 0.0, **initial}]
    stopped = threading.Event()
    abort_reasons = []
    connection = client.connection(timeout=min(10, args.timeout))
    watch_socket = None
    started = time.monotonic()

    def abort(reason):
        abort_reasons.append(reason)
        sock = watch_socket
        if sock is not None:
            try:
                sock.shutdown(socket.SHUT_RDWR)
            except OSError:
                pass

    def monitor():
        next_residency_check = started
        while not stopped.wait(args.interval):
            elapsed = time.monotonic() - started
            try:
                value = host.sample()
                samples.append({"elapsed_s": elapsed, **value})
                reason = safety_reason(value, initial, args)
                if reason or elapsed >= args.timeout:
                    abort(reason or "request exceeded wall-clock deadline")
                    return
                if time.monotonic() >= next_residency_check:
                    next_residency_check = time.monotonic() + 1
                    if any(not same_model(other, model) for other in client.residents()):
                        abort("Another model appeared in Ollama during this request")
                        return
            except (OSError, ValueError, KeyError, BenchmarkError, http.client.HTTPException) as error:
                abort(f"Monitoring failed: {error}")
                return

    watcher = threading.Thread(target=monitor, daemon=True)
    watcher.start()
    try:
        connection.connect()
        # Retain a socket descriptor even if HTTPConnection releases its own
        # descriptor when the response uses Connection: close.
        watch_socket = connection.sock.dup()
        if abort_reasons:
            raise BenchmarkError(abort_reasons[0])
        # The monitor shuts this socket down if a resource or wall-clock limit
        # is crossed, including when Ollama has yet to emit its first token.
        connection.sock.settimeout(args.timeout)
        connection.request("POST", "/api/chat" if chat else "/api/generate", json.dumps(payload).encode("utf-8"),
                           {"Content-Type": "application/json"})
        with connection.getresponse() as response:
            record["headers_s"] = time.monotonic() - started
            if response.status != 200:
                raise BenchmarkError(f"Generation returned HTTP {response.status}")
            parse_stream(response, started, record)
        record["status"] = "ok"
    except (OSError, ValueError, BenchmarkError, http.client.HTTPException) as error:
        record["error"] = abort_reasons[0] if abort_reasons else str(error)
    except KeyboardInterrupt:
        record["error"] = "Interrupted by operator"
        record["status"] = "interrupted"
    finally:
        record["elapsed_s"] = time.monotonic() - started
        stopped.set()
        connection.close()
        watcher.join()
        if watch_socket is not None:
            watch_socket.close()
        if abort_reasons:
            record["error"] = abort_reasons[0]
            record["status"] = "failed"
    if record["terminal"] is not None:
        record.update(metrics(record["terminal"]))
        if case["num_predict"] == 1:
            record["generation_tps"] = None  # one-token probe has no sustained decode interval
    if "scorer" in case and record["status"] == "ok":
        record["quality_score"] = quality_score(case, record["output"])
    record["memory_and_thermal"] = aggregate(samples)
    try:
        record["residents_after"] = client.residents()
    except (OSError, ValueError, BenchmarkError, http.client.HTTPException) as error:
        record["status"] = "failed"
        record["error"] = f"Could not verify residents after request: {error}"
    return record, samples


def model_inventory(client, names):
    installed = {model["name"]: model for model in client.json("/api/tags")["models"]}
    result = []
    for name in names:
        if name not in installed:
            raise BenchmarkError(f"Model {name!r} is not installed; no models are downloaded by this tool")
        model = installed[name]
        show = client.json("/api/show", {"model": name})
        result.append({"name": name, "digest": model["digest"], "size": model["size"],
                       "details": model["details"], "capabilities": show.get("capabilities", []),
                       "template_sha256": sha256(show.get("template", "")),
                       "parameters": show.get("parameters", ""),
                       "advertised_context_lengths": {key: value for key, value in show.get("model_info", {}).items()
                                                        if key.endswith("context_length")}})
    return result


def summarize(output, records):
    fields = ["model", "case_id", "phase", "num_predict", "repetition", "status", "prompt_eval_count",
              "prompt_eval_cached_count", "prompt_uncached_count", "prefill_basis", "eval_count", "done_reason",
              "prefill_tps", "generation_tps", "load_s", "ttft_first_s", "ttft_visible_s", "elapsed_s",
              "peak_vram_gib", "min_ram_gib", "swap_growth_mib", "peak_cpu_c", "peak_gpu_c", "peak_dimm_c", "quality_score", "error"]
    rows = []
    for record in records:
        case, terminal = record["case"], record.get("terminal") or {}
        resource = record.get("memory_and_thermal") or {}
        row = {**record, **terminal, **resource,
               "case_id": case["case_id"], "phase": case["phase"],
               "num_predict": case["num_predict"], "repetition": case["repetition"]}
        for source, target, unit in (("load_duration", "load_s", 1e9),
                                     ("peak_vram_bytes", "peak_vram_gib", GIB),
                                     ("min_ram_available_bytes", "min_ram_gib", GIB),
                                     ("max_swap_growth_bytes", "swap_growth_mib", MIB)):
            row[target] = row[source] / unit if row.get(source) is not None else None
        rows.append({key: row.get(key) for key in fields})
    with (output / "summary.csv").open("w", newline="") as stream:
        writer = csv.DictWriter(stream, fieldnames=fields)
        writer.writeheader()
        writer.writerows(rows)
    groups = {}
    for row in rows:
        groups.setdefault((row["model"], row["case_id"], row["phase"]), []).append(row)
    summaries = []
    for (model, case, phase), trials in groups.items():
        successes = [row for row in trials if row["status"] == "ok"]
        group = {"model": model, "case_id": case, "phase": phase, "attempts": len(trials), "successful": len(successes)}
        for key in ("generation_tps", "prefill_tps", "ttft_visible_s", "elapsed_s", "peak_vram_gib", "quality_score"):
            values = [row[key] for row in successes if row.get(key) is not None]
            group[key] = ({"n": len(values), "median": statistics.median(values), "min": min(values),
                           "max": max(values), "stdev": statistics.stdev(values) if len(values) > 1 else None}
                          if values else None)
        summaries.append(group)
    write_json(output / "groups.json", summaries)


def parse_args(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--url", default="http://127.0.0.1:11434")
    parser.add_argument("--models", nargs="+", default=DEFAULT_MODELS)
    parser.add_argument("--targets", type=int, nargs="+", choices=[128, 512, 2048], default=[128, 512, 2048])
    parser.add_argument("--limits", type=int, nargs="+", default=[128])
    parser.add_argument("--repeats", type=int, default=3)
    parser.add_argument("--context", type=int, default=4096)
    parser.add_argument("--seed", type=int, default=42)
    parser.add_argument("--skip-quality", action="store_true")
    parser.add_argument("--gemma4-chat", action="store_true", help="Use native Ollama single-user Gemma 4 chat")
    parser.add_argument("--quality-only", action="store_true", help="Run only the versioned quality cases")
    parser.add_argument("--raw", action="store_true", help="Use literal prompts and matched llama-server sampling settings")
    parser.add_argument("--tokenizer-probe", action="store_true", help="Check simple literal input token counts with one output token")
    parser.add_argument("--cold-warm-only", action="store_true", help="Only perform the first literal prompt and its identical warm repetitions")
    parser.add_argument("--warm-repeats", type=int, default=1, help="Number of identical warm requests in a cold-warm-only plan")
    parser.add_argument("--interval", type=float, default=0.25)
    parser.add_argument("--timeout", type=float, default=240)
    parser.add_argument("--start-ram-gib", type=float, default=2)
    parser.add_argument("--min-ram-gib", type=float, default=1)
    parser.add_argument("--vram-reserve-gib", type=float, default=2)
    parser.add_argument("--max-swap-growth-mib", type=float, default=256)
    parser.add_argument("--max-temp-c", type=float, default=90)
    parser.add_argument("--output", type=Path, default=HERE / "results" / datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%SZ"))
    args = parser.parse_args(argv)
    if args.gemma4_chat and (args.raw or any(not name.startswith("gemma4:") for name in args.models)):
        parser.error("Gemma 4 chat mode requires Gemma 4 models and no --raw")
    if args.quality_only and (args.tokenizer_probe or args.cold_warm_only):
        parser.error("Quality-only cannot be combined with a reduced performance plan")
    if args.tokenizer_probe and not args.raw:
        parser.error("The tokenizer probe requires --raw")
    if args.tokenizer_probe and args.cold_warm_only:
        parser.error("Choose either tokenizer-probe or cold-warm-only")
    if args.warm_repeats != 1 and not args.cold_warm_only:
        parser.error("--warm-repeats requires --cold-warm-only")
    positive = [args.repeats, args.warm_repeats, args.interval, args.timeout, args.start_ram_gib, args.min_ram_gib,
                args.vram_reserve_gib, args.max_swap_growth_mib, args.max_temp_c, *args.limits]
    if any(not math.isfinite(value) or value <= 0 for value in positive):
        parser.error("Repetitions, limits, intervals, timeouts and resource thresholds must be finite and positive")
    if args.start_ram_gib < args.min_ram_gib or args.context < max(args.targets) + max(args.limits) + 128:
        parser.error("Provide enough context for the target input, template and output, and a valid RAM margin")
    if any(len(values) != len(set(values)) for values in (args.models, args.targets, args.limits)):
        parser.error("Do not repeat model names, targets, or generation limits")
    return args


def campaign(args):
    host = Host()
    client = Ollama(args.url)
    ensure_idle(client)
    corpus = json.loads((HERE / "cases.json").read_text())
    inventory = model_inventory(client, args.models)
    for model in inventory:
        check_cold_budget(host.sample(), model, args)
        contexts = model["advertised_context_lengths"].values()
        if contexts and args.context > min(contexts):
            raise BenchmarkError(f"Requested context exceeds the model's advertised maximum: {model['name']}")
    plan = (tokenizer_probe_plan() if args.tokenizer_probe else
            list(make_plan(corpus, args.targets, args.limits, args.repeats, not args.skip_quality)))
    if args.quality_only:
        plan = quality_only_plan(corpus, max(args.limits))
    elif args.cold_warm_only:
        plan = cold_warm_plan(plan, args.warm_repeats)
    args.output.mkdir(parents=True, exist_ok=False)
    metadata = {"schema_version": 1, "started_utc": now(), "runtime": "Ollama",
                "version": client.json("/api/version"), "url": client.base_url,
                "host": host.metadata(), "models": inventory, "corpus_sha256": sha256((HERE / "cases.json").read_text()),
                "corpus": corpus, "runner_sha256": sha256(Path(__file__).read_text()),
                "git_commit": command("git", "-C", str(HERE.parent), "rev-parse", "HEAD"),
                "arguments": {key: str(value) if isinstance(value, Path) else value for key, value in vars(args).items()},
                "planned_requests": len(plan) * len(inventory)}
    write_json(args.output / "metadata.json", metadata)
    records = []
    failure = None
    with (args.output / "requests.jsonl").open("w") as requests, (args.output / "samples.jsonl").open("w") as samples_file:
        try:
            for model in inventory:
                ensure_idle(client)
                for index, case in enumerate(plan):
                    request_id = len(records) + 1
                    print(f"[{request_id}/{metadata['planned_requests']}] {model['name']} {case['case_id']} #{case['repetition']}", flush=True)
                    record, samples = run_request(client, host, model, case, args, request_id, index == len(plan) - 1)
                    records.append(record)
                    append_json(requests, record)
                    for sample in samples:
                        append_json(samples_file, {"request_id": request_id, **sample})
                    gen = record.get("generation_tps")
                    print(f"  {record['status']}: {gen:.2f} tok/s" if gen is not None else f"  {record['status']}: {record.get('error', 'no metrics')}", flush=True)
                    if record["status"] != "ok":
                        raise BenchmarkError(record.get("error", "Request failed"))
                ensure_idle(client, timeout=15)
        except (OSError, ValueError, BenchmarkError, http.client.HTTPException, KeyboardInterrupt) as error:
            failure = str(error) or "Interrupted by operator"
        finally:
            summarize(args.output, records)
            metadata["finished_utc"] = now()
            metadata["completed_requests"] = len(records)
            metadata["failure"] = failure
            metadata["final_host"] = host.sample()
            try:
                metadata["final_residents"] = client.residents()
            except (OSError, ValueError, BenchmarkError, http.client.HTTPException):
                metadata["final_residents"] = None
            write_json(args.output / "metadata.json", metadata)
    if failure:
        raise BenchmarkError(failure)
    print(f"Results: {args.output}")


def main(argv=None):
    args = parse_args(argv)
    lock_path = Path(f"/tmp/ai-lab-benchmark-{os.getuid()}.lock")
    try:
        with os.fdopen(os.open(lock_path, os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW, 0o600), "w") as lock:
            try:
                fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            except BlockingIOError:
                raise BenchmarkError("Another benchmark runner holds the local lock") from None
            campaign(args)
    except (OSError, ValueError, BenchmarkError, http.client.HTTPException, KeyboardInterrupt) as error:
        print(f"Benchmark stopped: {error or 'interrupted'}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
