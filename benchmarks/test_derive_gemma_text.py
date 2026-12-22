import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

try:
    import gguf
    import numpy as np
except ImportError as error:
    raise unittest.SkipTest("GGUF derivation tests require the isolated GGUF/NumPy environment") from error

import derive_gemma_text as derive
from run import BenchmarkError


class Guard:
    def check(self):
        pass


class DerivationTests(unittest.TestCase):
    def test_text_copy_preserves_metadata_and_detects_changed_tensor(self):
        with tempfile.TemporaryDirectory() as directory:
            source = Path(directory) / "source.gguf"
            target = Path(directory) / "text.gguf"
            writer = gguf.GGUFWriter(source, arch="gemma4")
            writer.add_custom_alignment(64)
            writer.add_name("synthetic test")
            writer.add_tensor("blk.0.weight", np.arange(8, dtype=np.float32).reshape(2, 4))
            writer.add_tensor("v.blk.0.weight", np.ones((2, 4), dtype=np.float16))
            writer.write_header_to_file()
            writer.write_kv_data_to_file()
            writer.write_tensors_to_file()
            writer.close()

            reader = gguf.GGUFReader(source, "r")
            with patch.dict(derive.EXPECTED, {"gemma4:e2b": (1, {"v": 1})}):
                selected, removed = derive.select_tensors(reader, "gemma4:e2b")
            self.assertEqual(removed, {"v": 1})
            derive.write_text_gguf(reader, selected, source, target, Guard())
            expected = derive.snapshot(reader, selected)
            checked = derive.verify_text_gguf(source, expected, target, Guard())
            self.assertEqual(checked[0]["source_sha256"], checked[0]["derived_sha256"])
            copied = gguf.GGUFReader(target, "r")
            offset = copied.tensors[0].data_offset
            del copied
            with target.open("r+b") as stream:
                stream.seek(offset)
                stream.write(b"\xff")
            with self.assertRaisesRegex(BenchmarkError, "SHA-256 mismatch"):
                derive.verify_text_gguf(source, expected, target, Guard())

    def test_rejects_inventory_other_than_audited(self):
        class FakeReader:
            tensors = []

            def get_field(self, _):
                return type("Field", (), {"contents": lambda self: "gemma4"})()

        with self.assertRaisesRegex(BenchmarkError, "inventory differs"):
            derive.select_tensors(FakeReader(), "gemma4:e2b")


if __name__ == "__main__":
    unittest.main()
