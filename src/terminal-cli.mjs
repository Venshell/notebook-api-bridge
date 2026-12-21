#!/usr/bin/env node
import {createInterface} from 'node:readline/promises';
import {StringDecoder} from 'node:string_decoder';
import {pathToFileURL} from 'node:url';
import {createCommandTransport} from './bridge.mjs';

import {workspaceRoot} from './config.mjs';
import {resolve} from 'node:path';
import {endpoint,serve,client} from './terminal-daemon.mjs';

const usage = 'Usage: npm run terminal -- [--cwd /notebook/path] [--timeout seconds] [--daemon | --upload file | --fetch HTTPS_URL filename | --tail handle | [--background] --exec "command"]\n' +
  'Without --exec: one command per prompt, :quit to exit. Requires a dedicated QTC Notebook terminal.';
export function parseArgs(args,env=process.env){
  const opts={cwd:null,timeout:60,command:null,help:false};
  if(args.length===1&&args[0]==='--daemon')return {...opts,daemon:true};
  if(args.length===2&&args[0]==='--upload'&&args[1].trim())return {...opts,upload:resolve(args[1])};
  if(args.length===3&&args[0]==='--fetch'){
    const url=new URL(args[1]),name=args[2];
    if(url.protocol!=='https:'||url.username||url.password||!url.hostname||
       !/^[a-zA-Z0-9_][a-zA-Z0-9_.-]{0,199}$/.test(name))throw new Error(usage);
    const source=url.href.replaceAll("'","'\\''");
    const command=[
      "cd -- '"+workspaceRoot(env).replaceAll("'","'\\''")+"' || exit 1",
      'tmp=$(mktemp .qtc-XXXXXXXX) || exit 1',
      'trap \'rm -f -- "$tmp"\' EXIT',
      "curl -q -fsSL --proto '=https' --max-redirs 5 --max-time 280 --max-filesize 536870912 -o \"$tmp\" '"+source+"' && ln -T -- \"$tmp\" "+name
    ].join('; ');
    return {...opts,timeout:300,command:'('+command+')'};
  }
  while(args.length){
    const flag=args.shift();
    if(flag==='--help'||flag==='-h')return {...opts,help:true};
    if(flag==='--background'){opts.background=true;continue;}
    if(!['--tail','--cwd','--timeout','--exec'].includes(flag)||!args.length)throw new Error(usage);
    const value=args.shift();
    if(flag==='--tail'){
      if(!/^[a-f0-9]{16}$/.test(value))throw new Error('Invalid task handle');
      opts.tail=value;
    }else if(flag==='--cwd'){
      if(!value.startsWith('/')||value.includes('\0'))throw new Error('--cwd must be an absolute Notebook path');
      opts.cwd=value;
    }else if(flag==='--timeout'){
      if(!/^\d{1,3}$/.test(value)||Number(value)<1||Number(value)>300)
        throw new Error('--timeout must be 1 to 300 seconds');
      opts.timeout=Number(value);
    }else{
      if(!value.trim()||value.includes('\0'))throw new Error('--exec requires a nonempty command');
      opts.command=value;
    }
  }
  if(opts.background&&!opts.command||opts.tail&&(opts.command||opts.cwd||opts.timeout!==60))throw new Error(usage);
  return opts;
}

