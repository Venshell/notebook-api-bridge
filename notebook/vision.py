"""Generic vision adapters for the example inference backend.

An adapter is any callable with this shape::

    inputs = adapter(text=rendered_prompt, images=[pil_image, ...],
                     return_tensors="pt")

``text`` is the chat-template-rendered prompt (image placeholders already
inserted by the template), ``images`` are decoded PIL images in order, and the
return value is a mapping of model inputs (``input_ids``, ``attention_mask``
and whatever vision tensors the model expects), ready for ``model.generate``.

Two adapters are built in:

- ``AutoProcessorVisionAdapter``: delegates to the checkpoint's own
  ``transformers.AutoProcessor``. Works for most VLMs that ship a processor.
- ``ImagePadVisionAdapter``: for checkpoints whose chat template emits one
  placeholder token per image (default ``<|image_pad|>``) and whose image
  processor reports ``image_grid_thw`` plus a ``merge_size``. The placeholder
  is expanded to the number of visual tokens each image produces.

``load_vision_adapter("auto", ...)`` picks the image-pad adapter when the
tokenizer knows the placeholder token (the template emits it, so expansion is
required) and the checkpoint processor otherwise, falling back to the other
one if construction fails. Pick an adapter explicitly when you know which
one you need.
"""
import math


def expand_pad_tokens(input_ids, pad_token_id, counts):
    """Expand each placeholder token into ``counts[i]`` copies of itself."""
    if input_ids.count(pad_token_id) != len(counts):
        raise ValueError("Image placeholders do not match the supplied images")
    counts = iter(counts)
    expanded = []
    for token in input_ids:
        if token == pad_token_id:
            expanded.extend([token] * next(counts))
        else:
            expanded.append(token)
    return expanded


class AutoProcessorVisionAdapter:
    """Use the checkpoint's own AutoProcessor(text=..., images=...)."""

    name = "auto-processor"

    def __init__(self, model_dir, tokenizer=None):
        from transformers import AutoProcessor

        self.proc = AutoProcessor.from_pretrained(
            model_dir, local_files_only=True, trust_remote_code=False
        )

    def __call__(self, *, text, images, return_tensors="pt"):
        if return_tensors != "pt":
            raise ValueError("Only return_tensors='pt' is supported")
        return self.proc(text=[text], images=images, return_tensors="pt", padding=True)


class ImagePadVisionAdapter:
    """Expand one placeholder token per image to its visual-token count."""

    name = "image-pad"

    def __init__(self, model_dir, tokenizer, pad_token="<|image_pad|>"):
        from transformers import AutoImageProcessor

        self.tok = tokenizer
        self.proc = AutoImageProcessor.from_pretrained(
            model_dir, local_files_only=True, trust_remote_code=False
        )
        self.pad = tokenizer.convert_tokens_to_ids(pad_token)
        self.merge = int(getattr(self.proc, "merge_size", 1) or 1)
        if not isinstance(self.pad, int) or self.pad == tokenizer.unk_token_id or self.merge < 1:
            raise ValueError(
                f"Invalid image placeholder token {pad_token!r} or merge size; "
                "pass --vision-pad-token for this checkpoint"
            )

    def __call__(self, *, text, images, return_tensors="pt"):
        import torch
        from transformers.feature_extraction_utils import BatchFeature

        if return_tensors != "pt":
            raise ValueError("Only return_tensors='pt' is supported")
        input_ids = self.tok(text, add_special_tokens=False)["input_ids"]
        vision = self.proc(images=images, return_tensors="pt")
        if "image_grid_thw" not in vision:
            raise ValueError(
                "Image processor did not report image_grid_thw; "
                "try --vision-adapter auto-processor"
            )
        counts = []
        for grid in vision["image_grid_thw"].tolist():
            n = math.prod(grid)
            if n < 1 or n % (self.merge**2):
                raise ValueError("Invalid image patch grid")
            counts.append(n // self.merge**2)
        if len(counts) != len(images) or sum(counts) > 8192:
            raise ValueError("Too many visual tokens")
        expanded = expand_pad_tokens(input_ids, self.pad, counts)
        ids = torch.tensor([expanded], dtype=torch.long)
        return BatchFeature(
            {
                **vision,
                "input_ids": ids,
                "attention_mask": torch.ones_like(ids),
                "mm_token_type_ids": ids.eq(self.pad).long(),
            }
        )


_ADAPTERS = {
    "auto-processor": AutoProcessorVisionAdapter,
    "image-pad": ImagePadVisionAdapter,
}


def load_vision_adapter(kind, model_dir, tokenizer, pad_token="<|image_pad|>"):
    """Build a vision adapter by name; ``auto`` infers from the tokenizer."""
    if kind in _ADAPTERS:
        cls = _ADAPTERS[kind]
        if kind == "image-pad":
            return cls(model_dir, tokenizer, pad_token=pad_token)
        return cls(model_dir, tokenizer)
    if kind != "auto":
        raise ValueError(f"Unknown vision adapter {kind!r}")
    pad_id = tokenizer.convert_tokens_to_ids(pad_token)
    has_pad = isinstance(pad_id, int) and pad_id != tokenizer.unk_token_id
    order = ("image-pad", "auto-processor") if has_pad else ("auto-processor", "image-pad")
    errors = []
    for name in order:
        try:
            return load_vision_adapter(name, model_dir, tokenizer, pad_token=pad_token)
        except Exception as exc:  # checkpoint may only support one of them
            errors.append(f"{name}: {exc}")
    raise ValueError("No vision adapter works for this checkpoint (" + "; ".join(errors) + ")")
