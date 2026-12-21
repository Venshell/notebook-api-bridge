import tls from 'node:tls';
import {randomBytes,createHash} from 'node:crypto';
import {mkdirSync,writeFileSync,readFileSync} from 'node:fs';
import {dirname,join} from 'node:path';
import {settings,workspaceRoot} from './config.mjs';

const secure={minVersion:'TLSv1.2',maxVersion:'TLSv1.2',ciphers:'PSK-AES256-GCM-SHA384'};
export function endpoint(create=false){
  const {keyFile,portFile}=settings();
  const dir=dirname(keyFile);
  const name='qtc-'+createHash('sha256').update(JSON.stringify([dir,portFile,process.env.NOTEBOOK_WORKSPACE_URL,workspaceRoot()])).digest('hex').slice(0,24);
  const file=join(dir,name+'.key');
  if(create){
    mkdirSync(dir,{recursive:true,mode:0o700});
    try{writeFileSync(file,randomBytes(32),{flag:'wx',mode:0o600});}
    catch(e){if(e.code!=='EEXIST')throw e;}
  }
  const key=readFileSync(file);
  if(key.length!==32)throw new Error('Invalid QTC key');
  return {key,path:process.platform==='win32'?'\\\\.\\pipe\\'+name:join(dir,name+'.sock')};
}

export function serve(driver,{key,path}){
  let tail=Promise.resolve(),count=0;
  const server=tls.createServer({...secure,handshakeTimeout:5000,
    pskCallback:(_,identity)=>identity==='qtc'?key:null},socket=>{
    const controller=new AbortController();
    socket.on('error',()=>socket.destroy());
    socket.on('close',()=>controller.abort());
    socket.setTimeout(5000,()=>socket.destroy());
    let data='';
    socket.setEncoding('utf8');
    socket.on('data',function receive(part){
      data+=part;
      if(data.length>24000)return socket.destroy();
      if(!data.endsWith('\n'))return;
      socket.off('data',receive);
      socket.on('data',()=>socket.destroy());
      const end=error=>socket.end(JSON.stringify({error,done:true})+'\n');
      if(count>=16)return end('QTC queue full');
      const body=Buffer.from(data.trim(),'base64');
      if(!body.length||body.length>16384)return end('Invalid QTC request');
      count++;
      socket.setTimeout(600000);
      function write(row){
        if(socket.destroyed||socket.writableLength>262144){
          socket.destroy();
          throw new Error('QTC client disconnected or too slow');
        }
        socket.write(JSON.stringify(row)+'\n');
      }
      tail=tail.then(async()=>{
        if(socket.destroyed)return;
        try{
          const request=JSON.parse(body);
          if(typeof request?.upload==='string'){
            await driver.upload(request.upload,controller.signal);
            write({status:200});
            write({data:Buffer.from('{"exit":0}\n').toString('base64')});
          }else await driver.request(body,{signal:controller.signal,
            headers:status=>write({status}),chunk:b=>write({data:b.toString('base64')})});
          end();
        }catch(e){if(!socket.destroyed)end(e.message);}
      }).finally(()=>{count--;});
    });
  });
  server.maxConnections=32;
  server.on('close',()=>driver.close());
  return server.listen(path);
}

export function client({key,path}){
  return {request(body,{signal,headers,chunk}){
    return new Promise((resolve,reject)=>{
      const socket=tls.connect({...secure,path,signal,rejectUnauthorized:false,
        pskCallback:()=>({identity:'qtc',psk:key})},()=>socket.write(body.toString('base64')+'\n'));
      socket.setTimeout(610000,()=>socket.destroy(new Error('QTC daemon timeout')));
      socket.on('error',reject);
      socket.on('close',()=>reject(new Error('QTC daemon disconnected before completion')));
      socket.setEncoding('utf8');
      let pending='';
      socket.on('data',part=>{
        pending+=part;
        try{
          let pos;
          while((pos=pending.indexOf('\n'))>=0){
            const row=JSON.parse(pending.slice(0,pos));
            pending=pending.slice(pos+1);
            if(row.error)throw new Error(row.error);
            if(row.done){socket.end();resolve();return;}
            if(row.status!==undefined)headers(row.status);
            else chunk(Buffer.from(row.data,'base64'));
          }
          if(pending.length>262144)throw new Error('Oversized QTC response');
        }catch(e){socket.destroy();reject(e);}
      });
    });
  },close(){}};
}
