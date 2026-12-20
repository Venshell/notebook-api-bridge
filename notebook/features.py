"""OpenAI-style message/image preparation and tool-call serialization. Never executes tools.

Vision is delegated to an adapter (see vision.py): any callable accepting
``text=`` (chat-template-rendered prompt) and ``images=`` (list of PIL images)
and returning model inputs works as ``processor``.
"""
import base64
import io
import json
import re
import uuid

_NAME = re.compile(r"[A-Za-z_][A-Za-z0-9_-]{0,63}\Z")
_CALL = re.compile(r"<tool_call>\s*<function=([A-Za-z_][A-Za-z0-9_-]{0,63})>\s*(.*?)</function>\s*</tool_call>", re.S)
_PARAM = re.compile(r"<parameter=([A-Za-z_][A-Za-z0-9_.-]{0,127})>\s*(.*?)</parameter>", re.S)
_INLINE = re.compile(r"data:image/(png|jpeg|webp);base64,([A-Za-z0-9+/=]+)\Z")
_CONTROL = re.compile(r"<\|[^<>|]{1,64}\|>|</?(?:tool_call|tool_response|think)>|</?(?:function|parameter)(?:=[^<>]*)?>")

def _literal(text):
    if not isinstance(text, str):
        raise ValueError("Expected text content")
    return _CONTROL.sub(lambda m: m.group().replace("<", "＜", 1), text)

def _json(raw):
    def invalid(_):
        raise ValueError("Non-finite JSON is not supported")
    return json.loads(raw, parse_constant=invalid)

def read_image(url):
    from PIL import Image, UnidentifiedImageError, ImageOps
    if not isinstance(url,str) or len(url)>1398128 or not (match:=_INLINE.fullmatch(url)):
        raise ValueError("Use an inline PNG, JPEG or WebP image within the request size limit")
    try:
        raw=base64.b64decode(match[2],validate=True)
        if len(raw)>1048576: raise ValueError("Image exceeds 1 MiB")
        with Image.open(io.BytesIO(raw), formats=[match[1].upper()]) as loaded:
            w,h=loaded.size
            if w*h>4_000_000 or max(w,h)>4096 or getattr(loaded,"n_frames",1)!=1:
                raise ValueError("Image must be static and at most 4 megapixels / 4096 pixels per side")
            out=ImageOps.exif_transpose(loaded).convert("RGB")
            out.thumbnail((1024,1024))
            return out
    except (UnidentifiedImageError,OSError,Image.DecompressionBombError) as exc:
        raise ValueError("Image could not be decoded") from exc

