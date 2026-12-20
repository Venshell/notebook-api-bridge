/** Keep SSE records atomic even when the terminal sends arbitrary slices. */
import {StringDecoder} from 'node:string_decoder';
const MAX_RECORD=256*1024;
const END=/\r\n\r\n|\n\n|\r\r/;

export function sseFrames(write) {
  const decoder=new StringDecoder('utf8');
  let pending='', terminal=false, failed=false;
  return {
    push(chunk) {
      if(terminal)return;
      pending+=decoder.write(chunk);
      let boundary;
      while((boundary=END.exec(pending))) {
        const body=pending.slice(0,boundary.index);
        pending=pending.slice(boundary.index+boundary[0].length);
        if(Buffer.byteLength(body,'utf8')>MAX_RECORD)throw new Error('Notebook sent an oversized SSE record');
        const fields=body.split(/\r\n|\n|\r/);
        const data=fields.filter(line=>line==='data'||line.startsWith('data:')).map(line=>line.slice(5).replace(/^ /,''));
        if(data.length){
          const val=data.join('\n');
          if(val==='[DONE]')terminal=true;
          else{
            let decoded;
            try{decoded=JSON.parse(val);}catch{throw new Error('Notebook sent an incomplete SSE JSON record');}
            if(!decoded||typeof decoded!=='object'||Array.isArray(decoded))throw new Error('Notebook sent an invalid SSE payload');
            if(decoded.error)failed=true;
          }
        }
        if(body)write(body+'\n\n');
        if(terminal)return;
      }
      if(Buffer.byteLength(pending,'utf8')>MAX_RECORD)throw new Error('Notebook sent an oversized SSE record');
    },
    end(){
      if(terminal)return;
      pending+=decoder.end();
      if(failed&&!pending.trim())return;
      throw new Error(pending?'Notebook stream ended midway through a response record':'Notebook stream ended before [DONE]');
    },
    get terminal(){return terminal;}
  };
}
