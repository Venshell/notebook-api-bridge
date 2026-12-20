"""Image-only Qwen4 adapter; no dynamic checkpoint code, file paths or URLs."""
import math

class Qwen4ImageInputs:
    def __init__(self, model_dir, tok):
        from transformers import AutoImageProcessor
        self.proc=AutoImageProcessor.from_pretrained(model_dir,local_files_only=True,trust_remote_code=False)
        self.pad=tok.convert_tokens_to_ids("<|image_pad|>")
        self.merge=int(self.proc.merge_size)
        if not isinstance(self.pad,int) or self.pad==tok.unk_token_id or self.merge<1:
            raise ValueError("Invalid Qwen4 image token or merge size")

    def __call__(self, *, input_ids, images, return_tensors="pt"):
        import torch
        from transformers.feature_extraction_utils import BatchFeature
        if return_tensors!="pt" or not isinstance(input_ids,list) or input_ids.count(self.pad)!=len(images):
            raise ValueError("Image placeholders do not match the supplied images")
        vision=self.proc(images=images,return_tensors="pt")
        counts=[]
        for grid in vision["image_grid_thw"].tolist():
            n=math.prod(grid)
            if n<1 or n%(self.merge**2):
                raise ValueError("Invalid image patch grid")
            counts.append(n//self.merge**2)
        if len(counts)!=len(images) or sum(counts)>8192:
            raise ValueError("Too many visual tokens")
        counts=iter(counts)
        expanded=[]
        for token in input_ids:
            if token==self.pad:
                expanded.extend([token]*next(counts))
            else:
                expanded.append(token)
        ids=torch.tensor([expanded],dtype=torch.long)
        return BatchFeature({**vision,"input_ids":ids,"attention_mask":torch.ones_like(ids),
                             "mm_token_type_ids":ids.eq(self.pad).long()})
