import http from 'node:http';
import {inflateRawSync} from 'node:zlib';
import {randomBytes,timingSafeEqual} from 'node:crypto';
import {mkdirSync,readFileSync,writeFileSync} from 'node:fs';
import {dirname} from 'node:path';
import {pathToFileURL} from 'node:url';
import {settings} from './config.mjs';
import {normalizeFeatures} from './chat-content.mjs';
import {sseFrames} from './sse-frames.mjs';
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
const termTitle=/^(?:终端|Terminal)\s*\d+[，,]\s*python3(?:\s|$)/i;
class PublicError extends Error {constructor(status,msg){super(msg);this.status=status;}}
function openSocket(portFile,approvalMs=17000) {
  let port, path;
  try{[port,path]=readFileSync(portFile,'utf8').trim().split(/\r?\n/);}
  catch{throw new PublicError(503,'Edge CDP is not enabled');}
  if(!/^\d{1,5}$/.test(port)||Number(port)<1||Number(port)>65535||!/^\/devtools\/browser\/[0-9a-f-]{16,}$/i.test(path))
    throw new PublicError(503,'Edge CDP endpoint is invalid');
  const ws=new WebSocket('ws://127.0.0.1:'+port+path);
  return new Promise((resolve,reject)=>{
    const fail=()=>{clearTimeout(timer);reject(new PublicError(503,'Edge did not allow the local CDP connection'));};
    const timer=setTimeout(()=>{reject(new PublicError(503,'Timed out waiting for Edge local debugging approval'));ws.close();},approvalMs);
    ws.addEventListener('open',()=>{clearTimeout(timer);resolve(ws);},{once:true});
    ws.addEventListener('error',fail,{once:true});ws.addEventListener('close',fail,{once:true});
  });
}
function rpc(ws) {
  let id=0;const pending=new Map();
  ws.addEventListener('message',event=>{
    let obj;try{obj=JSON.parse(event.data);}catch{return;}
    if(!pending.has(obj.id))return;
    const [resolve,reject,timer]=pending.get(obj.id);pending.delete(obj.id);clearTimeout(timer);
    if(obj.error)reject(new Error('CDP command failed'));else resolve(obj.result);
  });
  ws.addEventListener('close',()=>{for(const [,reject,timer] of pending.values()){clearTimeout(timer);reject(new Error('Edge CDP disconnected'));}pending.clear();});
  return (method,params={},sessionId)=>new Promise((resolve,reject)=>{
    const rid=++id;
    const timer=setTimeout(()=>{pending.delete(rid);reject(new Error('CDP command timed out'));},4500);
    pending.set(rid,[resolve,reject,timer]);
    try{ws.send(JSON.stringify({id:rid,method,params,...(sessionId?{sessionId}:{})}));}
    catch(e){pending.delete(rid);clearTimeout(timer);reject(e);}
  });
}
const fields=nodes=>nodes.filter(n=>n.role?.value==='textbox'&&termTitle.test(n.name?.value||'')&&n.backendDOMNodeId);
const strings=nodes=>nodes.filter(n=>n.role?.value==='StaticText').map(n=>String(n.name?.value||'').trim());
const frameIds=tree=>[tree.frame.id,...(tree.childFrames||[]).flatMap(frameIds)];
const protocol=nodes=>strings(nodes).includes('Q5_BRIDGE_READY v3')?3:strings(nodes).includes('Q5_BRIDGE_READY v2')?2:0;
const MAX_BODY=262144;
export function createTransport(options){return terminalTransport(options);}
export function createCommandTransport(options){return terminalTransport(options,true);}
function terminalTransport({portFile=settings().portFile,acceptTarget=settings().acceptTarget}={},command=false){
  const wire=command?'QTC':'Q5';
  const ready=nodes=>command?(strings(nodes).includes('QTC_COMMAND_READY v5')?5:0):protocol(nodes);
  let ws,send,busy=false;
  async function connect(){
    if(!ws||ws.readyState!==WebSocket.OPEN){ws=await openSocket(portFile,command?90000:17000);send=rpc(ws);}
  }
  async function locate(){
    const {targetInfos}=await send('Target.getTargets');
    const matches=[];
    for(const t of targetInfos.filter(t=>t.type==='page'&&acceptTarget(t.url))){
      let sessionId;
      try{
        ({sessionId}=await send('Target.attachToTarget',{targetId:t.targetId,flatten:true}));
        const cmd=(method,params)=>send(method,params,sessionId);
        const {frameTree}=await cmd('Page.getFrameTree');
        for(const frameId of frameIds(frameTree)){
          const {nodes}=await cmd('Accessibility.getFullAXTree',{frameId});
          const match=fields(nodes);
          const version=ready(nodes);
          if(version&&match.length===1){
            const found={sessionId,frameId,field:match[0],cmd,version};
            if(!command)return found;
            matches.push(found);
            break;
          }
        }
      }catch{}
      if(sessionId&&!matches.some(x=>x.sessionId===sessionId))
        await send('Target.detachFromTarget',{sessionId}).catch(()=>{});
    }
    if(matches.length===1)return matches[0];
    for(const {sessionId} of matches)await send('Target.detachFromTarget',{sessionId}).catch(()=>{});
    if(command)throw new PublicError(503,matches.length?'Multiple command terminals found; keep only one open':'Select the QTC command terminal in the configured workspace with accessibility mode on');
    throw new PublicError(503,'Select the Q5 worker terminal in the configured workspace with accessibility mode on');
  }
  async function type(s,objectId,text){
    if(command){
      for(const line of text.trimEnd().split('\n')){
        await paste(s,objectId,line);
        await s.cmd('Input.dispatchKeyEvent',{type:'keyDown',key:'Enter',code:'Enter',windowsVirtualKeyCode:13,text:'\r'});
        await s.cmd('Input.dispatchKeyEvent',{type:'keyUp',key:'Enter',code:'Enter',windowsVirtualKeyCode:13});
      }
    }else await paste(s,objectId,text);
  }
  async function paste(s,objectId,text){
    const out=await s.cmd('Runtime.callFunctionOn',{
      objectId,functionDeclaration:"function(text){if(this.tagName!=='TEXTAREA'||this.ownerDocument.activeElement!==this||!this.classList.contains('xterm-helper-textarea'))return false;const d=new DataTransfer();d.setData('text/plain',text);this.dispatchEvent(new ClipboardEvent('paste',{clipboardData:d,bubbles:true,cancelable:true}));return true;}",
      arguments:[{value:text}],returnByValue:true});
    if(out.result?.value!==true)throw new PublicError(503,'Notebook terminal lost focus or did not accept input');
  }
  function packet(lines,mark){
    const map=new Map();
    let total=null;
    for(const line of lines){
      if(!line.startsWith(mark))continue;
      const row=line.slice(mark.length);
      const end=/^END (\d{1,2})$/.exec(row);
      if(end){total=Number(end[1]);continue;}
      const m=/^(\d{1,2}) ([A-Za-z0-9+/=]{1,100})$/.exec(row);
      if(m)map.set(Number(m[1]),m[2]);
    }
    if(!total||total>45)return null;
    const rows=Array.from({length:total},(_,i)=>map.get(i));
    if(rows.some(x=>!x))return null;
    return JSON.parse(Buffer.from(rows.join(''),'base64').toString('utf8'));
  }
  async function readPacket(s,objectId,mark,signal){
    const until=Date.now()+3400;
    let delay=command?20:95;
    do{
      if(signal?.aborted)throw new PublicError(499,'Client disconnected');
      let rows;
      if(command){
        const {result}=await s.cmd('Runtime.callFunctionOn',{
          objectId,returnByValue:true,arguments:[{value:mark}],
          functionDeclaration:`function(prefix){
            const tree=this.closest('.xterm')?.querySelector('.xterm-accessibility-tree');
            if(!tree)return null;
            return Array.from(tree.children,row=>row.textContent.trim())
              .filter(line=>line.startsWith(prefix)&&line.length<=prefix.length+104).slice(-46);
          }`});
        rows=result?.value;
      }
      // Check AX near the deadline if the IDE exposes different row markup.
      if(!rows||Date.now()+delay>=until){
        rows=strings((await s.cmd('Accessibility.getFullAXTree',{frameId:s.frameId})).nodes);
      }
      const got=packet(rows,mark);
      if(got)return got;
      await sleep(delay);
      if(command)delay=Math.min(200,delay*2);
    }while(Date.now()<until);
    return null;
  }
  return {async upload(file,signal){
    if(!command||busy)throw new PublicError(429,'Command transport unavailable');
    busy=true;
    try{
      await connect();
      const {upload}=await import('./ide-upload.mjs');
      return await upload({send,acceptTarget},file,signal);
    }finally{busy=false;}
  },async request(body,{signal,headers,chunk}){
    if(busy)throw new PublicError(429,'Notebook is busy; retry after the current response');
    busy=true;let s,objectId,active=false;
    const tag=randomBytes(8).toString('hex');
    try{
      await connect();
      s=await locate();
      if(!command)await s.cmd('DOM.focus',{backendNodeId:s.field.backendDOMNodeId});
      const {object}=await s.cmd('DOM.resolveNode',{backendNodeId:s.field.backendDOMNodeId});
      objectId=object.objectId;
      if(!objectId)throw new PublicError(503,'Cannot address the Q5 terminal');
      if(signal?.aborted)throw new PublicError(499,'Client disconnected');
      if(command){
        const {result}=await s.cmd('Runtime.callFunctionOn',{
          objectId,returnByValue:true,
          functionDeclaration:`function(){
            const tree=this.closest('.xterm')?.querySelector('.xterm-accessibility-tree');
            return tree?.childElementCount??null;
          }`});
        // Up to 34 data rows plus END, READY and the cursor line.
        if(Number.isInteger(result?.value)&&result.value<37)
          throw new PublicError(503,'Expand the QTC terminal to at least 37 rows. Command not sent');
      }
      let first=command&&body?.length&&body.length<=1950?randomBytes(4).toString('hex'):null;
      if(first){
        await type(s,objectId,`QTCX ${tag} ${first} ${body.toString('base64')}\n`);
        active=true;
      }else{
        await type(s,objectId,wire+'B '+tag+'\n');
        active=true;
        if(body!==null){
          let seq=0;
          for(let i=0;i<body.length;){
            if(signal?.aborted)throw new PublicError(499,'Client disconnected');
            const lines=[];
            for(let j=0;j<5&&i<body.length;j++,i+=1950)lines.push(wire+'I '+tag+' '+seq+++' '+body.subarray(i,i+1950).toString('base64'));
            await type(s,objectId,lines.join('\n')+'\n');
          }
        }
        await type(s,objectId,wire+'R '+tag+'\n');
      }
      let offset=0,started=false,missed=0;
      const until=Date.now()+(body===null?20000:565000);
      while(Date.now()<until){
        if(signal?.aborted)throw new PublicError(499,'Client disconnected');
        const nonce=first??randomBytes(4).toString('hex');
        if(!first)await type(s,objectId,wire+'P '+tag+' '+nonce+' '+offset+(s.version>=3?' fast':'')+'\n');
        first=null;
        const p=await readPacket(s,objectId,wire+'_'+tag+'_'+nonce+' ',signal);
        if(!p){
          if(++missed>=3)throw new PublicError(502,command?'QTC response lost. Check remote state before retrying':'Could not read response from the Q5 terminal');
          continue;
        }
        missed=0;
        if(p.done && p.error && !started && !p.data)throw new PublicError(502,p.error);
        if(p.status && !started){
          if(!Number.isInteger(p.status)||p.status<200||p.status>599)throw new PublicError(502,'Invalid upstream status');
          headers(p.status,p.sse===true);started=true;
        }
        if(p.data){
          const wire=Buffer.from(p.data,'base64');
          if(p.codec!==undefined&&p.codec!=='deflate')throw new PublicError(502,'Unknown terminal packet codec');
          const b=p.codec==='deflate'?inflateRawSync(wire,{maxOutputLength:1536}):wire;
          if(b.length>(s.version>=3?1536:384))throw new PublicError(502,'Oversized terminal packet');
          offset+=b.length;
          if(offset>2097152)throw new PublicError(502,'Notebook response exceeded bridge limit');
          chunk(b);
        }
        if(p.done){
          active=false;
          if(p.error)throw new PublicError(502,p.error);
          if(command){
            // Delivery is complete. A failed display update must never trigger a rerun.
            try{await type(s,objectId,`QTCA ${tag} ${nonce} ${offset}\n`);}
            catch{console.warn('QTC output received but viewport update failed');}
          }
          return;
        }
        if(!command&&!p.data)await sleep(s.version>=3?85:270);
      }
      throw new PublicError(504,'Notebook request timed out');
    }catch(e){
      throw e instanceof PublicError?e:new PublicError(503,'Edge terminal connection failed; check workspace and worker');
    }finally{
      if(active&&s&&objectId)await type(s,objectId,wire+'C '+tag+'\n').catch(()=>{});
      if(objectId&&s)await s.cmd('Runtime.releaseObject',{objectId}).catch(()=>{});
      if(s&&ws?.readyState===WebSocket.OPEN)await send('Target.detachFromTarget',{sessionId:s.sessionId}).catch(()=>{});
      busy=false;
    }
  },close(){ws?.close();}};
}
function equal(a,b){const x=Buffer.from(a),y=Buffer.from(b);return x.length===y.length&&timingSafeEqual(x,y);}
function respond(res,status,obj){const data=JSON.stringify(obj);res.writeHead(status,{'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store','Content-Length':Buffer.byteLength(data)});res.end(data);}
function parseChat(raw,model,features){
  let data;
  try{data=JSON.parse(raw.toString('utf8'));}catch{throw new PublicError(400,'Invalid JSON');}
  if(!data||data.model!==model)throw new PublicError(404,'Unknown model');
  if((data.n!=null&&data.n!==1)||(data.stream!=null&&typeof data.stream!=='boolean'))throw new PublicError(400,'Expected one completion and a boolean stream option');
  const body=normalizeFeatures(data,msg=>{throw new PublicError(400,msg);},features);
  const max=data.max_completion_tokens??data.max_tokens??512;
  if(!Number.isInteger(max)||max<1||max>2048)throw new PublicError(400,'max_tokens must be 1 to 2048');
  return Buffer.from(JSON.stringify({model,...body,max_tokens:max,stream:data.stream??false,stream_options:data.stream_options}));
}
export function createServer({port=18766,key,driver,model=settings().model,features=settings().features}){
  const maxBody=features.vision?2*1024*1024:MAX_BODY;
  const bodyError=features.vision?'Body exceeds 2 MiB':'Body exceeds 256 KiB';
  return http.createServer({requestTimeout:15000,headersTimeout:10000},async(req,res)=>{
    let upstreamStatus,frames,jsonBytes=0;
    const jsonChunks=[];
    const ctrl=new AbortController();
    res.on('close',()=>{if(!res.writableEnded)ctrl.abort();});
    try{
      // Electron's Chatbox native fetch tags requests cross-site even without an Origin.
      // Keep rejecting web origins and preflight; the loopback host and bearer key still apply.
      const h=req.headers;
      const nativeChatbox=h['sec-fetch-site']==='cross-site' &&
        /Chatbox/i.test(h['user-agent']||'');
      if(!['127.0.0.1:'+port,'localhost:'+port].includes(h.host) ||
        h.origin!==undefined || req.method==='OPTIONS' ||
        (h['sec-fetch-site']!==undefined && !nativeChatbox))
        throw new PublicError(403,'Use a local API client');
      const list=req.method==='GET'&&req.url==='/v1/models';
      const chat=req.method==='POST'&&req.url==='/v1/chat/completions';
      if(!list&&!chat)throw new PublicError(404,'Unknown endpoint');
      if(!equal(req.headers.authorization||'','Bearer '+key))throw new PublicError(401,'Invalid local API key');
      if(Number(req.headers['content-length']||0)>maxBody)throw new PublicError(413,bodyError);
      let body=null;
      if(chat){
        const chunks=[];let count=0;
        for await(const block of req){count+=block.length;if(count>maxBody)throw new PublicError(413,bodyError);chunks.push(block);}
        body=parseChat(Buffer.concat(chunks),model,features);
        if(body.length>maxBody)throw new PublicError(413,bodyError);
      }
      await driver.request(body,{signal:ctrl.signal,headers:(status,stream)=>{
        upstreamStatus=status;
        if(stream){
          frames=sseFrames(record=>res.write(record));
          res.writeHead(status,{'Content-Type':'text/event-stream; charset=utf-8','Cache-Control':'no-store','X-Accel-Buffering':'no'});
          res.flushHeaders();
        }
      },chunk:data=>{
        if(frames){
          try{frames.push(data);}catch(e){throw new PublicError(502,e.message);}
        }else{
          jsonBytes+=data.length;
          if(jsonBytes>2097152)throw new PublicError(502,'Notebook response exceeded bridge limit');
          jsonChunks.push(data);
        }
      }});
      if(!upstreamStatus)throw new PublicError(502,'Notebook did not provide an HTTP status');
      if(frames){
        try{frames.end();}catch(e){throw new PublicError(502,e.message);}
        res.end();
      }else{
        let value;
        try{value=JSON.parse(Buffer.concat(jsonChunks).toString('utf8'));}
        catch{throw new PublicError(502,'Notebook did not return complete JSON');}
        respond(res,upstreamStatus,value);
      }
    }catch(e){
      if(res.destroyed)return;
      const message=e instanceof PublicError?e.message:'Notebook bridge failed';
      if(!res.headersSent)respond(res,e.status||502,{error:{message,type:(e.status??502)<500?'invalid_request_error':'server_error'}});
      else if(frames&&!frames.terminal)res.end('data: '+JSON.stringify({error:{message,type:'server_error'}})+'\n\n');
      else if(frames)res.end();
      else res.destroy();
    }
  });
}
export function keyPath(){return settings().keyFile;}
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){
  const {port,model,keyFile:f,portFile,acceptTarget,features}=settings();
  mkdirSync(dirname(f),{recursive:true,mode:0o700});
  try{writeFileSync(f,randomBytes(32).toString('hex')+'\n',{flag:'wx',mode:0o600});}catch(e){if(e.code!=='EEXIST')throw e;}
  const key=readFileSync(f,'utf8').trim();
  if(!/^[a-f0-9]{64}$/.test(key))throw new Error('Invalid local API key file');
  const driver=createTransport({portFile,acceptTarget}),server=createServer({port,key,driver,model,features});
  server.on('error',e=>{console.error(e.code??'listen failed');process.exitCode=1;});
  server.listen(port,'127.0.0.1',()=>console.log('Local Notebook API: http://127.0.0.1:'+port+'/v1'));
}
