import json
import tempfile
import threading
import time
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from types import SimpleNamespace

import run


MODEL = {"name": "fixture:latest", "digest": "test-digest", "size": run.GIB,
         "capabilities": ["completion", "thinking"]}
CASE = {"case_id": "cold", "phase": "cold", "repetition": 1,
        "prompt": "Synthetic prompt", "num_predict": 128}
TERMINAL = {"done": True, "model": MODEL["name"], "done_reason": "length",
            "total_duration": 3_000_000_000, "load_duration": 500_000_000,
            "prompt_eval_count": 110, "prompt_eval_cached_count": 10,
            "prompt_eval_duration": 1_000_000_000,
            "eval_count": 20, "eval_duration": 2_000_000_000}


class FixtureServer(ThreadingHTTPServer):
    daemon_threads = True

    def __init__(self):
        super().__init__(("127.0.0.1", 0), Handler)
        self.residents = []
        self.mode = "generation"
        self.payload = None
        self.release = threading.Event()


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, *_):
        pass

    def do_GET(self):
        if self.path != "/api/ps":
            self.send_error(404)
            return
        body = json.dumps({"models": self.server.residents}).encode()
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Connection", "close")
        self.close_connection = True
        self.end_headers()
        self.wfile.write(body)

    def do_POST(self):
        self.close_connection = True
        self.server.payload = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        if self.server.mode == "http-error":
            self.send_error(503)
            return
        if self.server.mode == "stalled":
            self.server.release.wait(3)
            return
        if self.server.mode == "ndjson-error":
            records = [{"error": "fixture upstream error"}]
        elif self.server.mode == "missing-done":
            records = [{"response": "incomplete"}]
        else:
            records = [{"thinking": "trace", "done": False}, {"response": "á🌱", "done": False}, TERMINAL]
        content = b"".join(json.dumps(item, ensure_ascii=False).encode() + b"\n" for item in records)
        self.send_response(200)
        self.send_header("Content-Type", "application/x-ndjson")
        self.send_header("Transfer-Encoding", "chunked")
        self.send_header("Connection", "close")
        self.end_headers()
        try:
            # Deliberately split Unicode code points and JSON records over HTTP chunks.
            for byte in content:
                self.wfile.write(b"1\r\n" + bytes([byte]) + b"\r\n")
            self.wfile.write(b"0\r\n\r\n")
            self.wfile.flush()
        except (BrokenPipeError, ConnectionResetError):
            pass


class FakeHost:
    def __init__(self, fail_after=None):
        self.samples = 0
        self.fail_after = fail_after

    def sample(self):
        self.samples += 1
        return {"ram_available_bytes": (0 if self.fail_after and self.samples >= self.fail_after else 5 * run.GIB),
                "swap_used_bytes": 0, "vram_total_bytes": 24 * run.GIB,
                "vram_used_bytes": run.GIB, "gpu_temp_c": 45, "cpu_temp_c": 50}


def arguments(**overrides):
    return SimpleNamespace(**{"context": 4096, "seed": 42, "interval": 0.02, "timeout": 2,
                              "start_ram_gib": 2, "min_ram_gib": 1, "vram_reserve_gib": 2,
                              "max_swap_growth_mib": 256, "max_temp_c": 90, **overrides})


