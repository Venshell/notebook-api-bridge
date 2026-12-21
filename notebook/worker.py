import base64
import json
import os
import queue
import re
import sys
import threading
import time
import uuid
import zlib
from pathlib import Path
from urllib.error import HTTPError
from urllib.request import Request, build_opener, HTTPRedirectHandler, ProxyHandler

MODEL_ID = os.environ.get('NOTEBOOK_MODEL_ID', 'notebook-model')
MAX_BODY = 262144
VISION_MAX_BODY = 2 * 1024 * 1024
MAX_RELAY = 2097152

def make_handler(base, model, tok, torch, input_device="cuda", processor=None, allow_tools=False):
    from transformers import TextIteratorStreamer, StoppingCriteria, StoppingCriteriaList
    cfg = getattr(model.config, 'text_config', model.config)
    max_context = min(16384, int(getattr(cfg, 'max_position_embeddings', 16384) or 16384))

    class Cancel(StoppingCriteria):
        def __init__(self, event):
            self.event = event
            self.deadline = time.monotonic() + 540
        def __call__(self, *args, **kwargs):
            return self.event.is_set() or time.monotonic() >= self.deadline

    class Handler(base):
        def do_POST(self):
            if not self.authorize():
                return
            if self.path != '/v1/chat/completions':
                return self.error(404, 'Unknown endpoint')
            try:
                n = int(self.headers.get('Content-Length', '0'))
                max_body = VISION_MAX_BODY if processor is not None else MAX_BODY
                if not 1 <= n <= max_body:
                    return self.error(413, f'Body exceeds {max_body} bytes or is empty')
                req = json.loads(self.rfile.read(n))
                if not isinstance(req, dict):
                    raise ValueError('Expected a JSON object')
                if req.get('model') != MODEL_ID:
                    return self.error(404, 'Unknown model')
                limit = req.get('max_completion_tokens')
                if limit is None:
                    limit = req.get('max_tokens')
                if limit is None:
                    limit = 512
                if type(limit) is not int or not 1 <= limit <= 2048:
                    raise ValueError('max_tokens must be 1 to 2048')
                stream = req.get('stream',False)
                parallel = req.get('parallel_tool_calls', True)
                if type(stream) is not bool or req.get('n',1) != 1 or type(parallel) is not bool:
                    raise ValueError('Invalid stream, parallel_tool_calls, or n')
                options = req.get('stream_options') or {}
                if not isinstance(options,dict):
                    raise ValueError('Invalid stream_options')
                from features import prepare
                inputs, defs, required = prepare(req,tok,processor,allow_tools)
                prompt_n = inputs.input_ids.shape[1]
                if prompt_n + limit > max_context:
                    return self.error(400, f'Context limit: {max_context} tokens including reply; prompt uses {prompt_n}, requested reply {limit}')
            except (ValueError,TypeError,TimeoutError,UnicodeError) as exc:
                return self.error(400, str(exc))
            except Exception:
                return self.error(400, 'The model cannot format this conversation')
            try:
                inputs = inputs.to(input_device)
            except Exception:
                return self.error(500, 'Unable to load input onto the GPU')
            info = {'id':'chatcmpl-'+uuid.uuid4().hex,'created':int(time.time()),'model':MODEL_ID}
            canceled=threading.Event()
            cfg = {**inputs,'max_new_tokens':limit,'do_sample':False,'stopping_criteria':StoppingCriteriaList([Cancel(canceled)])}

            def usage(out):
                return {'prompt_tokens':prompt_n,'completion_tokens':out,'total_tokens':prompt_n+out}

            def run_buffered():
                from tool_stream import decode_completion
                with torch.inference_mode():
                    result = model.generate(**cfg)[0,prompt_n:]
                text,calls=decode_completion(model,tok,result,defs,required,parallel)
                return text,calls,len(result)

            if not stream:
                try:
                    text,calls,count=run_buffered()
                    message={'role':'assistant','content':text}
                    if calls:
                        message['tool_calls']=calls
                    return self.reply(200,{**info,'object':'chat.completion',
                        'choices':[{'index':0,'message':message,'finish_reason':
                            'tool_calls' if calls else 'length' if count>=limit else 'stop'}],
                        'usage':usage(count)})
                except (BrokenPipeError,ConnectionResetError):
                    return
                except Exception:
                    return self.error(500,'Model inference or function-call formatting failed')

            if defs:
                from tool_stream import stream_tools
                return stream_tools(self,info,run_buffered,canceled,usage,limit,options)

            streamer=TextIteratorStreamer(tok,skip_prompt=True,skip_special_tokens=True,timeout=8)
            result={}
            def generate():
                try:
                    with torch.inference_mode():
                        output=model.generate(**cfg,streamer=streamer)
                    result['count']=output.shape[1]-prompt_n
                except Exception:
                    result['failed']=True
                    streamer.on_finalized_text('',stream_end=True)
            def send(item):
                data=json.dumps(item,ensure_ascii=False,separators=(',',':')) if not isinstance(item,str) else item
                self.wfile.write(('data: '+data+'\n\n').encode('utf8')); self.wfile.flush()
            def part(delta, reason=None):
                return {**info,'object':'chat.completion.chunk',
                        'choices':[{'index':0,'delta':delta,'finish_reason':reason}]}
            self.send_response(200)
            self.send_header('Content-Type','text/event-stream; charset=utf-8')
            self.send_header('Cache-Control','no-cache')
            self.send_header('Connection','close')
            self.end_headers()
            job=threading.Thread(target=generate,daemon=True)
            job.start()
            try:
                send(part({'role':'assistant'}))
                while True:
                    try:
                        text=next(streamer)
                    except StopIteration:
                        break
                    except queue.Empty:
                        if not job.is_alive():
                            break
                        self.wfile.write(b': heartbeat\n\n'); self.wfile.flush()
                        continue
                    if text:
                        send(part({'content':text}))
                job.join()
                if result.get('failed') or 'count' not in result:
                    send({'error':{'message':'Model streaming failed','type':'server_error'}})
                else:
                    count=result['count']
                    send(part({},'length' if count>=limit else 'stop'))
                    if options.get('include_usage') is True:
                        send({**info,'object':'chat.completion.chunk','choices':[],'usage':usage(count)})
                send('[DONE]')
            except (BrokenPipeError,ConnectionResetError,TimeoutError):
                canceled.set()
            finally:
                canceled.set()
                job.join()
                self.close_connection=True
    Handler.context_limit=max_context
    return Handler

