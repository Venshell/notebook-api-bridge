import unittest

import vision
from vision import expand_pad_tokens, load_vision_adapter


class FakeTokenizer:
    unk_token_id = 0

    def __init__(self, pad_id):
        self.pad_id = pad_id

    def convert_tokens_to_ids(self, token):
        return self.pad_id


class ExpandPadTokensTest(unittest.TestCase):
    def test_expands_each_placeholder(self):
        self.assertEqual(expand_pad_tokens([1, 9, 2, 9, 3], 9, [2, 3]),
                         [1, 9, 9, 2, 9, 9, 9, 3])

    def test_count_mismatch_raises(self):
        with self.assertRaises(ValueError):
            expand_pad_tokens([1, 9], 9, [2, 2])


class LoadVisionAdapterTest(unittest.TestCase):
    def setUp(self):
        self.original = dict(vision._ADAPTERS)

        class FakeAuto:
            name = "auto-processor"

            def __init__(self, model_dir, tokenizer=None):
                pass

        class FakePad:
            name = "image-pad"

            def __init__(self, model_dir, tokenizer, pad_token="<|image_pad|>"):
                self.pad_token = pad_token

        vision._ADAPTERS.update({"auto-processor": FakeAuto, "image-pad": FakePad})

    def tearDown(self):
        vision._ADAPTERS.clear()
        vision._ADAPTERS.update(self.original)

    def test_auto_prefers_image_pad_when_token_known(self):
        adapter = load_vision_adapter("auto", "/model", FakeTokenizer(pad_id=42))
        self.assertEqual(adapter.name, "image-pad")

    def test_auto_prefers_processor_without_pad_token(self):
        adapter = load_vision_adapter("auto", "/model", FakeTokenizer(pad_id=0))
        self.assertEqual(adapter.name, "auto-processor")

    def test_explicit_adapter_and_pad_token(self):
        adapter = load_vision_adapter("image-pad", "/model", FakeTokenizer(0),
                                      pad_token="<image>")
        self.assertEqual(adapter.pad_token, "<image>")

    def test_unknown_adapter_raises(self):
        with self.assertRaises(ValueError):
            load_vision_adapter("nope", "/model", FakeTokenizer(0))


if __name__ == "__main__":
    unittest.main()