class BenchmarkTests(unittest.TestCase):
    def setUp(self):
        self.server = FixtureServer()
        self.worker = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.worker.start()
        self.client = run.Ollama(f"http://127.0.0.1:{self.server.server_port}")

    def tearDown(self):
        self.server.release.set()
        self.server.shutdown()
        self.server.server_close()
        self.worker.join()

    def request(self, case=CASE, host=None, args=None, last=True):
        return run.run_request(self.client, host or FakeHost(), MODEL, case, args or arguments(), 1, last)

    def test_fragmented_utf8_and_terminal_metrics(self):
        record, samples = self.request()
        self.assertEqual(record["status"], "ok")
        self.assertEqual(record["output"], "á🌱")
        self.assertEqual(record["thinking"], "trace")
        self.assertLessEqual(record["ttft_first_s"], record["ttft_visible_s"])
        self.assertEqual(record["generation_tps"], 10)
        self.assertEqual(record["prefill_tps"], 100)
        self.assertEqual(record["prompt_uncached_count"], 100)
        self.assertEqual(record["memory_and_thermal"]["sample_count"], len(samples))
        self.assertEqual(self.server.payload["keep_alive"], 0)
        self.assertFalse(self.server.payload["think"])

    def test_cache_unknown_and_zero_duration(self):
        value = run.metrics({"prompt_eval_count": 12, "prompt_eval_duration": 1_000_000_000,
                             "eval_count": 1, "eval_duration": 0})
        self.assertEqual(value["prefill_tps"], 12)
        self.assertIsNone(value["prompt_uncached_count"])
        self.assertIsNone(value["generation_tps"])

    def test_dimm_uses_reported_sensor_limit(self):
        sample = FakeHost().sample()
        args = arguments()
        self.assertIsNone(run.safety_reason({**sample, "dimm_temp_c": 54.9, "dimm_temp_limit_c": 55}, sample, args))
        self.assertIn("DIMM", run.safety_reason({**sample, "dimm_temp_c": 55, "dimm_temp_limit_c": 55}, sample, args))

    def test_upstream_http_error_and_stream_errors(self):
        for mode, message in [("http-error", "HTTP 503"), ("ndjson-error", "fixture upstream error"),
                              ("missing-done", "without a terminal record")]:
            with self.subTest(mode=mode):
                self.server.mode = mode
                record, _ = self.request()
                self.assertEqual(record["status"], "failed")
                self.assertIn(message, record["error"])

    def test_aborts_during_load_before_headers_when_memory_drops(self):
        self.server.mode = "stalled"
        start = time.monotonic()
        record, _ = self.request(host=FakeHost(fail_after=3))
        self.assertEqual(record["status"], "failed")
        self.assertIn("RAM available", record["error"])
        self.assertLess(time.monotonic() - start, 1.5)

    def test_wall_clock_deadline_before_headers(self):
        self.server.mode = "stalled"
        record, _ = self.request(args=arguments(timeout=0.15))
        self.assertEqual(record["status"], "failed")
        self.assertTrue("deadline" in record["error"] or "timed out" in record["error"])

    def test_aborts_if_another_model_appears_during_load(self):
        self.server.mode = "stalled"

        def introduce_model():
            self.server.residents = [{"name": "external:latest", "digest": "another-digest"}]

        timer = threading.Timer(0.25, introduce_model)
        timer.start()
        try:
            record, _ = self.request(args=arguments(timeout=3))
            self.assertEqual(record["status"], "failed")
            self.assertIn("Another model appeared", record["error"])
        finally:
            timer.cancel()
            timer.join()

    def test_refuses_foreign_resident_and_oversized_model(self):
        self.server.residents = [{"name": "other:latest", "digest": "other"}]
        with self.assertRaisesRegex(run.BenchmarkError, "empty model inventory"):
            self.request()
        self.server.residents = []
        with self.assertRaisesRegex(run.BenchmarkError, "GPU memory budget"):
            run.run_request(self.client, FakeHost(), {**MODEL, "size": 24 * run.GIB}, CASE, arguments(), 1, True)
        self.assertIsNone(self.server.payload)

    def test_warm_requires_own_model_and_retains_until_last_request(self):
        self.server.residents = [{"name": MODEL["name"], "digest": MODEL["digest"]}]
        record, _ = self.request(case={**CASE, "phase": "warm-same-prompt"}, last=False)
        self.assertEqual(record["status"], "ok")
        self.assertEqual(self.server.payload["keep_alive"], "2m")

    def test_plan_and_scoring(self):
        corpus = json.loads((run.HERE / "cases.json").read_text())
        plan = list(run.make_plan(corpus, [128, 512, 2048], [128, 256], 2, True))
        self.assertEqual(len(plan), 2 + 3 * 2 * 2 + len(corpus["quality"]))
        self.assertEqual(plan[0]["prompt"], plan[1]["prompt"])
        varied = [case["prompt"] for case in plan if case["phase"] == "warm-varied-prompt"]
        self.assertEqual(len(varied), len(set(varied)))
        case = {"scorer": "json", "expected": {"active": False, "quantity": 7}}
        self.assertEqual(run.quality_score(case, '{"quantity":7,"active":false}'), 1)
        self.assertEqual(run.quality_score(case, '{"quantity":7,"active":0}'), 0)
        self.assertEqual(run.quality_score(case, '```json\n{}\n```'), 0)

    def test_summary_keeps_failed_trials_and_counts_statistics(self):
        record, _ = self.request()
        with tempfile.TemporaryDirectory() as output:
            run.summarize(Path(output), [record, {**record, "status": "failed", "error": "fixture"}])
            group, = json.loads((Path(output) / "groups.json").read_text())
            self.assertEqual(group["attempts"], 2)
            self.assertEqual(group["successful"], 1)
            self.assertEqual(group["generation_tps"]["median"], 10)
            self.assertIn("failed", (Path(output) / "summary.csv").read_text())


if __name__ == "__main__":
    unittest.main()
