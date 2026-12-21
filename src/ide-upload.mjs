import {workspaceRoot} from './config.mjs';
import {statSync} from 'node:fs';
import {basename,isAbsolute} from 'node:path';
import {setTimeout as pause} from 'node:timers/promises';

// Run only inside the selected, same-origin IDE document.
function explorer(action,name,path){
  const label=path.replaceAll('/','\\');
  const frames=[...document.querySelectorAll('iframe')].filter(f=>new URL(f.src||'about:blank').pathname==='/notebook/main.html');
  const d=frames.length===1&&frames[0].contentDocument;
  if(!d)return 'IDE unavailable';
  const rows=[...d.querySelectorAll('.monaco-list-row[role=treeitem]')];
  const roots=rows.filter(e=>e.ariaLabel?.endsWith('('+path+')')&&e.querySelector('.explorer-item')?.ariaLabel===label);
  if(roots.length!==1)return 'Show the configured workspace root in Explorer';
  const root=roots[0];
  const exists=rows.some(e=>e.querySelector('.explorer-item')?.ariaLabel===label+'\\'+name);
  if(action==='check')return exists?'visible':'waiting';
  if(root.ariaExpanded!=='true')return 'Expand the workspace root before uploading';
  if(exists)return 'Destination already visible';
  const b=root.getBoundingClientRect(),frame=frames[0].getBoundingClientRect();
  const x=b.x+45,y=b.y+10;
  if(!root.contains(d.elementFromPoint(x,y))||document.elementFromPoint(frame.x+x,frame.y+y)!==frames[0])return 'Workspace root obscured';
  return {x:frame.x+x,y:frame.y+y};
}
export async function upload({send,acceptTarget},file,signal){
  if(!isAbsolute(file))throw new Error('Absolute file path required');
  const info=statSync(file);
  if(!info.isFile()||info.size>512*1024*1024)throw new Error('Expected a regular file up to 512 MiB');
  const targets=(await send('Target.getTargets')).targetInfos.filter(t=>t.type==='page'&&acceptTarget(t.url));
  if(targets.length!==1)throw new Error('Open exactly one matching workspace');
  const {sessionId}=await send('Target.attachToTarget',{targetId:targets[0].targetId,flatten:true});
  const cmd=(method,params)=>send(method,params,sessionId);
  async function step(action){
    const expression='('+explorer.toString()+')('+JSON.stringify(action)+','+JSON.stringify(basename(file))+','+JSON.stringify(workspaceRoot())+')';
    const r=await cmd('Runtime.evaluate',{expression,userGesture:true,returnByValue:true});
    if(!r.result?.value)throw new Error('IDE action unavailable');
    return r.result.value;
  }
  async function waitFor(read,timeout,message){
    const until=Date.now()+timeout;
    for(let ms=40;Date.now()<until;ms=Math.min(ms*2,800)){
      signal?.throwIfAborted();
      const result=await read();
      if(result!=='waiting')return result;
      await pause(ms,null,{signal});
    }
    throw new Error(message);
  }
  try{
    const point=await step('target');
    if(typeof point==='string')throw new Error(point);
    if(!Number.isFinite(point.x)||!Number.isFinite(point.y))throw new Error('Invalid DSW coordinates');
    const data={items:[],files:[file],dragOperationsMask:1};
    for(const type of ['dragEnter','dragOver','drop']){
      signal?.throwIfAborted();
      await cmd('Input.dispatchDragEvent',{type,...point,data});
    }
    const status=await waitFor(()=>step('check'),60000,'Upload unconfirmed. Check the workspace Explorer');
    if(status!=='visible')throw new Error(status);
  }finally{
    await send('Target.detachFromTarget',{sessionId}).catch(()=>{});
  }
}
