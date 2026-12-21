import {test} from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {execute,parseArgs} from '../src/terminal-cli.mjs';

test('CLI help starts without Edge or the chat bridge',()=>{
  const r=spawnSync(process.execPath,['src/terminal-cli.mjs','--help'],{encoding:'utf8'});
  assert.equal(r.status,0);
  assert.match(r.stdout,/--exec/);
  assert.equal(r.stderr,'');
  assert.equal(parseArgs(['--cwd','/mnt/workspace','--timeout','12','--exec','printf "a b"']).command,'printf "a b"');
  assert.throws(()=>parseArgs(['--cwd','C:\\tmp']));
  assert.throws(()=>parseArgs(['--timeout','301']));
});
test('command streams split UTF-8, strips terminal controls and returns the remote exit code',async()=>{
  const record=b=>JSON.stringify({output:b.toString('base64')})+'\n';
  let text='';
  const writes=[],warnings=[];
  const input=Buffer.from('你好');
  const driver={async request(body,{headers,chunk}){
    assert.deepEqual(JSON.parse(body),{command:'demo',cwd:'/somewhere',timeout:20});
    headers(200);
    const row=record(input.subarray(0,2));
    chunk(Buffer.from(row.slice(0,5)));
    chunk(Buffer.from(row.slice(5)));
    chunk(Buffer.from(record(Buffer.concat([input.subarray(2),Buffer.from('\x1b]0;unsafe')]))));
    assert.equal(text,'你好');
    chunk(Buffer.from(record(Buffer.from('\x07\x1b[31m ok\x1b[0m\r\n'))));
    chunk(Buffer.from('{"exit":7,"error":"test notice"}\n'));
  }};
  assert.equal(await execute(driver,{command:'demo',cwd:'/somewhere',timeout:20},{
    output:s=>{writes.push(s);text+=s;},warning:v=>warnings.push(v)}),7);
  assert.equal(text,'你好 ok\n');
  assert.deepEqual(warnings,['test notice']);
  assert(writes.filter(Boolean).length>1);
});
test('a disconnected worker never looks like a successful command',async()=>{
  await assert.rejects(execute({async request(_,{headers,chunk}){
    headers(200);chunk(Buffer.from('{"exit":0'));
  }},{command:'demo'},{output(){},warning(){}}),/complete exit status/);
});

test('file transfer root defaults, validation and shell quoting',()=>{
  const command=env=>parseArgs(['--fetch','https://example.org/file','file'],env).command;
  assert(command({}).startsWith("(cd -- '/mnt/workspace' ||"));
  assert(command({NOTEBOOK_WORKSPACE_ROOT:"/data/team's files"}).startsWith("(cd -- '/data/team'\\''s files' ||"));
  for(const path of ['relative','/data/../private','/data//private','/data/','/data\nother','']){
    assert.throws(()=>command({NOTEBOOK_WORKSPACE_ROOT:path}),/NOTEBOOK_WORKSPACE_ROOT/);
  }
});
