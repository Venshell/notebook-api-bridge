import {test} from 'node:test';
import assert from 'node:assert/strict';
import {once} from 'node:events';
import {createServer} from '../src/bridge.mjs';
import {settings} from '../src/config.mjs';

test('settings only accept the exact allowed HTTPS workspace',()=>{
  const s=settings({NOTEBOOK_WORKSPACE_URL:'https://notebook.example/ide',NOTEBOOK_LOCAL_PORT:'19170',NOTEBOOK_MODEL_ID:'example/model'});
  assert.equal(s.port,19170);
  assert.equal(s.model,'example/model');
  assert(s.acceptTarget('https://notebook.example/ide?session=1'));
  assert(!s.acceptTarget('https://notebook.example/other'));
  assert(!s.acceptTarget('https://notebook.example.evil/ide'));
  assert(!s.acceptTarget('http://notebook.example/ide'));
  assert.throws(()=>settings({NOTEBOOK_LOCAL_PORT:'65536'}));
  assert.throws(()=>settings({NOTEBOOK_WORKSPACE_URL:'http://notebook.example/ide'}));
});

test('loopback HTTP authenticates, relays chat text and SSE, rejects invalid requests',async(t)=>{
  const key='ephemeral-test-fixture';
  const model='another/model';
  let captured, port, fail=false;
  const driver={async request(body,{headers,chunk}){
    if(fail)throw Object.assign(new Error('unavailable'),{status:503});
    captured=body&&JSON.parse(body.toString());
    if(!body){headers(200,false);chunk(Buffer.from(JSON.stringify({data:[{id:model}]})));return;}
    headers(200,captured.stream);
    if(captured.stream){
      chunk(Buffer.from('data: {"choices":[{"delta":{"content":"你好"}}]}\n\n'));
      await new Promise(resolve=>setTimeout(resolve,80));
      chunk(Buffer.from('data: [DONE]\n\n'));
    }else chunk(Buffer.from('{"ok":true}'));
  }};
  // Test with a free OS-assigned port, while supplying the loopback Host expected by the handler.
  const guardPort=18766;
  const server=createServer({port:guardPort,key,model,driver});
  server.listen(0,'127.0.0.1'); await once(server,'listening');
  t.after(()=>new Promise(resolve=>server.close(resolve)));
  port=server.address().port;
  const base='http://127.0.0.1:'+port+'/v1';
  const host={Host:'127.0.0.1:'+guardPort};
  const auth={...host,Authorization:'Bearer '+key};
  // Exercise the raw HTTP entry point; Fetch intentionally disallows overriding Host.
  const {request}=await import('node:http');
  async function call(path,method='GET',headers=auth,input){
    return new Promise((resolve,reject)=>{
      const r=request(base+path,{method,headers},res=>{
        const pieces=[];
        res.on('data',d=>pieces.push(d));
        res.on('error',reject);
        res.on('end',()=>resolve({status:res.statusCode,headers:res.headers,body:Buffer.concat(pieces).toString(),chunks:pieces.length}));
      });
      r.on('error',reject);
      r.end(input===undefined?undefined:JSON.stringify(input));
    });
  }
  assert.equal((await call('/models','GET',host)).status,401);
  assert.equal((await call('/models','GET',{...auth,Host:'foreign.invalid'})).status,403);
  assert.equal((await call('/models','GET',{...auth,Origin:'https://foreign.invalid'})).status,403);
  assert.equal(JSON.parse((await call('/models')).body).data[0].id,model);
  const native={'Sec-Fetch-Site':'cross-site','User-Agent':'Mozilla/5.0 ChatboxAI/1.20.0 Electron/32.0.0'};
  assert.equal((await call('/models','GET',{...auth,...native})).status,200);
  assert.equal((await call('/models','GET',{...host,...native})).status,401);
  assert.equal((await call('/models','GET',{...auth,...native,Origin:'https://foreign.invalid'})).status,403);
  assert.equal((await call('/models','GET',{...auth,...native,Origin:'null'})).status,403);
  assert.equal((await call('/models','OPTIONS',{...auth,...native})).status,403);
  assert.equal((await call('/models','GET',{...auth,'Sec-Fetch-Site':'cross-site'})).status,403);
  assert.equal((await call('/models','GET',{...auth,...native})).headers['access-control-allow-origin'],undefined);
  const messages=[{role:'system',content:'Rules'},{role:'user',content:'A'.repeat(45000)},{role:'assistant',content:'Noted'},{role:'user',content:[{type:'text',text:'继续'}]}];
  const data={model,messages,max_completion_tokens:32,stream:true};
  const r=await call('/chat/completions','POST',auth,data);
  assert.equal(r.status,200);
  assert.match(r.headers['content-type'],/^text\/event-stream/);
  assert.match(r.body,/你好[\s\S]*\[DONE\]/);
  assert(r.chunks>=2);
  assert.equal(captured.messages.length,4);
  assert.equal(captured.messages.at(-1).content,'继续');
  assert.equal(captured.messages[1].content.length,45000);
  assert.equal(captured.max_tokens,32);
  assert.equal((await call('/chat/completions','POST',auth,{...data,stream:false})).body,'{"ok":true}');
  assert.equal((await call('/chat/completions','POST',auth,{...data,model:'wrong'})).status,404);
  assert.equal((await call('/chat/completions','POST',auth,{...data,messages:messages.slice(0,3)})).status,400);
  assert.equal((await call('/chat/completions','POST',auth,{...data,messages:[{role:'user',content:'X'.repeat(262144)}]})).status,413);
  fail=true;
  const unavailable=await call('/models');
  assert.equal(unavailable.status,503);
  assert.match(unavailable.headers['content-type'],/^application\/json/);
});