class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self,*args,**kwargs):
        return None

class CommandDisplay:
    """Project acknowledged records onto the viewport without erasing scrollback."""
    def __init__(self):
        from collections import deque
        self.recent = deque(maxlen=2)

    def render(self, tag, data, cols, rows):
        output = bytearray()
        status = None
        for line in data.splitlines():
            record = json.loads(line)
            if 'output' in record:
                output.extend(base64.b64decode(record['output'], validate=True))
            elif 'exit' in record:
                status = record['exit']
        if status is None:
            return ''
        # Only printable text reaches xterm. Prefix rows so output cannot pose as protocol.
        text = ''.join(c if c == '\n' or c.isprintable() else ' '
                       for c in output.decode('utf-8', 'replace')).rstrip('\n')
        title = f'[{tag[:8]}] exit {status}'
        self.recent.append((title, text[-2048:]))
        # Advance the normal buffer, then move back over blank rows. Never erase history.
        history = title + '\n' + ('| ' + text.replace('\n', '\n| ') + '\n' if text else '')
        view = []
        width = max(1, (cols - 6) // 2)
        for header, tail in self.recent:
            view.append(header)
            for line in tail.splitlines()[-min(4, max(1, (rows - 5) // 2)):]:
                view.append('| ' + ('…' if len(line) > width else '') + line[-width:])
        return history + '\n' * rows + '\x1b[H' + '\n'.join(view) + '\n'


def worker(command_runner=None):
    wire='QTC' if command_runner is not None else 'Q5'
    max_body=16384 if command_runner is not None else (VISION_MAX_BODY if os.environ.get('NOTEBOOK_ENABLE_VISION')=='1' else MAX_BODY)
    port=int(os.environ.get('NOTEBOOK_UPSTREAM_PORT', '8765'))
    if not 1024 <= port <= 65535:
        raise ValueError('Invalid NOTEBOOK_UPSTREAM_PORT')
    key_file=Path(os.environ.get('NOTEBOOK_UPSTREAM_KEY_FILE', Path.home()/'.notebook-api-bridge-key')).expanduser()
    import termios
    fd=sys.stdin.fileno()
    attrs=termios.tcgetattr(fd) if os.isatty(fd) else None
    if attrs:
        disabled=attrs.copy()
        disabled[3]&=~termios.ECHO
        termios.tcsetattr(fd,termios.TCSANOW,disabled)
    op=build_opener(ProxyHandler({}),NoRedirect())
    lock=threading.Condition()
    current={}
    display=CommandDisplay() if command_runner is not None and attrs else None
    def request(job,body):
        response=None
        try:
            if command_runner is not None:
                def append(data):
                    with lock:
                        if len(job['out'])+len(data)>MAX_RELAY:
                            raise ValueError('Command output exceeded 2 MiB')
                        job['out'].extend(data)
                        lock.notify_all()
                with lock:
                    job['status']=200
                command_runner(body,job['cancel'],append)
                return
            secret=key_file.read_text(encoding='utf8').strip()
            route='/models' if body is None else '/chat/completions'
            req=Request(f'http://127.0.0.1:{port}/v1'+route,data=body,headers={'Authorization':'Bearer '+secret,'Content-Type':'application/json'})
            try:
                response=op.open(req,timeout=180)
            except HTTPError as error:
                response=error
            with lock:
                job['status']=response.code
                job['sse']='text/event-stream' in response.headers.get('Content-Type','')
            while not job['cancel'].is_set():
                block=response.read1(4096) if hasattr(response,'read1') else response.read(4096)
                if not block:
                    break
                with lock:
                    if len(job['out'])+len(block)>MAX_RELAY:
                        raise ValueError('response too large')
                    job['out'].extend(block)
        except Exception:
            with lock:
                if job['status']==0:
                    job['status']=502
                job['error']='Notebook command stopped' if command_runner is not None else 'Notebook HTTP connection stopped'
        finally:
            if response:
                response.close()
            with lock:
                job['done']=True
                lock.notify_all()
    def reply(tag,nonce,payload,width=42):
        data=base64.b64encode(json.dumps(payload,separators=(',',':')).encode()).decode()
        prefix=f'{wire}_{tag}_{nonce}'
        for idx,pos in enumerate(range(0,len(data),width)):
            print(f'{prefix} {idx} {data[pos:pos+width]}')
        print(f'{prefix} END {idx+1}',flush=True)
        ready()
    def ready():
        if command_runner is not None:
            print('QTC_COMMAND_READY v5',flush=True)
        else:
            print('Q5_BRIDGE_READY v2',flush=True)
            print('Q5_BRIDGE_READY v3',flush=True)
    def frames():
        for line in sys.stdin:
            tokens=line.strip().removeprefix('\x1b[200~').removesuffix('\x1b[201~').split()
            if not tokens:
                continue
            if command_runner is not None and tokens[0]=='QTCX':
                if len(tokens)!=4 or not re.fullmatch('[a-f0-9]{8}',tokens[2]) or len(tokens[3])>2800:
                    continue
                _,tag,nonce,data=tokens
                if current.get('running') and not current.get('done'):
                    continue
                yield ['QTCB',tag]
                yield ['QTCI',tag,'0',data]
                yield ['QTCR',tag]
                yield ['QTCP',tag,nonce,'0','fast']
            else:
                yield tokens
    ready()
    try:
        for tokens in frames():
            if tokens==[wire+'_STOP']:
                break
            if len(tokens)<2 or not re.fullmatch('[a-f0-9]{16}',tokens[1]):
                continue
            verb,tag,*args=tokens
            try:
                if verb==wire+'B' and not args:
                    if current.get('running') and not current.get('done'):
                        if command_runner is not None:
                            continue
                        current['cancel'].set()
                    current={'tag':tag,'raw':[],'size':0,'out':bytearray(),'status':0,'sse':False,'done':False,'running':False,'error':None,'cancel':threading.Event()}
                elif current.get('tag')!=tag:
                    continue
                elif verb==wire+'I' and len(args)==2 and not current['running']:
                    seq,fragment=args
                    if int(seq)!=len(current['raw']) or len(fragment)>2800:
                        raise ValueError('out of order')
                    piece=base64.b64decode(fragment,validate=True)
                    current['size']+=len(piece)
                    if current['size']>max_body:
                        raise ValueError('body too large')
                    current['raw'].append(piece)
                elif verb==wire+'R' and not args and not current['running']:
                    if current['done']:
                        continue
                    body=b''.join(current['raw']) if current['raw'] else None
                    current['raw'].clear()
                    current['running']=True
                    job=threading.Thread(target=request,args=(current,body),daemon=True)
                    current['thread']=job
                    job.start()
                elif verb==wire+'P' and (len(args)==2 or (len(args)==3 and args[2]=='fast')) and re.fullmatch('[a-f0-9]{8}',args[0]):
                    nonce,offset=args[:2]
                    fast=len(args)==3
                    try:
                        cols=os.get_terminal_size(fd).columns
                    except OSError:
                        cols=80
                    width=min(100,max(24,cols-32-(len(wire)-2))) if fast else 42
                    # Even an incompressible packet fits within the accessibility buffer.
                    slice_size=min(1536,max(280,(width*34-200)*9//16)) if fast else 384
                    offset=int(offset)
                    with lock:
                        if command_runner is not None and offset==len(current['out']):
                            lock.wait_for(lambda: current['done'] or len(current['out'])>offset, timeout=0.25)
                        if not 0<=offset<=len(current['out']):
                            payload={'status':502,'done':True,'error':'Invalid read offset','sse':False,'data':''}
                        else:
                            part=bytes(current['out'][offset:offset+slice_size])
                            payload={'status':current['status'],'done':current['done'] and offset+len(part)>=len(current['out']),
                                'sse':current['sse'],'data':base64.b64encode(part).decode(),'error':current['error']}
                    if fast and payload.get('data'):
                        compressor=zlib.compressobj(level=1,wbits=-15)
                        packed=compressor.compress(part)+compressor.flush()
                        if len(packed)+28<len(part):
                            payload['data']=base64.b64encode(packed).decode()
                            payload['codec']='deflate'
                    if display and payload['done'] and not payload['error']:
                        current['receipt']=(nonce,str(len(current['out'])))
                    reply(tag,nonce,payload,width)
                elif verb=='QTCA' and display and current.get('receipt')==tuple(args):
                    del current['receipt']
                    size=os.get_terminal_size(fd)
                    sys.stdout.write(display.render(tag,current['out'],size.columns,size.lines))
                    ready()
                elif verb==wire+'C' and not args:
                    current['cancel'].set()
            except (ValueError,IndexError):
                with lock:
                    current.update(status=400,done=True,error='Invalid bridge upload')
    finally:
        if current:
            current['cancel'].set()
            if command_runner is not None and current.get('thread'):
                current['thread'].join(timeout=4)
        if attrs:
            termios.tcsetattr(fd,termios.TCSANOW,attrs)

if __name__=='__main__':
    worker()
