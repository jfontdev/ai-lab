import json
import tempfile
import unittest
from pathlib import Path

from llama_bench import resolve_model
from run import BenchmarkError


class Inventory:
    def __init__(self, models):
        self.models = models

    def json(self, path):
        return {"models": self.models}


class ModelResolutionTests(unittest.TestCase):
    def test_selects_an_installed_namespaced_model(self):
        with tempfile.TemporaryDirectory() as directory:
            store = Path(directory)
            manifest = store / "manifests/registry.ollama.ai/team/model/quant"
            manifest.parent.mkdir(parents=True)
            digest = "sha256:" + "a" * 64
            manifest.write_text(json.dumps({"layers": [{"mediaType": "application/vnd.ollama.image.model",
                                                        "digest": digest, "size": 4}]}))
            blob = store / "blobs" / digest.replace(":", "-")
            blob.parent.mkdir()
            blob.write_bytes(b"GGUF")
            model = {"name": "team/model:quant", "digest": "manifest", "details": {}}
            self.assertEqual(resolve_model(store, model["name"], Inventory([model]))["path"], str(blob))

    def test_refuses_uninstalled_model(self):
        with self.assertRaisesRegex(BenchmarkError, "absent"):
            resolve_model(Path("/unused"), "unknown:latest", Inventory([]))

    def test_refuses_traversal_in_model_tag(self):
        model = {"name": "../model:quant"}
        with self.assertRaisesRegex(BenchmarkError, "explicit local registry model tag"):
            resolve_model(Path("/unused"), model["name"], Inventory([model]))
