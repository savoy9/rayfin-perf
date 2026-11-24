import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createPulse, createRum } from '@rayfin-pulse/sdk';
import { compare, validateResult } from '@rayfin-pulse/sdk/schema';
import { scenario } from '../packages/cli/scenario.mjs';
import { openResults } from '../packages/cli/server.mjs';
import { preflightOutput, formatComparison } from '../packages/cli/cli.mjs';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { get } from 'node:http';

export function result() {
  return { schema: 'rayfin-pulse', version: 1, appId:'app',environment:'test',label:'baseline',evidence:'fixture',
    conditions:{profile:'cold',runs:2,viewport:{width:1280,height:720},timeoutMs:1000,settleMs:100,
      reportId:'report',requiredVisuals:['summary'],steps:[]},
    samples:Array.from({length:2},()=>({status:'complete',reason:'ready',
      metrics:{ttfbMs:10,fcpMs:20,lcpMs:30,reportReadyMs:40},
      lcp:{state:'settled',observedUntilMs:140,windowMs:100},spans:[],steps:[],
      support:{navigation:true,paint:true,lcp:true,longtask:true,loaf:false}})) };
}
test('generation tokens reject delayed callbacks and null/unmounted elements', () => {
  const p=createPulse({reportId:'report',visualIds:['summary'],spanIds:['boot']});
  const old=p.scope;
  p.visualLayoutReady(old);p.visualQueryStart('summary',old);
  p.visualDataCommitted('summary',old);
  assert.equal(p.visualReady('summary',old,null),false);
  const fresh=p.beginInteraction('filter',['summary']);
  assert.equal(p.visualDataCommitted('summary',old),false);
  assert.equal(p.visualReady('summary',old,{isConnected:true}),false);
  assert.equal(p.visualDataCommitted('summary',fresh),false);
  p.visualQueryStart('summary',fresh);p.visualDataCommitted('summary',fresh);
  assert.equal(p.snapshot().spans.length,2);
  p.dispose();
  assert.equal(p.visualLayoutReady(fresh),false);
});
test('early layout calls remain valid and registered IDs are mandatory',()=>{
  const p=createPulse({reportId:'report',visualIds:['summary']});
  assert.equal(p.visualLayoutReady(p.scope),true);
  assert.equal(p.visualLayoutReady(p.scope),true);
  assert.throws(()=>p.visualQueryStart('raw name',p.scope),/unregistered/);
  assert.throws(()=>p.startSpan('title',p.scope),/unregistered/);
  const inherited=createPulse({reportId:'report',visualIds:['constructor']});
  assert.equal(inherited.visualQueryStart('constructor',inherited.scope),true);
});
test('RUM stays off by default and emits no transport calls',async()=>{
  let calls=0;
  const rum=createRum({appId:'app',environment:'prod',routeIds:['home'],onFlush:()=>calls++});
  assert.equal(rum.record({kind:'page',id:'home'}),false);
  assert.equal(await rum.flush(),false);assert.equal(calls,0);
});
test('opt-in RUM uniformly retains sampling decision, strips fields and bounds queue',async()=>{
  const batches=[];
  const rum=createRum({enabled:true,sampleRate:1,appId:'app',environment:'prod',
    routeIds:['home'],eventIds:['filter'],maxEvents:1,onFlush:batch=>batches.push(batch)});
  assert.equal(rum.sampled,true);
  assert.equal(rum.record({kind:'page',id:'home',url:'https://secret',value:'private'}),true);
  assert.equal(rum.record({kind:'usage',id:'filter'}),false);
  await rum.flush();assert.equal(batches[0].dropped,1);
  assert.equal(JSON.stringify(batches).includes('secret'),false);
  assert.equal(JSON.stringify(batches).includes('private'),false);
  assert.throws(()=>rum.record({kind:'span',id:'unregistered',phase:'custom',durationMs:1}));
  assert.throws(()=>createRum({appId:'app',environment:'prod',cohortKeyHash:'a'.repeat(64)}),/permission/);
});
test('transport errors propagate, no hidden retry',async()=>{
  let calls=0;
  const rum=createRum({enabled:true,sampleRate:1,appId:'app',environment:'prod',routeIds:['home'],
    onFlush:()=>{calls++;throw new Error('transport-failed');}});
  rum.record({kind:'page',id:'home'});await assert.rejects(rum.flush(),/transport-failed/);
  assert.equal(calls,1);assert.equal(await rum.flush(),false);
});
test('partial LCP coverage and incompatible observation windows withhold deltas in all formats',()=>{
  const base=result(), candidate=result();candidate.label='candidate';
  candidate.samples[1].lcp.state='deadline';
  let c=compare([base,candidate]);
  assert.equal(c[0].metrics.lcpMs.deltaMs,null);
  assert.equal(c[0].metrics.lcpMs.reason,'incompatible-lcp-coverage');
  assert.match(formatComparison(c,'markdown'),/incompatible-lcp-coverage/);
  assert.match(formatComparison(c,'json'),/incompatible-lcp-coverage/);
  candidate.conditions.settleMs=200;candidate.samples.forEach(s=>{
    s.lcp.windowMs=200;s.lcp.observedUntilMs=240;
  });
  candidate.samples[1].lcp.state='settled';
  c=compare([base,candidate]);assert.equal(c[0].metrics.lcpMs.deltaMs,null);
  assert.ok(c[0].differences.includes('settleMs'));
});
test('cohorts, profiles, app/environment and evidence are comparison boundaries',()=>{
  for(const key of ['profile','requiredVisuals','reportId']){
    const a=result(),b=result();
    b.conditions[key]=key==='profile'?'primed':key==='reportId'?'other':['trend'];
    assert.equal(compare([a,b])[0].metrics.reportReadyMs.deltaMs,null);
  }
  const c=compare([result(),result(),result()]);assert.equal(c.length,2);
});
test('validator rejects data-bearing fields, unsupported schema and contradictory timing',()=>{
  for(const mutate of [
    r=>r.url='https://secret',
    r=>r.samples[0].query='private',
    r=>r.version=2,
    r=>r.samples[0].lcp.observedUntilMs=1,
    r=>r.samples[0].status='auth-required',
    r=>r.samples[0].spans.push({id:'secret title',phase:'custom',stepId:null,startMs:0,endMs:1}),
    r=>r.samples[0].spans.push({id:'boot',phase:'custom',stepId:null,startMs:2,endMs:1})
  ]){const r=result();mutate(r);assert.throws(()=>validateResult(r));}
});
test('scenario rejects unknown executable escape hatches and unsafe inputs',()=>{
  for(const config of [{url:'file:///private'}, {url:'http://user:pass@localhost'}, {url:'http://localhost',prepareModule:'private'},
    {url:'http://localhost',runs:31}, {url:'http://localhost',requiredVisuals:['raw name']}]){
    assert.throws(()=>scenario(config));
  }
  assert.equal(scenario({url:'http://localhost'}).evidence,'local-dev');
});
test('output collisions and missing parents fail before capture',async()=>{
  const dir=await mkdtemp(join(tmpdir(),'pulse-output-'));
  try{
    const path=join(dir,'existing.json');await writeFile(path,'keep');
    await assert.rejects(preflightOutput(path),{code:'EEXIST'});
    await assert.rejects(preflightOutput(join(dir,'absent','x.json')),{code:'ENOENT'});
  }finally{await rm(dir,{recursive:true});}
});
test('local server serves only allow-listed files and denies hostile origins and Host headers',async()=>{
  const {server,url}=await openResults([result()]);
  try{
    assert.equal((await fetch(url+'/results.json')).status,200);
    assert.equal((await fetch(url+'/schema.js')).status,200);
    assert.equal((await fetch(url+'/../package.json')).status,404);
    assert.equal((await fetch(url+'/results.json',{headers:{Origin:'https://evil.invalid'}})).status,403);
    const hostileHost = await new Promise((resolve,reject) => {
      get(url+'/results.json',{headers:{Host:'evil.invalid'}},response=>{
        response.resume();resolve(response.statusCode);
      }).on('error',reject);
    });
    assert.equal(hostileHost,403);
    assert.equal((await fetch(url+'/',{method:'POST'})).status,403);
  }finally{await new Promise(resolve=>server.close(resolve));}
});
