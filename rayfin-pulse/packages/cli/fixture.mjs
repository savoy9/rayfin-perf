import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

export async function startFixture() {
  const sdk = await readFile(new URL(import.meta.resolve('@rayfin-pulse/sdk')));
  const schema = await readFile(new URL(import.meta.resolve('@rayfin-pulse/sdk/schema')));
  const server = createServer((request, response) => {
    const path = new URL(request.url, 'http://fixture').pathname;
    if (path === '/sdk.js' || path === '/schema.js') {
      response.writeHead(200, { 'Content-Type': 'text/javascript' });
      response.end(path === '/sdk.js' ? sdk : schema); return;
    }
    if (path === '/redirect') { response.writeHead(302, { Location: '/auth' }); response.end(); return; }
    response.writeHead(200, { 'Content-Type': 'text/html' });
    if (path === '/auth') { response.end('<div data-rayfin-auth="app">Synthetic sign-in gate</div>'); return; }
    if (path === '/browser') { response.end('<h1>Uninstrumented fixture</h1>'); return; }
    response.end(`<!doctype html><html><body><h1>Tenant-neutral synthetic report</h1>
      <div id="summary">Loading</div><div id="trend">Loading</div>
      <button id="filter">Synthetic filter</button><input id="entry"><select id="choice"><option>a</option><option>b</option></select>
      <script type="module">
      import { createPulse } from '/sdk.js';
      const path=location.pathname;
      let pulse=window.__rayfinPulse=createPulse({
        reportId:path==='/wrong'?'other-report':'report',
        visualIds:path==='/wrong-cohort'?['summary']:['summary','trend'],spanIds:['boot']
      });
      const first=pulse.scope;
      pulse.startSpan('boot',first);
      pulse.visualLayoutReady(first);
      function render(token,delay=45) {
        pulse.visualLayoutReady(token);
        for(const [i,id] of (path==='/wrong-cohort'?['summary']:['summary','trend']).entries()){
          pulse.visualQueryStart(id,token);
          setTimeout(()=>{
            pulse.visualDataCommitted(id,token);
            document.getElementById(id).textContent='Synthetic value';
            if(path!=='/incomplete'||id!=='trend')pulse.visualReady(id,token,document.getElementById(id));
          },delay+i*25);
        }
      }
      render(first,path==='/delayed'?180:45);
      setTimeout(()=>pulse.endSpan('boot',first),30);
      function interact(){
        if(path==='/reset')pulse=window.__rayfinPulse=createPulse({reportId:'report',visualIds:['summary','trend']});
        const token=path==='/stale'?first:pulse.scope;
        if(path==='/late-auth'){
          const gate=document.createElement('div');gate.dataset.rayfinAuth='app';document.body.append(gate);
        }
        render(token,60);
        setTimeout(()=>{pulse.visualDataCommitted('summary',first);pulse.visualReady('summary',first,document.getElementById('summary'));},100);
      }
      document.getElementById('filter').onclick=interact;
      document.getElementById('entry').oninput=interact;
      document.getElementById('choice').onchange=interact;
      </script></body></html>`);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  return { server, url: `http://127.0.0.1:${server.address().port}` };
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const { url } = await startFixture();
  console.log(`Synthetic fixture: ${url}`);
}
