import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';

const hook = await readFile(new URL('render-ready.js', import.meta.url));

export async function startFixture(port = 0) {
  let mixedOpens = 0;
  let variableOpens = 0;
  let lcpCoverageOpens = 0;
  const server = createServer((req, res) => {
    const { pathname, searchParams } = new URL(req.url, 'http://localhost');
    const send = (body, type = 'text/html', status = 200, cache = 'no-store') => {
      res.writeHead(status, { 'Content-Type': type, 'Cache-Control': cache });
      res.end(body);
    };
    if (pathname === '/viewer/' || /^\/viewer\/assets\/[\w-]+\.(js|css)$/.test(pathname)) {
      const file = pathname === '/viewer/' ? 'index.html' : pathname.slice('/viewer/'.length);
      const type = file.endsWith('.js') ? 'text/javascript' : file.endsWith('.css') ? 'text/css' : 'text/html';
      void readFile(new URL(`viewer/dist/${file}`, import.meta.url)).then(body => send(body, type), () =>
        send('Build the Rayfin viewer with npm run build:fabric.', 'text/plain', 404));
      return;
    }
    if (pathname === '/render-ready.js') return send(hook, 'text/javascript', 200, 'public, max-age=3600');
    if (pathname === '/host') return send('<title>Sign in required</title><h1>Host sign-in</h1>');
    if (pathname === '/identity') return send('<h1>Identity sign-in</h1>');
    if (pathname === '/entra-redirect' || pathname === '/entra-lookalike') {
      const origin = pathname === '/entra-redirect'
        ? 'https://login.microsoftonline.com' : 'https://login.microsoftonline.com.invalid';
      return send(`<script>location.replace(${JSON.stringify(`${origin}/fixture-sign-in`)})</script>`);
    }
    if (pathname === '/frame-normal') return send('<p>Embedded content</p>');
    if (pathname === '/identity/transient') {
      res.writeHead(302, { Location: '/frame-normal' });
      return res.end();
    }
    if (pathname === '/redirect') {
      res.writeHead(302, { Location: '/identity' });
      return res.end();
    }
    if (pathname === '/app') return send('<h1 data-rayfin-auth="app">App sign-in</h1>');
    if (pathname === '/forbidden') return send('<h1>Forbidden</h1>', 'text/html', 403);
    if (pathname !== '/') return send('not found', 'text/plain', 404);
    let state = searchParams.get('state');
    if (state === 'mixed') state = ++mixedOpens % 3 === 2 ? 'missing' : null;
    if (state === 'variable-cohort') state = ++variableOpens % 2 === 0 ? 'offscreen' : null;
    if (state === 'mixed-lcp-coverage') state = ++lcpCoverageOpens % 2 === 0 ? 'late-render' : null;
    if (state === 'select-report') {
      res.writeHead(302, { Location: '/?state=other-report&selector=fixture-private-destination' });
      return res.end();
    }
    return send(`<!doctype html><meta charset="utf-8"><title>Fixture report</title>
      <style>body{font: 1.5rem system-ui} section{padding:1rem;background:#eaf1ff;margin:.5rem}</style>
      ${['offscreen', 'late-move'].includes(state) ? '<style>#trend{margin-top:200vh}</style>' : ''}
      <h1>Fixture report</h1><section id="summary" data-rayfin-visual="summary">Loading summary</section>
      <section id="trend" data-rayfin-visual="trend">Loading trend</section>
      ${state === 'selector-gate' ? '<p class="gate" hidden>Template</p><p class="gate">Sign in to continue</p>' : ''}
      ${state === 'frame-gate' ? '<iframe src="/app" title="Sign-in form"></iframe>' : ''}
      ${state === 'hidden-frame' ? '<iframe src="/app" title="Hidden broker" hidden></iframe>' : ''}
      ${['frame-redirect', 'hidden-frame-redirect'].includes(state)
        ? `<iframe id="embedded" src="/frame-normal" title="Embedded content" ${state.startsWith('hidden') ? 'hidden' : ''}></iframe>`
        : ''}
      <script type="module">
        import {visualReady, visualFailed, visualDataCommitted, visualLayoutReady} from '/render-ready.js';
        ${state === 'change-report' ? "history.replaceState(null, '', '/?state=other-report');" : ''}
        ${state === 'no-layout' ? '' : 'visualLayoutReady();'}
        ${state === 'late-move' ? "setTimeout(() => document.querySelector('#trend').style.marginTop = '0', 140);" : ''}
        ${['frame-redirect', 'hidden-frame-redirect'].includes(state)
          ? "setTimeout(() => document.querySelector('#embedded').src = '/identity/transient', 140);" : ''}
        function show(id, text) {
          const element = document.getElementById(id);
          element.textContent = text;
          visualReady(id, element);
        }
        setTimeout(() => visualDataCommitted('summary'), 50);
        setTimeout(() => show('summary', '142 fixture units'), 100);
        setTimeout(() => visualDataCommitted('trend'), 150);
        ${state === 'missing' ? '' : state === 'failure' ? "setTimeout(() => visualFailed('trend'), 200);" :
          `setTimeout(() => show('trend', '100 to 142 fixture units'), ${state === 'late-render' ? 1700 : 200});`}
      </script>`);
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', resolve);
  });
  return { server, url: `http://127.0.0.1:${server.address().port}` };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const fixture = await startFixture(4177);
  console.log(`Local fixture and viewer: ${fixture.url}`);
}
