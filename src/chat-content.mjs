const toolName=/^[a-zA-Z_][a-zA-Z0-9_-]{0,63}$/;
const callId=/^[a-zA-Z0-9_-]{1,128}$/;
const object=x=>x!==null&&typeof x==='object'&&!Array.isArray(x);
const inlineImage=/^data:image\/(?:png|jpeg|webp);base64,([A-Za-z0-9+/]+={0,2})$/;

export function normalizeFeatures(data,fail,{vision=false,tools=false}={}){
  let imageCount=0;
  if(!Array.isArray(data.messages)||!data.messages.length||data.messages.length>256)fail('Expected 1–256 messages');
  const defined=data.tools??[];
  if(!Array.isArray(defined)||defined.length>16)fail('At most 16 function tools are supported');
  if((defined.length||data.tool_choice!=null)&&!tools)fail('Function calling is not enabled for this backend');
  const functions=new Set();
  for(const t of defined){
    const f=t?.function;
    if(t?.type!=='function'||!object(f)||!toolName.test(f.name??'')||functions.has(f.name)||
        (f.description!=null&&typeof f.description!=='string')||
        (f.parameters!=null&&!object(f.parameters)))fail('Invalid or duplicate function definition');
    functions.add(f.name);
  }
  const choice=data.tool_choice??'auto';
  if(choice!=='auto'&&choice!=='none'&&choice!=='required'&&
     !(choice?.type==='function'&&functions.has(choice.function?.name)))fail('Invalid tool_choice');
  if(choice==='required'&&!functions.size)fail('tool_choice=required needs at least one tool');
  const pending=new Set(),known=new Set();
  const messages=data.messages.map(m=>{
    if(!m||!['system','user','assistant','tool'].includes(m.role))fail('Unsupported message role');
    const {role}=m;
    if(m.role!=='tool'&&pending.size)fail('Missing tool result before the next chat message');
    let content=m.content;
    if(Array.isArray(content)){
      const parts=content.map(x=>{
        if(x?.type==='text'&&typeof x.text==='string')return {type:'text',text:x.text};
        if(x?.type!=='image_url'||role!=='user')fail('Only user messages may contain images');
        if(!vision)fail('Image input is not enabled for this backend');
        const url=x.image_url?.url;
        const encoded=typeof url==='string'&&url.length<=1398128?inlineImage.exec(url)?.[1]:null;
        if(!encoded||encoded.length%4!==0||Buffer.byteLength(encoded,'base64')>1048576)fail('Use an inline PNG, JPEG or WebP image up to 1 MiB, not a URL');
        if(++imageCount>4)fail('At most four images per request');
        const detail=x.image_url.detail;
        if(detail!=null&&!['auto','low','high'].includes(detail))fail('Invalid image detail');
        return {type:'image_url',image_url:{url,...(detail?{detail}:{})}};
      });
      content=parts.every(p=>p.type==='text')?parts.map(p=>p.text).join('\n'):parts;
    }
    if(role==='assistant'&&content==null&&m.tool_calls?.length)content=null;
    else if(typeof content!=='string'&&!Array.isArray(content))fail('Expected text or an inline image');
    const output={role,content};
    if(m.tool_calls!=null){
      if(!tools||role!=='assistant'||!Array.isArray(m.tool_calls)||!m.tool_calls.length||m.tool_calls.length>16)fail('Invalid assistant tool_calls');
      output.tool_calls=m.tool_calls.map(c=>{
        const fn=c?.function;
        if(c?.type!=='function'||!callId.test(c.id??'')||known.has(c.id)||!toolName.test(fn?.name??'')||typeof fn.arguments!=='string')fail('Invalid function call history');
        try{if(!object(JSON.parse(fn.arguments)))throw Error();}catch{fail('Function arguments must encode a JSON object');}
        known.add(c.id);pending.add(c.id);
        return {id:c.id,type:'function',function:{name:fn.name,arguments:fn.arguments}};
      });
    }
    if(role==='tool'){
      if(!tools||!pending.delete(m.tool_call_id))fail('Tool result does not match a pending tool_call_id');
      output.tool_call_id=m.tool_call_id;
    }
    return output;
  });
  const last=messages.at(-1).role;
  if((last!=='user'&&last!=='tool')||pending.size)fail('The conversation must end with a user message or all pending tool results');
  const out={messages};
  if(defined.length)out.tools=defined;
  if(defined.length||data.tool_choice!=null)out.tool_choice=choice;
  if(data.parallel_tool_calls!=null){
    if(!tools||typeof data.parallel_tool_calls!=='boolean')fail('Invalid parallel_tool_calls');
    out.parallel_tool_calls=data.parallel_tool_calls;
  }
  return out;
}
