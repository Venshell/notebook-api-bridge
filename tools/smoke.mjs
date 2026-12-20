import {readFileSync} from 'node:fs';
import {settings} from '../src/config.mjs';
import assert from 'node:assert/strict';
const {port:defaultPort,model,keyFile}=settings();
const port=Number(process.argv[2]||defaultPort),mode=process.argv[3]||'short';
const key=readFileSync(keyFile,'utf8').trim();
const base='http://127.0.0.1:'+port+'/v1';
const headers={Authorization:'Bearer '+key,'Content-Type':'application/json'};

const req=(msgs,stream,max=32)=>fetch(base+'/chat/completions',{method:'POST',headers,body:JSON.stringify({model,messages:msgs,stream,max_tokens:max,...(stream?{stream_options:{include_usage:true}}:{})}),signal:AbortSignal.timeout(310000)});
async function verifyModels(){
  const res=await fetch(base+'/models',{headers,signal:AbortSignal.timeout(48000)});
  const text=await res.text();
  assert.equal(res.status,200,text);assert.equal(JSON.parse(text).data.some(x=>x.id===model),true);
  console.log('MODELS',res.status);
}
async function verifyStream(){
  const res=await req([{role:'system',content:'按要求只回复正文。'},{role:'user',content:'请写一句至少二十个汉字的小故事，关于雨后的蓝色风筝。'}],true,55);
  assert.equal(res.status,200,await (res.status===200?Promise.resolve(''):res.text()));
  assert.match(res.headers.get('content-type')||'',/^text\/event-stream/);
  const decoder=new TextDecoder();
  let data='',firstText,doneAt,usage,content='',reads=0,deltas=0;
  for await(const bytes of res.body){
    reads++;
    data+=decoder.decode(bytes,{stream:true});
    let idx;
    while((idx=data.indexOf('\n\n'))!==-1){
      const event=data.slice(0,idx);data=data.slice(idx+2);
      if(!event.startsWith('data: '))continue;
      const raw=event.slice(6);
      if(raw==='[DONE]'){doneAt=performance.now();continue;}
      const obj=JSON.parse(raw);assert(!obj.error,JSON.stringify(obj));
      const delta=obj.choices?.[0]?.delta?.content;
      if(delta){firstText??=performance.now();content+=delta;deltas++;}
      if(obj.usage)usage=obj.usage;
    }
  }
  assert(doneAt&&firstText&&deltas>=2&&reads>=2&&doneAt-firstText>100,JSON.stringify({reads,deltas,ms:doneAt-firstText,content}));
  assert(usage?.completion_tokens>0);
  console.log('STREAM_OK',JSON.stringify({httpChunks:reads,contentDeltas:deltas,firstTextBeforeDoneMs:Math.round(doneAt-firstText),usage}));
}
async function verifyLong(){
  const messages=[{role:'system',content:'按用户要求答复，务必以先前对话中的记录为准。'},
    {role:'user',content:'我选定的项目代号是「青岑-731」。请记住。'},
    {role:'assistant',content:'记住了。'},
    {role:'user',content:'下面是无关的归档内容，不要复述：\n'+(' alpha beta gamma delta epsilon zeta eta theta iota kappa\n'.repeat(680))+'\n请问我在前一轮选的项目代号是什么？只输出代号。'}];
  const res=await req(messages,false,24);
  const raw=await res.text();
  assert.equal(res.status,200,raw);
  const o=JSON.parse(raw), out=o.choices[0].message.content;
  assert.match(out,/青岑[-－– ]?731/,out);
  assert(o.usage.prompt_tokens>6000,JSON.stringify(o.usage));
  console.log('LONG_MULTITURN_OK',JSON.stringify({usage:o.usage,out}));
}
await verifyModels();
if(mode==='short'||mode==='all')await verifyStream();
if(mode==='long'||mode==='all')await verifyLong();
