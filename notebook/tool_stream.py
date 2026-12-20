"""OpenAI wire records for buffered native tool generation."""
import json
import threading
from qwen4_features import parse_calls

def decode_completion(model, tok, result, defs, required, parallel):
    if not defs:
        return tok.decode(result,skip_special_tokens=True),[]
    endings=model.generation_config.eos_token_id
    endings=set(endings if isinstance(endings,(list,tuple)) else [endings])
    endings.add(tok.eos_token_id)
    ids=result.tolist()
    while ids and ids[-1] in endings:
        ids.pop()
    raw=tok.decode(ids,skip_special_tokens=False,clean_up_tokenization_spaces=False)
    return parse_calls(raw,defs,required,parallel)

def stream_tools(handler, info, run, canceled, usage, limit, options):
    def send(value):
        raw=value if isinstance(value,str) else json.dumps(value,ensure_ascii=False,separators=(',',':'))
        handler.wfile.write(("data: "+raw+"\n\n").encode())
        handler.wfile.flush()
    def delta(value,reason=None):
        send({**info,"object":"chat.completion.chunk","choices":[{"index":0,"delta":value,"finish_reason":reason}]})
    result={}
    def produce():
        try:
            result["value"]=run()
        except Exception:
            result["error"]=True
    handler.send_response(200)
    handler.send_header("Content-Type","text/event-stream; charset=utf-8")
    handler.send_header("Cache-Control","no-cache")
    handler.send_header("Connection","close")
    handler.end_headers()
    job=threading.Thread(target=produce,daemon=True)
    job.start()
    try:
        delta({"role":"assistant"})
        while job.is_alive():
            job.join(timeout=5)
            if job.is_alive():
                handler.wfile.write(b": heartbeat\n\n")
                handler.wfile.flush()
        if result.get("error"):
            send({"error":{"message":"Model did not return a valid function call or completion","type":"server_error"}})
        else:
            text,calls,count=result["value"]
            if text:
                delta({"content":text})
            if calls:
                delta({"tool_calls":[{"index":i,**call} for i,call in enumerate(calls)]})
            delta({},"tool_calls" if calls else "length" if count>=limit else "stop")
            if options.get("include_usage") is True:
                send({**info,"object":"chat.completion.chunk","choices":[],"usage":usage(count)})
            send("[DONE]")
    except (BrokenPipeError,ConnectionResetError,TimeoutError):
        pass
    finally:
        canceled.set()
        job.join()
        handler.close_connection=True
