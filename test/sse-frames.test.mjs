import {test} from 'node:test';
import assert from 'node:assert/strict';
import {sseFrames} from '../src/sse-frames.mjs';
import {createServer} from '../src/bridge.mjs';
import {request} from 'node:http';
import {once} from 'node:events';

test('split Unicode and SSE separators never emit a partial JSON line',()=>{
  const output=[];
  const f=sseFrames(x=>output.push(x));
  const msg=Buffer.from('data: {"id":"x","content":"你好"}\r\n\r\n');
  for (const [i,b] of msg.entries()){
    f.push(Buffer.from([b]));
    if(i<msg.length-1)assert.equal(output.length,0);
  }
  assert.match(output[0],/你好/);
  f.push(Buffer.from('data: [DONE]\n'));f.push(Buffer.from('\n'));f.end();
  assert.equal(output[1],'data: [DONE]\n\n');
});

test('the live HTTP handler returns structured errors instead of truncated JSON',async(t)=>{
  const key='test'; const model='test';
  const server=createServer({port:18766,key,model,driver:{async request(body,{headers,chunk}){
    const {stream, messages}=JSON.parse(body);
    headers(200,stream);
    if(messages[0].content==='split-success'){
      chunk(Buffer.from('{"id":"chatcmpl-x",'));
      chunk(Buffer.from('"choices":[]}'));
      return;
    }
    if(stream)chunk(Buffer.from('data: {"id":"complete"}\n\ndata: {"id":"chatcmpl-x",'));
    else chunk(Buffer.from('{"id":"chatcmpl-x",'));
  }}});
  server.listen(0,'127.0.0.1');await once(server,'listening');
  t.after(()=>new Promise(resolve=>server.close(resolve)));
  const endpoint='http://127.0.0.1:'+server.address().port+'/v1/chat/completions';
  const run=(stream,content='fail')=>new Promise((resolve,reject)=>{
    const req=request(endpoint,{method:'POST',headers:{Host:'127.0.0.1:18766',Authorization:'Bearer '+key}},res=>{
      const parts=[];res.on('data',c=>parts.push(c));res.on('error',reject);
      res.on('end',()=>resolve({status:res.statusCode,text:Buffer.concat(parts).toString()}));
    });
    req.on('error',reject);req.end(JSON.stringify({model,stream,messages:[{role:'user',content}]}));
  });
  const ok=await run(false,'split-success');
  assert.equal(ok.status,200); assert.deepEqual(JSON.parse(ok.text),{id:'chatcmpl-x',choices:[]});
  const bad=await run(false);
  assert.equal(bad.status,502);assert.match(JSON.parse(bad.text).error.message,/complete JSON/);
  const sse=await run(true);
  assert.equal(sse.status,200);
  const frames=sse.text.trim().split('\n\n').map(x=>JSON.parse(x.slice(6)));
  assert.deepEqual(frames[0],{id:'complete'});
  assert.match(frames[1].error.message,/midway/);
  assert(!sse.text.includes('chatcmpl-x'));
});
