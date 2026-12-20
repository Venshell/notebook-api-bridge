import {test} from 'node:test';
import assert from 'node:assert/strict';
import {normalizeFeatures} from '../src/chat-content.mjs';
const fail=msg=>{throw Error(msg);};
const img={type:'image_url',image_url:{url:'data:image/png;base64,YQ=='}};
const u={role:'user',content:[{type:'text',text:'Describe'},img]};
const fn={type:'function',function:{name:'get_test_status',parameters:{type:'object',properties:{x:{type:'integer'}}}}};
const a={role:'assistant',content:null,tool_calls:[{id:'call_1',type:'function',function:{name:'get_test_status',arguments:'{"x":1}'}}]};
const back={role:'tool',tool_call_id:'call_1',content:'ok'};

test('vision accepts only bounded inline data and is disabled by default',()=>{
 assert.throws(()=>normalizeFeatures({messages:[u]},fail),/not enabled/);
 assert.deepEqual(normalizeFeatures({messages:[u]},fail,{vision:true}).messages,[u]);
 for(const url of ['https://example.com/secret.png','file:///home/test','data:image/svg+xml;base64,YQ==','data:image/png;base64,YQ===']){
   assert.throws(()=>normalizeFeatures({messages:[{role:'user',content:[{...img,image_url:{url}}]}]},fail,{vision:true}),/inline/);
 }
});
test('function history keeps tool ids and string arguments and requires matching results',()=>{
 const req={messages:[{role:'user',content:'status'},a,back],tools:[fn],tool_choice:'auto'};
 assert.deepEqual(normalizeFeatures(req,fail,{tools:true}),req);
 assert.throws(()=>normalizeFeatures({...req,messages:req.messages.slice(0,-1)},fail,{tools:true}),/pending/);
 assert.throws(()=>normalizeFeatures({...req,messages:[...req.messages.slice(0,-1),{...back,tool_call_id:'bad'}]},fail,{tools:true}),/match/);
 assert.throws(()=>normalizeFeatures(req,fail),/not enabled/);
});
