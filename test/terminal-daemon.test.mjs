import {test} from 'node:test';
import assert from 'node:assert/strict';
import {once} from 'node:events';
import {randomBytes} from 'node:crypto';
import {serve,client} from '../src/terminal-daemon.mjs';
import {parseArgs,execute} from '../src/terminal-cli.mjs';

test('authenticated socket queues commands on a single driver',async t=>{
  const address={key:randomBytes(32),path:process.platform==='win32'?'\\\\.\\pipe\\qtc-test-'+process.pid:'/tmp/qtc-test-'+process.pid};
  let active=0,peak=0;
  const seen=[],files=[];
  const server=serve({async upload(path){files.push(path);},async request(body,{headers,chunk}){
    peak=Math.max(peak,++active);
    seen.push(JSON.parse(body));
    await new Promise(resolve=>setImmediate(resolve));
    headers(200);
    chunk(Buffer.from('{"exit":7}\n'));
    active--;
  },close(){}},address);
  t.after(()=>server.close());
  await once(server,'listening');
  const run=(opts,addr=address)=>execute(client(addr),opts,{output(){},warning(){}});
  await assert.rejects(run({command:'bad'},{...address,key:randomBytes(32)}));
  const task='0123456789abcdef';
  assert.deepEqual(await Promise.all([run(parseArgs(['--background','--exec','pwd'])),run(parseArgs(['--tail',task]))]),[7,7]);
  const file=parseArgs(['--upload','demo.zip']);
  assert.equal(await run(file),0);
  assert.deepEqual(files,[file.upload]);
  assert.equal(peak,1);
  assert.equal(seen.length,2);
  assert(seen.some(row=>row.background));
  assert(seen.some(row=>row.tail===task));
  assert.throws(()=>parseArgs(['--tail','bad']));
  assert.throws(()=>parseArgs(['--fetch','http://example.org','test']));
  assert.throws(()=>parseArgs(['--fetch','https://example.org','../test']));
  assert.match(parseArgs(['--fetch','https://example.org/file','test']).command,/--max-filesize/);
});
