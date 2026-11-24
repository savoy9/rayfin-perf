import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

// Tenant-neutral synthetic report served on loopback only. Routes model the
// fail-closed paths the runner must classify; no data or sign-in is real.
const frames = {
  '/hidden-frame': '<iframe src="/auth" style="display:none"></iframe><iframe src="/auth" width="0" height="0" style="border:0"></iframe>',
  '/frame-denied': '<iframe src="/denied" width="300" height="80"></iframe>',
  '/frame-denied-hidden': '<iframe src="/denied" style="display:none"></iframe>',
  '/frame-recover': '<iframe id="child" src="/denied" width="300" height="80" style="display:none"></iframe>',
  '/frame-late-denied': '<iframe id="child" src="/ok-frame" width="300" height="80"></iframe>',
  '/frame-held': '<iframe id="child" width="300" height="80" style="display:none"></iframe>',
  '/frame-same-recover': '<iframe id="child" width="300" height="80" style="display:none"></iframe>',
  '/frame-denied-written': '<iframe id="child" src="/denied" width="300" height="80"></iframe>'
};
const locked = path => path === '/locked' || path === '/unrelated-input' ? ' disabled' : '';
const page = path => `<!doctype html><html><head><style>
  .signed-out [data-rayfin-auth]{display:block!important}
  ${path === '/late-fcp' ? 'body{opacity:0}body.shown{opacity:1}' : ''}
</style></head><body><h1>Tenant-neutral synthetic report</h1>
  <div id="summary">Loading</div><div id="trend">Loading</div><div id="detail" hidden>Detail</div>
  <div data-rayfin-auth="app" style="display:none">Synthetic sign-in gate</div>
  <button id="filter"${path === '/unrelated' || path === '/locked' ? ' disabled' : ''}>Synthetic filter</button>
  <button id="tab">Detail tab</button><button id="swallow">Swallowed</button>
  <input id="entry"${locked(path)}><select id="choice"${locked(path)}><option>a</option>${
    path === '/late-options' ? '' : path === '/disabled-group' ?
      '<optgroup disabled><option>b</option></optgroup>' : '<option>b</option>'}</select>
  <input id="native" type="date" value="2026-01-01">
  ${frames[path] ?? ''}
  <script type="module">
  import { createPulse } from '/sdk.js';
  const path=location.pathname;
  // Records every input/change so tests can verify which dispatch a step was attributed to.
  const log=window.__fixtureLog=[];
  for(const type of ['input','change'])addEventListener(type,e=>log.push({type,id:e.target.id,trusted:e.isTrusted,
    value:'value'in e.target?e.target.value:e.target.textContent,at:performance.now()}),true);
  if(path==='/replace'&&!sessionStorage.getItem('replaced')){
    sessionStorage.setItem('replaced','1');setTimeout(()=>location.reload(),60);
  }
  const pool=path==='/wrong-cohort'?['summary']:path==='/tabs'?['summary','trend','detail']:['summary','trend'];
  let pulse=window.__rayfinPulse=createPulse({
    reportId:path==='/wrong'?'other-report':'report',visualIds:pool,
    initialVisuals:path==='/tabs'?['summary','trend']:pool,spanIds:['boot']
  });
  const first=pulse.scope;
  pulse.startSpan('boot',first);
  pulse.visualLayoutReady(first);
  function render(token,delay=45,ids=path==='/wrong-cohort'?['summary']:['summary','trend']) {
    pulse.visualLayoutReady(token);
    for(const [i,id] of ids.entries()){
      pulse.visualQueryStart(id,token);
      setTimeout(()=>{
        pulse.visualDataCommitted(id,token);
        const e=document.getElementById(id);e.hidden=false;e.textContent='Synthetic value';
        if(path!=='/incomplete'||id!=='trend')pulse.visualReady(id,token,e);
      },delay+i*25);
    }
  }
  render(first,path==='/delayed'?180:path==='/replace'?150:45);
  setTimeout(()=>pulse.endSpan('boot',first),30);
  if(path==='/unrelated'){
    // Unrelated refresh completes while the control is not yet actionable.
    setTimeout(()=>render(pulse.scope,10),250);
    setTimeout(()=>{document.getElementById('filter').disabled=false;},450);
  }
  if(path==='/unrelated-input'){
    // Pre-dispatch app work on the same controls, including the requested values, then reverts.
    setTimeout(()=>{
      const entry=document.getElementById('entry'),choice=document.getElementById('choice');
      entry.value='synthetic';entry.dispatchEvent(new Event('input',{bubbles:true}));
      choice.value='b';choice.dispatchEvent(new Event('input',{bubbles:true}));choice.dispatchEvent(new Event('change',{bubbles:true}));
      render(pulse.scope,10);entry.value='';choice.value='a';
    },700);
    setTimeout(()=>{document.getElementById('entry').disabled=false;document.getElementById('choice').disabled=false;},1000);
  }
  if(path==='/frame-recover'){
    const child=document.getElementById('child');
    child.onload=()=>{if(child.src.endsWith('/ok-frame'))child.style.display='';};
    setTimeout(()=>{child.src='/ok-frame';},30);
  }
  if(path==='/frame-late-denied')setTimeout(()=>{document.getElementById('child').src='/denied';},150);
  if(path==='/frame-written'){
    const child=document.createElement('iframe');child.id='child';document.body.append(child);
    child.contentDocument.open();child.contentDocument.write('<p>Owned script-created initial document</p>');child.contentDocument.close();
  }
  if(path==='/frame-denied-written'){
    const child=document.getElementById('child');
    child.onload=()=>{
      child.onload=null;
      child.contentDocument.open();child.contentDocument.write('<p>Owned rewritten denial</p>');child.contentDocument.close();
    };
  }
  if(path==='/opacity-select')document.getElementById('choice').style.opacity='0';
  if(path==='/search-sanitized')document.getElementById('entry').maxLength=3;
  if(path==='/changing-type'){
    const entry=document.getElementById('entry');entry.disabled=true;
    setTimeout(()=>{
      entry.type='date';entry.value='2026-01-01';entry.disabled=false;window.__typeChanged=true;
    },650);
  }
  if(path==='/frame-held'){
    const child=document.getElementById('child');
    child.onload=()=>{
      if(child.contentWindow.location.pathname!=='/denied')return;
      // Keep the denial hidden until a replacement request/response is already pending.
      child.src='/held-frame';
      setTimeout(()=>{child.style.display='';},150);
    };
    child.src='/denied';
  }
  if(path==='/frame-same-recover'){
    const child=document.getElementById('child');let loads=0;
    child.onload=()=>{
      if(++loads===1)child.contentWindow.location.reload();
      else child.style.display='';
    };
    child.src='/same-frame';
  }
  if(path==='/late-options')setTimeout(()=>{
    const option=new Option('b','b');option.disabled=true;document.getElementById('choice').append(option);
    setTimeout(()=>{option.disabled=false;window.__optionEnabledAt=performance.now();},150);
  },650);
  if(path==='/reset-load')setTimeout(()=>{pulse=window.__rayfinPulse=createPulse({reportId:'report',visualIds:pool,spanIds:['boot']});},400);
  if(path==='/fail-late')setTimeout(()=>pulse.visualFailed('summary',first),400);
  if(path==='/late-lcp')setTimeout(()=>{const d=document.createElement('p');d.style.fontSize='40px';d.textContent='Late large synthetic content '.repeat(60);document.body.append(d);},900);
  window.addEventListener('pointerdown',e=>{if(e.target.id==='swallow')e.stopImmediatePropagation();},true);
  function interact(){
    if(path==='/unrelated'||path==='/unrelated-input')return;
    if(path==='/late-fcp')document.body.classList.add('shown');
    if(path==='/reset')pulse=window.__rayfinPulse=createPulse({reportId:'report',visualIds:['summary','trend']});
    const token=path==='/stale'?first:pulse.scope;
    if(path==='/late-auth'){
      const gate=document.createElement('div');gate.dataset.rayfinAuth='app';document.body.append(gate);
    }
    if(path==='/late-visible')document.body.classList.add('signed-out');
    render(token,60);
    setTimeout(()=>{pulse.visualDataCommitted('summary',first);pulse.visualReady('summary',first,document.getElementById('summary'));},100);
  }
  document.getElementById('filter').onclick=interact;
  document.getElementById('swallow').onclick=interact;
  document.getElementById('tab').onclick=()=>render(pulse.scope,40,['detail']);
  document.getElementById('entry').oninput=interact;
  document.getElementById('choice').onchange=interact;
  if(path==='/search-held'||path==='/search-final'){
    const requests=window.__searchRequests=[];
    document.getElementById('entry').oninput=event=>{
      if(!event.isTrusted)return;
      const full=event.target.value==='complete-search',token=pulse.scope;
      const request={full,startMs:performance.now(),committedMs:null};requests.push(request);
      pulse.visualLayoutReady(token);
      for(const id of ['summary','trend'])pulse.visualQueryStart(id,token);
      if(full&&path==='/search-held')return;
      setTimeout(()=>{
        request.committedMs=performance.now();
        for(const id of ['summary','trend']){
          pulse.visualDataCommitted(id,token);
          pulse.visualReady(id,token,document.getElementById(id));
        }
      },full?250:0);
    };
  }
  </script></body></html>`;

