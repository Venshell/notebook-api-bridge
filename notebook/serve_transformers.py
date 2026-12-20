"""Optional local inference backend for notebooks without an existing /v1 API."""
import argparse
import hmac
import json
import os
import secrets
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path

from worker import MODEL_ID, make_handler

def main():
    p=argparse.ArgumentParser(description=__doc__)
    p.add_argument('--model-dir', required=True, type=Path)
    p.add_argument('--device', default='cuda:0')
    p.add_argument('--dtype', default='bfloat16', choices=('bfloat16','float16','float32','auto'))
    p.add_argument('--attn-implementation', default=None)
    p.add_argument('--experts-implementation', default=None)
    p.add_argument('--loader', default='causal-lm', choices=('causal-lm','image-text-to-text','qwen4-moe'))
    p.add_argument('--vision', action='store_true', help='Enable inline image inputs via a vision adapter (see vision.py)')
    p.add_argument('--vision-adapter', default='auto', choices=('auto','auto-processor','image-pad'),
                   help='How images become model inputs; auto infers from the tokenizer')
    p.add_argument('--vision-pad-token', default='<|image_pad|>',
                   help='Placeholder token the chat template emits per image (image-pad adapter)')
    p.add_argument('--tools', action='store_true', help='Enable native function calling (needs a tool-call chat template)')
    args=p.parse_args()
    if args.vision and args.loader=='causal-lm':
        p.error('--vision needs a vision-capable loader, e.g. --loader image-text-to-text')
    model_dir=args.model_dir.resolve(strict=True)
    if not model_dir.is_dir() or not (model_dir/'config.json').is_file():
        p.error('--model-dir must contain the local model config and weights')
    port=int(os.environ.get('NOTEBOOK_UPSTREAM_PORT','8765'))
    if not 1024 <= port <= 65535:
        p.error('Invalid NOTEBOOK_UPSTREAM_PORT')
    key_file=Path(os.environ.get('NOTEBOOK_UPSTREAM_KEY_FILE', Path.home()/'.notebook-api-bridge-key')).expanduser()
    key_file.parent.mkdir(parents=True,exist_ok=True,mode=0o700)
    try:
        fd=os.open(key_file, os.O_WRONLY|os.O_CREAT|os.O_EXCL, 0o600)
    except FileExistsError:
        pass
    else:
        with os.fdopen(fd,'w',encoding='utf8') as stream:
            stream.write(secrets.token_hex(32)+'\n')
    key=key_file.read_text(encoding='utf8').strip()
    if not key or not key.isascii() or any(c.isspace() for c in key):
        p.error('Invalid upstream key file')
    auth=('Bearer '+key).encode()

    class Base(BaseHTTPRequestHandler):
        def log_message(self,*_):
            pass
        def reply(self,status,value):
            body=json.dumps(value,ensure_ascii=False).encode()
            self.send_response(status)
            self.send_header('Content-Type','application/json; charset=utf-8')
            self.send_header('Content-Length',str(len(body)))
            self.send_header('Cache-Control','no-store')
            self.end_headers()
            self.wfile.write(body)
        def error(self,status,message):
            self.reply(status,{'error':{'message':message,'type':'invalid_request_error' if status<500 else 'server_error'}})
        def authorize(self):
            if self.headers.get('Origin') or self.headers.get('Sec-Fetch-Site'):
                self.error(403,'Use a loopback API client')
                return False
            if not hmac.compare_digest(auth,self.headers.get('Authorization','').encode()):
                self.error(401,'Invalid upstream key')
                return False
            return True
        def do_GET(self):
            if not self.authorize():
                return
            if self.path!='/v1/models':
                return self.error(404,'Unknown endpoint')
            self.reply(200,{'object':'list','data':[{'id':MODEL_ID,'object':'model','owned_by':'notebook'}]})

    import torch
    from transformers import AutoTokenizer, AutoModelForCausalLM, AutoModelForImageTextToText
    opts={'local_files_only':True,'trust_remote_code':False,'device_map':{'':args.device},
          'dtype':args.dtype if args.dtype=='auto' else getattr(torch,args.dtype)}
    if args.attn_implementation:
        opts['attn_implementation']=args.attn_implementation
    if args.experts_implementation:
        opts['experts_implementation']=args.experts_implementation
    tokenizer_dir=model_dir/'tokenizer-compat' if (model_dir/'tokenizer-compat').is_dir() else model_dir
    tokenizer=AutoTokenizer.from_pretrained(tokenizer_dir,local_files_only=True,trust_remote_code=False)
    loader=AutoModelForCausalLM if args.loader=='causal-lm' else AutoModelForImageTextToText
    processor=None
    if args.loader=='qwen4-moe':
        from transformers import Qwen4MoeForConditionalGeneration
        loader=Qwen4MoeForConditionalGeneration
        opts['use_kernels']=False
        opts.setdefault('attn_implementation','sdpa')
        opts.setdefault('experts_implementation','eager')
    if args.vision:
        from vision import load_vision_adapter
        processor=load_vision_adapter(args.vision_adapter,model_dir,tokenizer,pad_token=args.vision_pad_token)
        print(f'Vision adapter: {processor.name}',flush=True)
    if args.tools and "tool_call" not in (tokenizer.chat_template or ""):
        p.error('The local tokenizer chat template has no tool-call support')
    print('Loading local model weights...',flush=True)
    model=loader.from_pretrained(model_dir,**opts).eval()
    with HTTPServer(('127.0.0.1',port),make_handler(Base,model,tokenizer,torch,input_device=args.device,processor=processor,allow_tools=args.tools)) as server:
        print(f'NOTEBOOK_API_READY http://127.0.0.1:{port}/v1',flush=True)
        server.serve_forever()

if __name__=='__main__':
    main()
