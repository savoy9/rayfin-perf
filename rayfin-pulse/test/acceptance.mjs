import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { resolve, join } from 'node:path';
import { mkdtemp, writeFile, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
const exec = promisify(execFile);

export async function acceptance(consumer = resolve(import.meta.dirname, '..')) {
  const require = createRequire(join(consumer, 'package.json'));
  const load = spec => import(pathToFileURL(require.resolve(spec)).href);
  const { run } = await load('@rayfin-pulse/cli/runner');
  const { openResults } = await load('@rayfin-pulse/cli/server');
  const { startFixture } = await load('@rayfin-pulse/cli/fixture');
  const { compare, validateResult, summarize } = await load('@rayfin-pulse/sdk/schema');
  const playwright = await load('playwright-core');
  const { chromium } = playwright.default ?? playwright;
  const { createPulse, createRum } = await load('@rayfin-pulse/sdk');
  const cli = fileURLToPath(new URL('./cli.mjs', pathToFileURL(require.resolve('@rayfin-pulse/cli/runner'))));
  const packageDir=fileURLToPath(new URL('.',pathToFileURL(cli)));
  const dir = await mkdtemp(join(tmpdir(), 'pulse-acceptance-'));
  const fixture = await startFixture();
  const browserChannel = process.platform === 'win32' ? 'msedge' : 'chromium';
  const config = {
    url: fixture.url, reportId: 'report', appId: 'fixture', environment: 'test',
    evidence: 'fixture', requiredVisuals: ['summary', 'trend'], runs: 2,
    timeoutMs: 2000, settleMs: 100, browserChannel,
    steps: [{ id: 'filter', action: 'click', selector: '#filter', requiredVisuals: ['summary','trend'] }]
  };
  let checks = 0;
  const check = (condition, message) => { assert.ok(condition, message); checks++; };
  const call = (args, options = {}) => exec(process.execPath, [cli, ...args],
    { cwd: dir, timeout: 45000, maxBuffer: 1024 * 1024, ...options });
  let browser, dashboard;
  try {
    const sdkManifest=JSON.parse(await readFile(require.resolve('@rayfin-pulse/sdk').replace(/index\.js$/,'package.json'),'utf8'));
    check(Object.keys(sdkManifest.dependencies??{}).length===0,'SDK has zero runtime dependencies');
    const staticSchema=join(packageDir,'dashboard','schema.js');
    try {
      check((await readFile(staticSchema,'utf8'))===(await readFile(require.resolve('@rayfin-pulse/sdk/schema'),'utf8')),'Rayfin static schema parity');
    } catch(error) {
      // Workspace-only runs may precede prepack. Packaged consumers must include it.
      if(consumer!==resolve(import.meta.dirname,'..'))throw error;
    }
    const cold = await run(config);
    check(cold.samples.every(s=>s.status==='complete'), 'cold suite completes');
    check(cold.samples.every(s=>s.steps[0].durationMs>0), 'post-load interaction duration');
    check(cold.samples.every(s=>s.spans.some(span=>span.phase==='query-wait'&&span.endMs>span.startMs)), 'real duration spans');
    const primed = await run({ ...config, profile:'primed', label:'primed', runs:1,
      steps: [
        {id:'choice',action:'select',selector:'#choice',value:'b',requiredVisuals:['summary','trend']},
        {id:'entry',action:'type',selector:'#entry',value:'DO-NOT-EXPORT',requiredVisuals:['summary','trend']}
      ] });
    check(primed.samples[0].status==='complete'&&primed.samples[0].steps.length===2,'primed select/type');
    const delayed = await run({...config,url:fixture.url+'/delayed',runs:1});
    check(delayed.samples[0].status==='complete','early layout and delayed callbacks');
    for (const [path,status,reason] of [
      ['/auth','auth-required','auth-gate'], ['/redirect','auth-required','auth-gate'],
      ['/wrong','failed','wrong-report'], ['/incomplete','incomplete','deadline'],
      ['/wrong-cohort','failed','invalid-instrumentation'],
      ['/stale','incomplete','step-deadline'], ['/reset','incomplete','step-deadline'],
      ['/late-auth','auth-required','auth-gate']
    ]) {
      const captured=await run({...config,url:fixture.url+path,runs:1,timeoutMs:800});
      const s=captured.samples[0];
      check(s.status===status&&s.reason===reason,`fail closed ${path}: ${s.status}/${s.reason}`);
      check(s.metrics.reportReadyMs===null,`no readiness ${path}`);
      if(status==='auth-required'||reason==='wrong-report')check(Object.values(s.metrics).every(n=>n===null)&&!s.spans.length,`scrubbed ${path}`);
    }
    const wrongDocument=await run({...config,expectedUrl:fixture.url+'/different',runs:1});
    check(wrongDocument.samples[0].reason==='wrong-document','exact document gate');
    const output=join(dir,'browser.json');
    await call(['bench',fixture.url+'/browser?token=DO-NOT-EXPORT','--runs','1','--channel',browserChannel,'--out',output]);
    const bench=validateResult(JSON.parse(await readFile(output,'utf8')));
    check(bench.samples[0].status==='not-instrumented'&&bench.samples[0].metrics.reportReadyMs===null,'honest browser-only');
    const serialized=JSON.stringify([cold,primed,bench]);
    check(!serialized.includes('DO-NOT-EXPORT')&&!serialized.includes(fixture.url)&&!serialized.includes('selector'),'safe artifact shape');
    await call(['init']);
    check((await readFile(join(dir,'scenario.json'),'utf8')).includes('requiredVisuals'),'init scenario');
    const scenarioFile=join(dir,'run.json');
    await writeFile(scenarioFile,JSON.stringify({...config,runs:1}));
    await call(['run',scenarioFile,'--out',join(dir,'run-output.json')]);
    check(JSON.parse(await readFile(join(dir,'run-output.json'),'utf8')).samples[0].status==='complete','CLI run packaged');
    for(const args of [['--help'],['compare','--help'],['run','--help']]){
      check((await call(args)).stdout.includes('Rayfin Pulse beta'),'command help');
    }
    const started=Date.now();
    await assert.rejects(call(['bench',fixture.url,'--out',output,'--channel','chromium']),error=>
      error.code===1&&error.stderr.includes('EEXIST'));
    check(Date.now()-started<3000,'collision preflight before browser launch');
    const base=join(dir,'base.json'),candidate=join(dir,'candidate.json'),third=join(dir,'third.json');
    const partial=structuredClone(cold);partial.label='partial';partial.samples[1].lcp.state='deadline';
    await writeFile(base,JSON.stringify(cold));await writeFile(candidate,JSON.stringify(partial));await writeFile(third,JSON.stringify(primed));
    const expected=compare([cold,partial,primed]);
    const compared=JSON.parse((await call(['compare',base,candidate,third,'--format','json'])).stdout);
    check(JSON.stringify(compared)===JSON.stringify(expected),'multi-file CLI parity');
    check((await call(['compare',base,candidate,'--format','markdown'])).stdout.includes('incompatible-lcp-coverage'),'markdown coverage guard');
    const window=structuredClone(cold);
    window.conditions.settleMs=200;
    window.samples.forEach(s=>{s.lcp.windowMs=200;s.lcp.observedUntilMs=Math.max(s.lcp.observedUntilMs,s.metrics.reportReadyMs+200);});
    check(compare([cold,window])[0].metrics.lcpMs.reason==='incompatible-conditions','packaged incompatible LCP windows');
    const cohort=structuredClone(cold);cohort.conditions.requiredVisuals=['summary'];
    check(compare([cold,cohort])[0].metrics.reportReadyMs.reason==='incompatible-conditions','packaged incompatible cohort');
    let uploads=0;
    const passive=createPulse({reportId:'report',visualIds:['summary']});
    check(await passive.flush()===undefined,'SDK passive by default');
    const rum=createRum({enabled:true,sampleRate:1,appId:'fixture',environment:'test',routeIds:['home'],
      onFlush:batch=>{uploads++;check(batch.events[0].id==='home','mock RUM transport');}});
    rum.record({kind:'page',id:'home'});await rum.flush();
    check(uploads===1,'explicit mock transport only');
    dashboard=await openResults([cold,partial,primed]);
    browser=await chromium.launch({headless:true,...(browserChannel==='chromium'?{}:{channel:browserChannel})});
    const context=await browser.newContext();
    const page=await context.newPage(), requests=[], errors=[];
    page.on('request',r=>requests.push({url:r.url(),method:r.method()}));
    page.on('pageerror',e=>errors.push(e.message));
    await page.goto(dashboard.url);
    await page.locator('.cards').waitFor();
    await page.locator('select').first().selectOption('1');
    check((await page.locator('#content').innerText()).includes('incompatible-lcp-coverage'),'dashboard comparator parity');
    const reportCard=page.locator('.cards article').filter({has:page.locator('h3',{hasText:'reportReadyMs'})});
    check((await reportCard.locator('strong').innerText())===`${summarize(partial).metrics.reportReadyMs.p50.toFixed(1)} ms`,'dashboard exact p50 parity');
    await context.setOffline(true);
    await page.locator('#trace').click();
    check(await page.locator('.gantt rect.duration').count()>0,'offline duration Gantt');
    check(await page.locator('.gantt rect.ghost').count()>0,'baseline ghost overlay');
    const widths=await page.locator('.gantt rect.duration').evaluateAll(nodes=>nodes.map(n=>Number(n.getAttribute('width'))));
    const ranked=partial.samples.map((s,i)=>[s.metrics.reportReadyMs,i]).sort((a,b)=>a[0]-b[0]);
    const selectedTrace=partial.samples[ranked[Math.ceil(ranked.length/2)-1][1]];
    const max=Math.max(1,...selectedTrace.spans.map(s=>s.endMs));
    check(widths.length===selectedTrace.spans.length&&widths.every((w,i)=>
      Math.abs(w-Math.max(.5,(selectedTrace.spans[i].endMs-selectedTrace.spans[i].startMs)/max*680))<.0001),
    'Gantt widths equal actual durations on shared time scale');
    await page.locator('#files').setInputFiles({name:'invalid.json',mimeType:'application/json',buffer:Buffer.from('{"schema":"alpha"}')});
    await page.waitForFunction(()=>document.querySelector('#error').textContent.includes('Invalid'));
    check((await page.locator('#error').innerText()).includes('Invalid'),'invalid import fails closed');
    check(requests.every(r=>r.method==='GET'&&new URL(r.url).origin===dashboard.url),'local JSON mode has zero upload or external requests');
    check(errors.length===0,'dashboard has no runtime errors');
    await context.close();
    return { status:'passed',checks,browser:browser.version(),channel:browserChannel,
      cases:['cold','primed','click-select-type','delayed','stale','auth','wrong-report','incomplete',
        'browser-only','multi-file-compare','offline-dashboard','no-local-upload','mock-rum'] };
  } finally {
    await browser?.close();
    if(dashboard)await new Promise(resolve=>dashboard.server.close(resolve));
    await new Promise(resolve=>fixture.server.close(resolve));
    await rm(dir,{recursive:true});
  }
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  console.log(JSON.stringify(await acceptance(process.env.PULSE_CONSUMER),null,2));
}
