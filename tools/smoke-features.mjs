import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {deflateSync,crc32} from 'node:zlib';
import {settings} from '../src/config.mjs';
const {port,model,keyFile}=settings();
const mode=process.argv[2]||'all';
const headers={Authorization:'Bearer '+readFileSync(keyFile,'utf8').trim(),'Content-Type':'application/json'};
async function chat(body){
  const r=await fetch('http://127.0.0.1:'+port+'/v1/chat/completions',{
    method:'POST',headers,body:JSON.stringify({model,max_tokens:64,...body}),signal:AbortSignal.timeout(180000)
  });
  const raw=await r.text();
  assert.equal(r.status,200,raw);
  return body.stream?raw:JSON.parse(raw);
}
function png(red,blue){
  const rgb=Buffer.from([red,0,blue]);
  const size=96;
  const row=Buffer.alloc(1+3*size);
  row.fill(rgb,1);
  const pixels=Buffer.concat(Array(size).fill(row));
  const chunk=(name,data)=>{
    const type=Buffer.from(name), out=Buffer.alloc(data.length+12);
    out.writeUInt32BE(data.length);type.copy(out,4);data.copy(out,8);
    out.writeUInt32BE(crc32(Buffer.concat([type,data])),data.length+8);
    return out;
  };
  const ihdr=Buffer.alloc(13);
  ihdr.writeUInt32BE(size);ihdr.writeUInt32BE(size,4);ihdr[8]=8;ihdr[9]=2;
  return 'data:image/png;base64,'+Buffer.concat([
    Buffer.from('89504e470d0a1a0a','hex'),chunk('IHDR',ihdr),chunk('IDAT',deflateSync(pixels)),chunk('IEND',Buffer.alloc(0))
  ]).toString('base64');
}
if(mode==='all'||mode==='vision'){
  for(const [color,other,url] of [['red','blue',png(255,0)],['blue','red',png(0,255)]]){
    const result=await chat({max_tokens:14,messages:[{role:'user',content:[
      {type:'text',text:'What is the solid color filling this image? Answer with one English color word.'},
      {type:'image_url',image_url:{url}}
    ]}]});
    const words=(result.choices[0].message.content??'').toLowerCase();
    assert(words.includes(color)&&!words.includes(other),words);
  }
  console.log('VISION_OK red and blue');
}
if(mode==='all'||mode==='tools'){
  const name='get_demo_status';
  const tools=[{type:'function',function:{name,description:'Read the demo status',parameters:{type:'object',properties:{
    item:{type:'string',description:'The item name'}
  },required:['item'],additionalProperties:false}}}];
  const messages=[{role:'user',content:'Use get_demo_status to read item pike. Then report the exact returned code.'}];
  const raw=await chat({messages,tools,tool_choice:{type:'function',function:{name}},stream:true,max_tokens:120});
  assert.match(raw,/data: \[DONE\]/);
  const frames=raw.split(/\r?\n/).filter(x=>x.startsWith('data: {')).map(x=>JSON.parse(x.slice(6)));
  assert(!frames.some(x=>x.error),raw);
  assert(frames.some(x=>x.choices?.[0]?.finish_reason==='tool_calls'),raw);
  const call=frames.flatMap(x=>x.choices?.[0]?.delta?.tool_calls||[])[0];
  assert.equal(call?.function?.name,name);
  assert.equal(JSON.parse(call.function.arguments).item.toLowerCase(),'pike');
  delete call.index;
  const next=await chat({messages:[...messages,{role:'assistant',content:null,tool_calls:[call]},
    {role:'tool',tool_call_id:call.id,content:'The demo code is 7319.'}],tools,tool_choice:'none'});
  assert.match(next.choices[0].message.content,/7319/);
  console.log('TOOLS_OK streamed tool_calls and tool-result continuation');
}