// Treat child output as text, not instructions to the user's Windows terminal.
function displayFilter(){
  let state='text';
  return s=>{
    let out='';
    for(const c of s){
      if(state==='string'){if(c==='\x1b')state='string-esc';else if(c==='\x07'||c==='\x9c')state='text';continue;}
      if(state==='string-esc'){state=c==='\\'?'text':'string';continue;}
      if(state==='csi'){if(c>='@'&&c<='~')state='text';else if(c==='\x1b')state='esc';continue;}
      if(state==='esc'){
        state=c==='['?'csi':']P^_X'.includes(c)?'string':'text';
        continue;
      }
      if(c==='\x1b'){state='esc';continue;}
      if(c==='\x9b'){state='csi';continue;}
      if('\x90\x98\x9d\x9e\x9f'.includes(c)){state='string';continue;}
      if(c==='\n'||c==='\t'||(c>=' '&&(c<'\x7f'||c>'\x9f')))out+=c;
    }
    return out;
  };
}
export async function execute(driver,{command,cwd=null,timeout=60,tail,background,upload}, {signal,output,warning}){
  if(!upload&&!tail&&(typeof command!=='string'||!command.trim()||command.includes('\0')))throw new Error('Invalid command');
  const request=Buffer.from(JSON.stringify(upload?{upload}:tail?{tail}:{command,cwd,timeout,background}));
  if(request.length>16384)throw new Error('Command request exceeds 16 KiB');
  const decode=new StringDecoder('utf8'),clean=displayFilter();
  let pending='',code;
  await driver.request(request,{
    signal,
    headers(status){if(status!==200)throw new Error('Notebook rejected the command request');},
    chunk(buffer){
      pending+=buffer.toString('ascii');
      let end;
      while((end=pending.indexOf('\n'))!==-1){
        if(end>8192)throw new Error('Oversized command output frame');
        const row=JSON.parse(pending.slice(0,end));
        pending=pending.slice(end+1);
        if(code!==undefined)throw new Error('Unexpected output after exit status');
        if(typeof row.output==='string'&&/^[A-Za-z0-9+/]*={0,2}$/.test(row.output)){
          output(clean(decode.write(Buffer.from(row.output,'base64'))));
        }else if(Number.isInteger(row.exit)&&row.exit>=0&&row.exit<=255){
          code=row.exit;
          if(typeof row.error==='string')warning(displayFilter()(row.error));
        }else throw new Error('Invalid command output');
      }
      if(pending.length>8192)throw new Error('Oversized command output frame');
    }
  });
  if(pending||code===undefined)throw new Error('Notebook command output ended without a complete exit status');
  output(clean(decode.end()));
  return code;
}

async function main(){
  const opts=parseArgs(process.argv.slice(2));
  if(opts.help){console.log(usage);return;}
  if(opts.daemon){
    const server=serve(createCommandTransport(),endpoint(true));
    server.on('error',e=>{console.error(e.code);process.exitCode=1;});
    server.on('listening',()=>console.error('QTC daemon ready. Ctrl+C to stop.'));
    return;
  }
  if(!opts.upload&&!opts.tail&&opts.command===null&&!process.stdin.isTTY)throw new Error('Use --exec when stdin is not an interactive terminal');
  let driver;
  try{driver=client(endpoint());}catch{throw new Error('Start --daemon first and check the QTC key');}
  const controller=new AbortController();
  let rl;
  const interrupt=()=>{controller.abort();rl?.close();};
  const run=command=>execute(driver,{...opts,command},{
    signal:controller.signal,output:text=>process.stdout.write(text),
    warning:text=>console.error(text)
  });
  process.on('SIGINT',interrupt);
  try{
    if(opts.upload||opts.tail||opts.command!==null){process.exitCode=await run(opts.command);return;}
    console.error('Notebook commands share cwd and exported variables. Use :quit to exit.');
    rl=createInterface({input:process.stdin,output:process.stdout,historySize:0});
    rl.on('SIGINT',interrupt);
    const closed=new Promise(resolve=>rl.once('close',()=>resolve(null)));
    while(!controller.signal.aborted){
      let line;
      try{line=await Promise.race([rl.question('notebook> ',{signal:controller.signal}),closed]);}
      catch(e){if(controller.signal.aborted||e.code==='ERR_USE_AFTER_CLOSE')break;throw e;}
      if(line===null||line.trim()===':quit')break;
      if(!line.trim())continue;
      try{const status=await run(line);opts.cwd=null;if(status)console.error('Exit '+status);}
      catch(e){if(!controller.signal.aborted)console.error(e.message);}
    }
  }catch(e){if(!controller.signal.aborted)throw e;}
  finally{
    rl?.close();
    driver.close();
    process.removeListener('SIGINT',interrupt);
    if(controller.signal.aborted)process.exitCode=130;
  }
}
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href)
  main().catch(e=>{console.error(e.message);process.exitCode=1;});
