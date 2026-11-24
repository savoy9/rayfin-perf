import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve, join, dirname } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { acceptance } from './acceptance.mjs';
const exec = promisify(execFile), root = resolve(import.meta.dirname,'..');
const npm = process.platform==='win32' ? join(process.execPath,'..','node_modules','npm','bin','npm-cli.js') :
  await import('node:fs/promises').then(fs=>fs.realpath(join(dirname(process.execPath),'npm')));
const command = (args,cwd) => exec(process.execPath,[npm,...args],{
  cwd,timeout:240000,maxBuffer:2*1024*1024,
  env:{...process.env,npm_config_audit:'false',npm_config_fund:'false',npm_config_logs_max:'0'}
});
const scratch=await mkdtemp(join(tmpdir(),'pulse-consumer-'));
const artifacts=join(root,'artifacts');
const outcome={schema:'rayfin-pulse-acceptance',version:1,status:'failed',packages:[],acceptance:null};
try {
  await mkdir(artifacts,{recursive:true});
  const generated=['dashboard/schema.js','dashboard/results.json'];
  for(const file of generated)await rm(join(root,'packages','cli',file),{force:true});
  // prepack (build.mjs) must run even if the ambient npm config disables lifecycle scripts.
  const packed=JSON.parse((await command(['pack','--workspaces','--json','--ignore-scripts=false','--pack-destination',artifacts],root)).stdout);
  const expectedVersion=JSON.parse(await readFile(join(root,'packages','cli','package.json'),'utf8')).version;
  for(const entry of packed){
    if(entry.version!==expectedVersion)throw new Error('unexpected-package-version');
    const listed=new Set(entry.files.map(f=>f.path));
    if(entry.name==='@rayfin-pulse/cli'){
      for(const file of [...generated,'bin.mjs','cli.mjs','dashboard/index.html','dashboard/app.js','dashboard/style.css','rayfin/rayfin.yml'])
        if(!listed.has(file))throw new Error('missing-packed-file');
    }
    const bytes=await readFile(join(artifacts,entry.filename));
    outcome.packages.push({name:entry.name,version:entry.version,file:entry.filename,
      sha256:createHash('sha256').update(bytes).digest('hex'),sizeBytes:bytes.length});
  }
  await writeFile(join(scratch,'package.json'),JSON.stringify({name:'pulse-clean-consumer',private:true,type:'module'}));
  await command(['install','--ignore-scripts','--no-audit','--no-fund',...outcome.packages.map(p=>join(artifacts,p.file))],scratch);
  const require=createRequire(join(scratch,'package.json'));
  if(process.platform==='linux'&&process.argv.includes('--install-browser')){
    await exec(process.execPath,[join(dirname(require.resolve('playwright-core/package.json')),'cli.js'),'install','--with-deps','chromium'],
      {cwd:scratch,timeout:240000,maxBuffer:2*1024*1024});
  }
  outcome.acceptance=await acceptance(scratch);
  for(const p of outcome.packages){
    const digest=createHash('sha256').update(await readFile(join(artifacts,p.file))).digest('hex');
    if(digest!==p.sha256)throw new Error('archive-changed');
  }
  outcome.status='passed';
}catch(error){
  outcome.reason=/^[a-z][a-z0-9-]{0,80}$/.test(error.message)?error.message:'packaged-acceptance-failed';
  // Assertion text is authored by these tests, never subprocess streams or registry configuration.
  if(error.code==='ERR_ASSERTION')outcome.assertion=error.message.split('\n')[0];
  process.exitCode=1;
}finally{
  await rm(scratch,{recursive:true});
  const outIndex=process.argv.indexOf('--out');
  if(outIndex>=0)await writeFile(process.argv[outIndex+1],JSON.stringify(outcome,null,2),{flag:'wx'});
  console.log(JSON.stringify(outcome,null,2));
}
