'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const {spawnSync}=require('node:child_process');
const {makeTempDir}=require('./helpers');
const entries=['serve','poll','watch'];
function sandbox(t){
  const dir=makeTempDir();
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  for(const item of ['src','test/helpers.js','test/scope-probe.cjs','test/entry-lock-worker.cjs','integrations/bill-manager/watch-drill.js']){
    fs.cpSync(path.resolve(__dirname,'..',item),path.join(dir,item),{recursive:true});
  }
  return (entry,mode,peer)=>{
    const p=spawnSync(process.execPath,['test/entry-lock-worker.cjs',entry,mode,...(peer?[peer]:[])],{
      cwd:dir,env:{OFFLINE_LOCK_FIXTURE:path.join(dir,'test'),TMPDIR:dir,TZ:'Asia/Shanghai',NODE_PATH:path.resolve(__dirname,'../node_modules')},
      encoding:'utf8',timeout:mode==='full'?97000:8000
    });
    assert.equal(p.status,0,p.stderr);
    for(const line of p.stdout.split('\n'))if(line.startsWith('RESULT')||line.startsWith('SCOPE'))console.log(line);
  };
}
for(const [i,entry] of entries.entries()){
  const peer=entries[(i+1)%3];
  for(const mode of ['late','cancel','failure','disconnect','launch','hang']){
    test(entry+' '+mode+' blocks manual, next cycle and '+peer,t=>{
      const run=sandbox(t);
      run(entry,mode,peer);
      if(mode==='hang'||mode==='launch'||mode==='failure')run(peer,'peer');
      else run(peer,'tokens');
    });
  }
  test(entry+' dead owner quarantine',t=>{
    const run=sandbox(t);run(entry,'orphan');run(peer,'peer');
  });
}
test('changed on-disk token cannot be released or stolen',t=>{
  const run=sandbox(t);run('watch','corrupt');run('poll','peer');
});
if(process.env.FULL_DEADLINE==='1')test('serve unscaled 90 second deadline',t=>sandbox(t)('serve','full','watch'));

for(const [i,entry] of entries.entries()){
  const peer=entries[(i+1)%3];
  for(const mode of ['late','cancel','launch','never','lateNever','reject','openReject','slowClose','work','write','writeReject','runner','runnerReject']){
    test('scope '+entry+' '+mode+' peer '+peer,t=>{
      const run=sandbox(t);
      run(entry,'cf-'+mode,peer);
      if(['launch','never','lateNever','reject','openReject','writeReject'].includes(mode))run(peer,'cf-peer');
    });
  }
}