def prepare(req,tok,processor=None,allow_tools=False):
    """Return rendered input, effective tool definitions and whether a call is required."""
    original=req.get("messages")
    if not isinstance(original,list) or not 1<=len(original)<=256:
        raise ValueError("Expected 1–256 messages")
    tools=req.get("tools",[])
    if not isinstance(tools,list) or len(tools)>16:
        raise ValueError("Expected at most 16 function tools")
    if (tools or "tool_choice" in req) and not allow_tools:
        raise ValueError("Function calling is not enabled")
    defs={}
    for tool in tools:
        fn=tool.get("function") if isinstance(tool,dict) and tool.get("type")=="function" else None
        if not isinstance(fn,dict) or not _NAME.fullmatch(str(fn.get("name",""))) or fn["name"] in defs:
            raise ValueError("Invalid function definition")
        # Sanitize prompt control markers in free text and schema values.
        def escape(x):
            if isinstance(x,str): return _literal(x)
            if isinstance(x,dict): return {_literal(k):escape(v) for k,v in x.items()}
            if isinstance(x,list): return [escape(v) for v in x]
            return x
        if fn.get("parameters") is not None and not isinstance(fn["parameters"],dict):
            raise ValueError("Function parameters must be an object")
        defs[fn["name"]]=escape(tool)
    choice=req.get("tool_choice","auto")
    if isinstance(choice,dict):
        name=choice.get("function",{}).get("name")
        if choice.get("type")!="function" or name not in defs:
            raise ValueError("Unknown requested tool")
        defs={name:defs[name]}
        required=True
    elif choice in ("auto","none","required"):
        required=choice=="required"
        if choice=="none": defs={}
    else: raise ValueError("Invalid tool_choice")
    if required and not defs: raise ValueError("Required tool is unavailable")

    images=[]
    messages=[]
    outstanding=set()
    ids=set()
    for m in original:
        role=m.get("role") if isinstance(m,dict) else None
        if role not in ("system","user","assistant","tool"):
            raise ValueError("Unsupported message role")
        if outstanding and role!="tool": raise ValueError("Missing tool result")
        content=m.get("content")
        if isinstance(content,list):
            parts=[]
            for part in content:
                if part.get("type")=="text":
                    parts.append({"type":"text","text":_literal(part.get("text"))})
                elif part.get("type")=="image_url" and role=="user" and processor is not None:
                    if len(images)>=4: raise ValueError("At most four images per request")
                    images.append(read_image(part.get("image_url",{}).get("url")))
                    parts.append({"type":"image"})
                else: raise ValueError("Image input is not enabled or content type is unsupported")
            content=parts
        else:
            content="" if content is None and role=="assistant" and m.get("tool_calls") else _literal(content)
        n={"role":role,"content":content}
        if "tool_calls" in m:
            if not allow_tools or role!="assistant" or not isinstance(m["tool_calls"],list) or not 1<=len(m["tool_calls"])<=16:
                raise ValueError("Invalid assistant tool calls")
            calls=[]
            for call in m["tool_calls"]:
                cid=call.get("id")
                fn=call.get("function",{})
                args=_json(fn.get("arguments",""))
                if (call.get("type")!="function" or not isinstance(cid,str) or not re.fullmatch(r"[A-Za-z0-9_-]{1,128}",cid)
                    or cid in ids or not _NAME.fullmatch(str(fn.get("name",""))) or not isinstance(args,dict)):
                    raise ValueError("Invalid assistant function call")
                outstanding.add(cid); ids.add(cid)
                calls.append({"id":cid,"type":"function","function":{"name":fn["name"],"arguments":escape_args(args)}})
            n["tool_calls"]=calls
        if role=="tool":
            cid=m.get("tool_call_id")
            if not allow_tools or cid not in outstanding:
                raise ValueError("Unknown tool_call_id")
            outstanding.remove(cid)
            n["tool_call_id"]=cid
        messages.append(n)
    if messages[-1]["role"] not in ("user","tool") or outstanding:
        raise ValueError("Expected a user turn or all pending tool results")
    options=dict(add_generation_prompt=True,enable_thinking=False)
    if defs: options["tools"]=list(defs.values())
    if images:
        rendered=tok.apply_chat_template(messages,tokenize=False,**options)
        inputs=processor(text=rendered,images=images,return_tensors="pt")
    else:
        rendered=tok.apply_chat_template(messages,tokenize=False,**options)
        inputs=tok(rendered,return_tensors="pt",add_special_tokens=False,return_token_type_ids=False)
    return inputs,defs,required

def escape_args(x):
    if isinstance(x,str): return _literal(x)
    if isinstance(x,dict): return {_literal(k):escape_args(v) for k,v in x.items()}
    if isinstance(x,list): return [escape_args(v) for v in x]
    return x

def parse_calls(text,defs,required=False,parallel=True):
    calls=[]
    if defs:
        for match in _CALL.finditer(text):
            name,fields=match.groups()
            if name not in defs: raise ValueError("Model requested an undeclared tool")
            raw_params=defs[name]["function"].get("parameters") or {}
            props=raw_params.get("properties",{})
            args={}
            cursor=0
            for p in _PARAM.finditer(fields):
                if fields[cursor:p.start()].strip() or p[1] in args:
                    raise ValueError("Model produced malformed tool arguments")
                cursor=p.end()
                val=p[2].strip()
                spec=props.get(p[1],{})
                if raw_params.get("additionalProperties") is False and p[1] not in props:
                    raise ValueError("Model returned an undeclared argument")
                if not isinstance(spec,dict): spec={}
                if spec.get("type")=="string":
                    try: decoded=_json(val); val=decoded if isinstance(decoded,str) else val
                    except ValueError: pass
                else:
                    try: val=_json(val)
                    except ValueError:
                        if spec.get("type") in ("number","integer","object","array","null","boolean"):
                            raise ValueError("Model returned invalid typed tool arguments")
                args[p[1]]=val
            if fields[cursor:].strip() or not set(raw_params.get("required",[]))<=args.keys():
                raise ValueError("Model produced incomplete tool arguments")
            calls.append({"id":"call_"+uuid.uuid4().hex,"type":"function",
                          "function":{"name":name,"arguments":json.dumps(args,ensure_ascii=False,allow_nan=False,separators=(",",":"))}})
            if len(calls)>16: raise ValueError("Model produced too many tool calls")
        if not parallel and len(calls)>1: raise ValueError("Parallel calls were disabled")
        clean=_CALL.sub("",text).strip()
        if "<tool_call>" in clean or "</tool_call>" in clean or (required and not calls):
            raise ValueError("Model did not produce a valid complete tool call")
        return clean or None,calls
    return text,[]
