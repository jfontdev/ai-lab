import io
import json
import tempfile
import time
import unittest
from pathlib import Path

from run import BenchmarkError, cold_warm_plan, gemma4_text_prompt, parse_stream, quality_only_plan


class ChatFormatTests(unittest.TestCase):
    def test_explicit_chat_markers_have_one_bos(self):
        prompt = gemma4_text_prompt("  Hello  ")
        self.assertEqual(prompt, "<bos><|turn>user\nHello<turn|>\n<|turn>model\n")
        self.assertEqual(prompt.count("<bos>"), 1)

    def test_native_ollama_chat_ndjson(self):
        response = io.BytesIO((json.dumps({"message": {"content": "sí", "thinking": "trace"}}) + "\n"
                               + json.dumps({"done": True, "eval_count": 2}) + "\n").encode())
        record = {"ttft_first_s": None, "ttft_visible_s": None, "terminal": None}
        parse_stream(response, time.monotonic(), record)
        self.assertEqual(record["output"], "sí")
        self.assertEqual(record["thinking"], "trace")
        self.assertEqual(record["terminal"]["eval_count"], 2)

    def test_repeated_warm_plan_preserves_identical_prompt(self):
        plan = [{"phase": "cold", "prompt": "same", "repetition": 1},
                {"phase": "warm-same-prompt", "prompt": "same", "repetition": 1}]
        repeated = cold_warm_plan(plan, 3)
        self.assertEqual([x["repetition"] for x in repeated], [1, 1, 2, 3])
        self.assertEqual([x["prompt"] for x in repeated], ["same"] * 4)

    def test_quality_plan_starts_cold_and_keeps_scorer(self):
        corpus = {"quality": [{"id": "one", "prompt": "a", "scorer": "exact", "expected": "b"},
                              {"id": "two", "prompt": "c", "scorer": "exact", "expected": "d"}]}
        plan = quality_only_plan(corpus, 128)
        self.assertEqual([x["phase"] for x in plan], ["cold", "quality"])
        self.assertEqual(plan[0]["scorer"], "exact")


class TokenizerMetadataTests(unittest.TestCase):
    def test_audit_and_derived_variant_change_only_model_label(self):
        try:
            import gguf
            import numpy as np
            import derive_gemma_text as derive
            from tokenizer_audit import create_vocab
        except ImportError as error:
            self.skipTest(str(error))

        class Guard:
            def check(self):
                pass

        with tempfile.TemporaryDirectory() as directory:
            source = Path(directory) / "source.gguf"
            vocab = Path(directory) / "vocab.gguf"
            target = Path(directory) / "text.gguf"
            writer = gguf.GGUFWriter(source, arch="gemma4")
            writer.add_string("tokenizer.ggml.model", "llama")
            writer.add_string("tokenizer.ggml.pre", "gemma4")
            writer.add_array("tokenizer.ggml.merges", ["a b"])
            writer.add_tensor("blk.0.weight", np.arange(8, dtype=np.float32))
            writer.write_header_to_file()
            writer.write_kv_data_to_file()
            writer.write_tensors_to_file()
            writer.close()
            self.assertEqual(create_vocab(source, vocab)["metadata_changes"], ["tokenizer.ggml.model"])
            reader = gguf.GGUFReader(source, "r")
            derive.write_text_gguf(reader, reader.tensors, source, target, Guard(), native_tokenizer=True)
            checked = derive.verify_text_gguf(source, derive.snapshot(reader, reader.tensors), target, Guard(), native_tokenizer=True)
            self.assertEqual(checked[0]["source_sha256"], checked[0]["derived_sha256"])
            with self.assertRaisesRegex(BenchmarkError, "Unexpected GGUF metadata changes"):
                derive.verify_text_gguf(source, derive.snapshot(reader, reader.tensors), target, Guard())
