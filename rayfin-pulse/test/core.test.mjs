import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createPulse, createRum } from '@rayfin-pulse/sdk';
import { compare, validateResult, summarize, canonical, fitResult, serializeResult } from '@rayfin-pulse/sdk/schema';
import { frameGate, performStep } from '../packages/cli/runner.mjs';
import { scenario } from '../packages/cli/scenario.mjs';
import { openResults } from '../packages/cli/server.mjs';
import { preflightOutput, formatComparison, errorCode, guidance } from '../packages/cli/cli.mjs';
import { mkdtemp, writeFile, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { get } from 'node:http';

const support = () => ({navigation:true,paint:true,lcp:true,longtask:true,loaf:false});
export function result() {
  return { schema: 'rayfin-pulse', version: 1, appId:'app',environment:'test',label:'baseline',evidence:'fixture',
    conditions:{mode:'instrumented',targetId:'page',profile:'cold',runs:2,viewport:{width:1280,height:720},timeoutMs:1000,
      settleMs:100,spanBudget:2000,browser:{channel:'msedge',version:'159.0'},reportId:'report',
      visualPool:['summary'],requiredVisuals:['summary'],steps:[]},
    samples:Array.from({length:2},()=>({status:'complete',reason:'ready',documentCache:'network',
      metrics:{ttfbMs:10,fcpMs:20,lcpMs:30,reportReadyMs:40},
      lcp:{state:'settled',anchor:'report-ready',anchorMs:40,cutoffMs:140,observedUntilMs:140,windowMs:100},
      spans:[{source:'app',id:'summary',phase:'query-wait',stepId:null,startMs:5,endMs:30}],truncatedSpans:0,steps:[],
      support:support()})) };
}
export function withStep(r) {
  r.conditions.steps=[{id:'filter',action:'click',timeoutMs:1000,requiredVisuals:['summary']}];
  r.samples.forEach(s=>{
    s.steps=[{id:'filter',status:'complete',durationMs:50}];
    s.spans.push({source:'runner',id:'filter',phase:'interaction',stepId:'filter',startMs:200,endMs:250});
  });
  return r;
}
export function browserOnly() {
  const r=result();
  Object.assign(r.conditions,{mode:'browser-only',targetId:null,reportId:null,visualPool:[],requiredVisuals:[]});
  r.samples.forEach(s=>{
    Object.assign(s,{status:'not-instrumented',reason:'browser-only',spans:[]});
    s.metrics.reportReadyMs=null;
    s.lcp={state:'window-limited',anchor:'fcp',anchorMs:20,cutoffMs:120,observedUntilMs:120,windowMs:100};
  });
  return r;
}
export function scrubbedSample(r,reason) {
  const s=r.samples[0];
  Object.assign(s,{status:reason==='auth-gate'?'auth-required':'failed',reason,documentCache:'unknown',spans:[],truncatedSpans:0,steps:[],
    metrics:{ttfbMs:null,fcpMs:null,lcpMs:null,reportReadyMs:null},
    lcp:{state:'not-observed',anchor:null,anchorMs:null,cutoffMs:null,observedUntilMs:null,windowMs:100}});
  return r;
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
  Object.assign(candidate.samples[1].support,{lcp:false});
  Object.assign(candidate.samples[1].lcp,{state:'unsupported'});candidate.samples[1].metrics.lcpMs=null;
  let c=compare([base,candidate]);
  assert.equal(c[0].metrics.lcpMs.deltaMs,null);
  assert.equal(c[0].metrics.lcpMs.reason,'incompatible-lcp-coverage');
  assert.match(formatComparison(c,'markdown'),/incompatible-lcp-coverage/);
  assert.match(formatComparison(c,'json'),/incompatible-lcp-coverage/);
  const wide=result();wide.conditions.settleMs=200;wide.samples.forEach(s=>Object.assign(s.lcp,{windowMs:200,cutoffMs:240,observedUntilMs:240}));
  c=compare([base,wide]);assert.equal(c[0].metrics.lcpMs.deltaMs,null);
  assert.ok(c[0].differences.includes('settleMs'));
});
test('cohorts, profiles, targets, browsers and steps are comparison boundaries; unordered cohorts are canonical',()=>{
  const mutations={profile:c=>c.profile='primed',requiredVisuals:c=>{c.visualPool=['summary','trend'];c.requiredVisuals=['trend'];},
    reportId:c=>c.reportId='other',targetId:c=>c.targetId='other-page',browser:c=>c.browser={channel:'chrome',version:'159.0'},
    version:c=>c.browser.version='160.0'};
  for(const [name,mutate] of Object.entries(mutations)){
    const a=result(),b=result();mutate(b.conditions);
    const [c]=compare([a,b]);
    assert.equal(c.blocker,'incompatible-conditions',name);
    assert.equal(c.metrics.reportReadyMs.deltaMs,null);assert.equal(c.captureRate.deltaPoints,null);
  }
  const a=result(),b=result();
  a.conditions.visualPool=['summary','trend'];a.conditions.requiredVisuals=['summary','trend'];
  b.conditions.visualPool=['trend','summary'];b.conditions.requiredVisuals=['trend','summary'];
  assert.equal(compare([a,b])[0].blocker,null);
  assert.deepEqual(canonical({b:1,a:{visualPool:['z','a'],steps:[{id:'b'},{id:'a'}]}}),
    {a:{steps:[{id:'b'},{id:'a'}],visualPool:['a','z']},b:1});
  const s1=withStep(result()),s2=withStep(result());s2.conditions.steps[0].timeoutMs=900;
  assert.ok(compare([s1,s2])[0].differences.includes('steps'));
  s2.conditions.steps[0].timeoutMs=1000;s2.conditions.steps[0].action='type';
  assert.equal(compare([s1,s2])[0].steps.filter.deltaMs,null);
  const c=compare([result(),result(),result()]);assert.equal(c.length,2);
});
test('unidentified bench targets never produce deltas',()=>{
  const a=browserOnly(),b=browserOnly();
  const [c]=compare([a,b]);
  assert.equal(c.blocker,'unidentified-target');
  assert.equal(c.metrics.fcpMs.deltaMs,null);assert.equal(c.captureRate.deltaPoints,null);
  assert.equal(c.readyRate.baseline,null);
  assert.match(formatComparison([c],'text'),/Target not identified/);
  a.conditions.targetId=b.conditions.targetId='home';
  assert.equal(compare([a,b])[0].metrics.fcpMs.deltaMs,0);
});
test('step timings are summarized with coverage in JSON and markdown',()=>{
  const a=withStep(result()),b=withStep(result());b.label='candidate';
  const [c]=compare([a,b]);
  assert.equal(c.steps.filter.deltaMs,0);assert.equal(c.steps.filter.candidate.count,2);
  const s=summarize(a);assert.equal(s.steps.filter.p50,50);assert.equal(s.readyRate,1);
  assert.match(formatComparison([c],'markdown'),/step:filter \| 50 \| 50 \| 0 \| 2 \/ 2/);
});
test('validator rejects data-bearing fields, unsupported schema and contradictory combinations',()=>{
  const cases={
    url:r=>r.url='https://secret',
    query:r=>r.samples[0].query='private',
    version:r=>r.version=2,
    lcpWindow:r=>r.samples[0].lcp.observedUntilMs=1,
    authWithTiming:r=>{r.samples[0].status='auth-required';r.samples[0].reason='auth-gate';},
    nullTimingComplete:r=>r.samples[0].metrics.reportReadyMs=null,
    failedReasonAsIncomplete:r=>{r.samples[0].status='incomplete';r.samples[0].reason='wrong-document';},
    rawSpanName:r=>r.samples[0].spans.push({source:'app',id:'secret title',phase:'custom',stepId:null,startMs:0,endMs:1}),
    reversed:r=>r.samples[0].spans.push({source:'app',id:'boot',phase:'custom',stepId:null,startMs:2,endMs:1}),
    browserPhaseAsApp:r=>r.samples[0].spans.push({source:'app',id:'boot',phase:'longtask',stepId:null,startMs:0,endMs:1}),
    settleAtTimeout:r=>r.conditions.settleMs=r.conditions.timeoutMs,
    lcpAfterCutoff:r=>r.samples[0].metrics.lcpMs=141,
    lcpUnsettled:r=>Object.assign(r.samples[0].lcp,{state:'deadline',observedUntilMs:100}),
    budgetTooSmall:r=>r.conditions.spanBudget=3,
    stepWithoutInteraction:r=>{withStep(r);r.samples[0].spans=r.samples[0].spans.filter(s=>s.phase!=='interaction');},
    stepSpanMismatch:r=>{withStep(r);r.samples[0].spans.find(s=>s.phase==='interaction').endMs+=5;},
    noPaintWithAnchor:r=>{const b=browserOnly();Object.assign(r,b);r.samples[0].status='incomplete';r.samples[0].reason='no-paint';},
    primerWithTiming:r=>{r.samples[0].status='failed';r.samples[0].reason='primer-failed';},
    browserOnlySettled:r=>{Object.assign(r,browserOnly());r.samples[0].lcp.state='settled';},
    instrumentedWindowLimited:r=>r.samples[0].lcp.state='window-limited',
    fcpAfterCutoff:r=>r.samples[0].metrics.fcpMs=150,
    partialMetricPastObservation:r=>{Object.assign(r.samples[1],{status:'incomplete',reason:'deadline'});
      r.samples[1].metrics={ttfbMs:10,fcpMs:950,lcpMs:null,reportReadyMs:null};
      Object.assign(r.samples[1].lcp,{state:'deadline',anchor:null,anchorMs:null,cutoffMs:null,observedUntilMs:900});}
  };
  for(const [name,mutate] of Object.entries(cases)){
    const r=result();mutate(r);assert.throws(()=>validateResult(r),undefined,name);
  }
  const honest=result();Object.assign(honest.samples[1],{status:'incomplete',reason:'deadline'});
  honest.samples[1].metrics.reportReadyMs=null;honest.samples[1].metrics.lcpMs=null;
  Object.assign(honest.samples[1].lcp,{state:'deadline',anchor:null,anchorMs:null,cutoffMs:null,observedUntilMs:900});
  assert.doesNotThrow(()=>validateResult(honest));
  assert.equal(summarize(honest).statusCounts.incomplete,1);assert.equal(summarize(honest).reasonCounts.deadline,1);
  assert.doesNotThrow(()=>validateResult(scrubbedSample(result(),'auth-gate')));
  assert.doesNotThrow(()=>validateResult(scrubbedSample(result(),'primer-failed')));
  // A late first paint (after the frozen cutoff) is an honest null, not a validation failure.
  const lateFcp=result();lateFcp.samples[0].metrics.fcpMs=null;lateFcp.samples[0].metrics.lcpMs=null;
  assert.doesNotThrow(()=>validateResult(lateFcp));
});
test('scenario rejects unknown executable escape hatches and unsafe inputs',()=>{
  for(const config of [{url:'file:///private'}, {url:'http://user:pass@localhost'}, {url:'http://localhost',prepareModule:'private'},
    {url:'http://localhost',runs:31}, {url:'http://localhost',requiredVisuals:['raw name']},
    {url:'http://localhost',settleMs:1000,timeoutMs:1000},
    {url:'http://localhost',reportId:'r',requiredVisuals:['a'],steps:[{id:'s',action:'click',selector:'#x',requiredVisuals:['b']}]},
    {url:'http://localhost',reportId:'r',requiredVisuals:['a'],spanBudget:2}]){
    assert.throws(()=>scenario(config));
  }
  const s=scenario({url:'http://localhost'});
  assert.equal(s.evidence,'local-dev');assert.equal(s.targetId,null);
  const pooled=scenario({url:'http://localhost',reportId:'r',visualPool:['a','b'],requiredVisuals:['a'],
    steps:[{id:'tab',action:'click',selector:'#t',requiredVisuals:['b']}]});
  assert.deepEqual(pooled.visualPool,['a','b']);assert.equal(pooled.steps[0].timeoutMs,pooled.timeoutMs);
});
test('output is published exclusively; a failed run leaves nothing and never overwrites',async()=>{
  const dir=await mkdtemp(join(tmpdir(),'pulse-output-'));
  try{
    const path=join(dir,'existing.json');await writeFile(path,'keep');
    await assert.rejects(preflightOutput(path),{code:'EEXIST'});
    await assert.rejects(preflightOutput(join(dir,'absent','x.json')),{code:'ENOENT'});
    const target=join(dir,'out.json');
    const failed=await preflightOutput(target);await failed.abort();
    assert.deepEqual((await readdir(dir)).sort(),['existing.json']);
    const first=await preflightOutput(target),second=await preflightOutput(target);
    await first.commit('one');
    await assert.rejects(second.commit('two'),{code:'EEXIST'});
    assert.equal(await readFile(target,'utf8'),'one');
    assert.deepEqual((await readdir(dir)).sort(),['existing.json','out.json']);
  }finally{await rm(dir,{recursive:true});}
});
test('launch failures carry actionable guidance',()=>{
  assert.equal(errorCode(new Error('browser-launch-failed')),'browser-launch-failed');
  assert.match(guidance['browser-launch-failed'],/--channel/);
  assert.equal(errorCode(new Error('C:\\secret path failed')),'check-arguments-paths-and-browser');
});
test('SDK bounds span storage without throwing, and RUM failures never reach app callbacks',()=>{
  const p=createPulse({reportId:'report',visualIds:['summary'],spanIds:['boot'],maxSpans:2,
    rum:{record(){throw new Error('rum-down');}}});
  for(let i=0;i<5;i++){p.startSpan('boot',p.scope);assert.doesNotThrow(()=>p.endSpan('boot',p.scope));}
  const snap=p.snapshot();
  assert.equal(snap.spans.length,2);assert.equal(snap.droppedSpans,3);assert.ok(snap.rumErrors>=1);
  const recorded=[];
  const caller=createPulse({reportId:'report',visualIds:['summary'],spanIds:['boot'],rum:{record:e=>recorded.push(e)}});
  caller.startSpan('boot',caller.scope);caller.endSpan('boot',caller.scope);
  assert.equal(recorded.length,1);
  assert.equal(JSON.stringify(recorded).includes('http'),false);
});
test('registration limits apply to the combined visual and custom ID space',()=>{
  const many=n=>Array.from({length:n},(_,i)=>`v${i}`);
  assert.throws(()=>createPulse({reportId:'r',visualIds:many(60),spanIds:many(60).map(x=>`s${x}`)}));
  assert.throws(()=>createPulse({reportId:'r',visualIds:['a'],spanIds:['a']}));
  assert.throws(()=>createPulse({reportId:'r',visualIds:['a'],initialVisuals:['b']}));
  assert.doesNotThrow(()=>createPulse({reportId:'r',visualIds:many(50),spanIds:many(50).map(x=>`s${x}`)}));
  const pool=createPulse({reportId:'r',visualIds:['a','b'],initialVisuals:['a']});
  assert.deepEqual(pool.snapshot().visualIds,['a','b']);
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

test('step comparison uses the ordered union and keeps candidate-only summaries',()=>{
  const a=withStep(result()),b=withStep(result());b.label='candidate';
  b.conditions.steps[0].id='tab';b.samples.forEach(s=>{s.steps[0].id='tab';s.spans.find(x=>x.phase==='interaction').id='tab';
    s.spans.find(x=>x.phase==='interaction').stepId='tab';});
  const [c]=compare([a,b]);
  assert.deepEqual(Object.keys(c.steps),['filter','tab']);
  assert.equal(c.steps.filter.candidate,null);assert.equal(c.steps.filter.reason,'missing-in-candidate');
  assert.equal(c.steps.tab.baseline,null);assert.equal(c.steps.tab.candidate.p50,50);assert.equal(c.steps.tab.deltaMs,null);
  for(const format of ['text','markdown','json'])assert.doesNotThrow(()=>formatComparison([c],format));
  assert.match(formatComparison([c],'markdown'),/step:tab \| n\/a \| 50 \| n\/a \| missing \/ 2 \| missing-in-baseline/);
});
test('fitResult keeps interactions, truncates optional spans truthfully and rejects the impossible',()=>{
  const r=withStep(result());
  r.conditions.spanBudget=5000;
  r.samples.forEach(s=>{for(let i=0;i<400;i++)s.spans.push({source:'app',id:'summary',phase:'query-wait',stepId:null,startMs:i,endMs:i+1});});
  const size=Buffer.byteLength(serializeResult(r));
  assert.equal(fitResult(r,size),r);
  const fitted=fitResult(r,size-1);
  assert.ok(Buffer.byteLength(serializeResult(fitted))<=size-1);
  fitted.samples.forEach((s,i)=>{
    assert.ok(s.spans.some(x=>x.phase==='interaction'));
    assert.equal(s.spans.length+s.truncatedSpans,r.samples[i].spans.length+r.samples[i].truncatedSpans);
  });
  assert.ok(fitted.samples.some(s=>s.truncatedSpans>0));
  assert.throws(()=>fitResult(r,1000),/result-too-large/);
});
test('frame gate: visible 401/403 child gates, hidden child does not, uninspectable visible child is not absence',async()=>{
  const frame=({status,visible=true,url='http://127.0.0.1/x',broken=false,detached=false,scriptCreatedInitial=false})=>{
    const f={url:()=>url,isDetached:()=>detached,parentFrame:()=>main,
      frameElement:async()=>{if(broken)throw new Error('gone');return {evaluate:async()=>visible,dispose:async()=>{}};},
      evaluate:async()=>{if(broken)throw new Error('gone');return {docId:'owned-document',status,authSeen:false,blank:false,scriptCreatedInitial};},status};
    return f;
  };
  const main={parentFrame:()=>null};
  const page=list=>({frames:()=>[main,...list],mainFrame:()=>main});
  const c={auth:[]};
  const gate=(list)=>frameGate(page(list),c);
  assert.equal(await gate([frame({status:403})]),true);
  assert.equal(await gate([frame({status:401})]),true);
  assert.equal(await gate([frame({status:403,visible:false})]),false);
  assert.equal(await gate([frame({status:200})]),false);
  assert.equal(await gate([frame({status:403,detached:true})]),false);
  await assert.rejects(gate([frame({status:0})]),{reason:'frame-uninspectable'});
  assert.equal(await gate([frame({status:0,scriptCreatedInitial:true})]),false);
  assert.equal(await gate([frame({status:403,scriptCreatedInitial:true})]),true);
  await assert.rejects(gate([frame({status:null,scriptCreatedInitial:true})]),{reason:'frame-uninspectable'});
  await assert.rejects(gate([frame({status:200,broken:true})]),{reason:'frame-uninspectable'});
});
test('step deadline bounds stalled actionability and prevents dispatch after exhausted preparation',async()=>{
  let fills=0,clicks=0,disposed=0;
  const handle={evaluate:async()=>({supported:true,value:''}),isVisible:async()=>true,isEditable:()=>new Promise(()=>{}),
    fill:async()=>fills++,click:async()=>clicks++,dispose:async()=>disposed++};
  const page={locator:()=>({waitFor:async()=>{},elementHandle:async()=>handle})};
  const started=Date.now();
  await assert.rejects(performStep(page,{id:'entry',action:'type',selector:'#entry',value:'x',requiredVisuals:['summary']},
    1,started+60),{reason:'action-failed'});
  assert.ok(Date.now()-started<500);
  assert.equal(fills,0);assert.equal(clicks,0);assert.equal(disposed,1);
  await assert.rejects(performStep(page,{id:'entry',action:'type',selector:'#entry',value:'x',requiredVisuals:['summary']},
    1,Date.now()-1));
  assert.equal(fills,0);assert.equal(clicks,0);
});