export async function startFixture() {
  const sdk = await readFile(new URL(import.meta.resolve('@rayfin-pulse/sdk')));
  const schema = await readFile(new URL(import.meta.resolve('@rayfin-pulse/sdk/schema')));
  const stats = { revalidated: 0, heldRequests: 0, sameFrameRequests: 0 };
  const held = new Set();
  const server = createServer((request, response) => {
    const path = new URL(request.url, 'http://fixture').pathname;
    if (path === '/sdk.js' || path === '/schema.js') {
      response.writeHead(200, { 'Content-Type': 'text/javascript' });
      response.end(path === '/sdk.js' ? sdk : schema); return;
    }
    if (path === '/redirect') { response.writeHead(302, { Location: '/auth' }); response.end(); return; }
    if (path === '/etag') {
      // Revalidation must be treated as a final document, distinct from redirects.
      const headers = { ETag: '"synthetic-v1"', 'Cache-Control': 'no-cache', 'Content-Type': 'text/html' };
      if (request.headers['if-none-match'] === '"synthetic-v1"') {
        stats.revalidated++; response.writeHead(304, headers); response.end(); return;
      }
      response.writeHead(200, headers); response.end(page(path)); return;
    }
    if (path === '/denied') { response.writeHead(403, { 'Content-Type': 'text/plain' }); response.end('Denied'); return; }
    if (path === '/ok-frame') { response.writeHead(200, { 'Content-Type': 'text/html' }); response.end('<p>Synthetic child</p>'); return; }
    if (path === '/held-frame') {
      stats.heldRequests++; held.add(response); return;
    }
    if (path === '/same-frame') {
      const status = ++stats.sameFrameRequests % 2 ? 403 : 200;
      response.writeHead(status, { 'Content-Type': 'text/html', 'Cache-Control': 'no-store' });
      response.end('<p>Synthetic child</p>'); return;
    }
    response.writeHead(200, { 'Content-Type': 'text/html', 'Cache-Control': 'no-store' });
    if (path === '/auth') { response.end('<div data-rayfin-auth="app">Synthetic sign-in gate</div>'); return; }
    if (path === '/browser') { response.end('<h1>Uninstrumented fixture</h1>'); return; }
    if (path === '/late-paint') {
      // Content paints after a long blocking script; the LCP window is anchored at FCP.
      response.end('<script>const t=performance.now();while(performance.now()-t<300){}</script><h1>Late paint</h1>'); return;
    }
    if (path === '/no-paint') { response.end('<!doctype html><title>blank</title>'); return; }
    response.end(page(path));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  return { server, stats, releaseHeld: (headersOnly = false) => {
    for (const response of held) {
      if (!response.headersSent) {
        response.writeHead(200, { 'Content-Type': 'text/html', 'Cache-Control': 'no-store' });
        response.flushHeaders();
      }
      if (!headersOnly) response.end('<p>Recovered synthetic child</p>');
    }
    if (!headersOnly) held.clear();
  }, url: `http://127.0.0.1:${server.address().port}` };
}
const invoked = () => {
  try { return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url)); }
  catch { return false; }
};
if (process.argv[1] && invoked()) {
  const { url } = await startFixture();
  console.log(`Synthetic fixture: ${url}`);
}
