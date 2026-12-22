import io
import unittest

from llama_http import Gemma4VisibleText, native_metrics, sse_events


class NativeStreamTests(unittest.TestCase):
    def test_sse_multiline_unicode_and_done(self):
        response = io.BytesIO('data: {"content": "ñ🌱",\n'
                              'data: "stop": false}\n\n'
                              'data: {"stop": true}\n\n'
                              'data: [DONE]\n\n'.encode("utf-8"))
        self.assertEqual(list(sse_events(response)), [{"content": "ñ🌱", "stop": False}, {"stop": True}])

    def test_native_prefill_excludes_cache_and_converts_ms(self):
        terminal, result = native_metrics({"timings": {"prompt_n": 50, "cache_n": 150,
                                                         "prompt_ms": 100, "predicted_n": 20,
                                                         "predicted_ms": 2000}})
        self.assertEqual(terminal["prompt_eval_count"], 200)
        self.assertEqual(result["prompt_uncached_count"], 50)
        self.assertEqual(result["prefill_tps"], 500)
        self.assertEqual(result["generation_tps"], 10)

    def test_cache_counter_absent(self):
        terminal, result = native_metrics({"tokens_evaluated": 200, "timings": {"prompt_n": 40,
                                           "prompt_ms": 100, "predicted_n": 10, "predicted_ms": 1000}})
        self.assertEqual(terminal["prompt_eval_count"], 200)
        self.assertEqual(result["prefill_tps"], 400)
        self.assertEqual(result["prefill_basis"], "native-prompt-n")


class Gemma4ChannelTests(unittest.TestCase):
    def test_fragmented_markers_discard_only_channel_content(self):
        parser = Gemma4VisibleText()
        chunks = ["before ", "<|chan", "nel>thought\n", "hidden", "<channel", "|> ", "  after", " thought\n", "literal"]
        visible = "".join(parser.feed(chunk) for chunk in chunks) + parser.feed("", done=True)
        self.assertEqual(visible, "beforeafter thought\nliteral")

    def test_unclosed_channel_is_hidden_at_end(self):
        parser = Gemma4VisibleText()
        self.assertEqual(parser.feed("<|channel>thought\nprivate", done=True), "")

    def test_literal_thought_prefix_is_preserved(self):
        parser = Gemma4VisibleText()
        self.assertEqual(parser.feed("thought\n33", done=True), "thought\n33")

    def test_partial_marker_at_end_is_visible(self):
        parser = Gemma4VisibleText()
        self.assertEqual(parser.feed("text <|chan"), "text")
        self.assertEqual(parser.feed("", done=True), " <|chan")
