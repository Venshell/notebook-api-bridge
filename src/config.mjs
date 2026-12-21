import {homedir} from 'node:os';
import {join,resolve} from 'node:path';
export function workspaceRoot(env=process.env){
  const root=env.NOTEBOOK_WORKSPACE_ROOT??'/mnt/workspace';
  if(!root.startsWith('/')||root.length>1024||/[\\\x00-\x1f\x7f]/.test(root)||
     root.slice(1).split('/').some(part=>!part||part==='.'||part==='..'))
    throw new Error('NOTEBOOK_WORKSPACE_ROOT must be an absolute Linux directory without trailing slash');
  return root;
}
export function settings(env=process.env){
  const port=Number(env.NOTEBOOK_LOCAL_PORT||18766);
  if(!Number.isInteger(port)||port<1024||port>65535)throw new Error('Invalid local port (1024–65535)');
  const model=env.NOTEBOOK_MODEL_ID||'notebook-model';
  if(!/^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,127}$/.test(model))throw new Error('Invalid NOTEBOOK_MODEL_ID');
  const local=env.LOCALAPPDATA||join(homedir(),'.local','state');
  const keyFile=resolve(env.NOTEBOOK_LOCAL_KEY_FILE||join(local,'NotebookApiBridge','api-key.txt'));
  const portFile=resolve(env.NOTEBOOK_CDP_PORT_FILE||join(local,'Microsoft','Edge','User Data','DevToolsActivePort'));
  const target=new URL(env.NOTEBOOK_WORKSPACE_URL||'https://www.modelscope.cn/code/workspace');
  if(target.protocol!=='https:'||target.username||target.password||target.search||target.hash||target.pathname==='/')
    throw new Error('NOTEBOOK_WORKSPACE_URL must be an exact HTTPS workspace URL without query or fragment');
  const acceptTarget=raw=>{
    try{
      const u=new URL(raw);
      const known=!env.NOTEBOOK_WORKSPACE_URL&&u.hostname==='modelscope.cn'&&u.protocol==='https:'&&!u.port;
      return (u.origin===target.origin||known)&&u.pathname===target.pathname&&!u.username&&!u.password;
    }catch{return false;}
  };
  const features={vision:env.NOTEBOOK_ENABLE_VISION==='1',tools:env.NOTEBOOK_ENABLE_TOOLS==='1'};
  return {port,model,keyFile,portFile,acceptTarget,features};
}
