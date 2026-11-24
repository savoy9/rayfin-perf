import { createServer } from 'node:http';
import { readFile, open } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { validateResult, invariant, MAX_RESULT_BYTES, serializeResult } from '@rayfin-pulse/sdk/schema';

export async function readResults(files) {
  invariant(files.length <= 30, 'too-many-files');
  return Promise.all(files.map(async file => {
    const handle = await open(file, 'r');
    try {
      const info = await handle.stat();
      invariant(info.isFile() && info.size <= MAX_RESULT_BYTES, 'file-too-large');
      const bytes = Buffer.alloc(info.size + 1);
      const { bytesRead } = await handle.read(bytes, 0, bytes.length, 0);
      invariant(bytesRead <= info.size, 'file-changed');
      return validateResult(JSON.parse(bytes.subarray(0, bytesRead).toString('utf8')));
    } finally { await handle.close(); }
  }));
}
export async function openResults(results = [], port = 0) {
  invariant(Array.isArray(results) && results.length <= 30, 'too-many-files');
  // Same per-result byte budget as file readers and the browser import.
  results.forEach(r => invariant(Buffer.byteLength(serializeResult(validateResult(r))) <= MAX_RESULT_BYTES, 'file-too-large'));
  const assets = new Map([
    ['/', ['text/html', new URL('./dashboard/index.html', import.meta.url)]],
    ['/app.js', ['text/javascript', new URL('./dashboard/app.js', import.meta.url)]],
    ['/style.css', ['text/css', new URL('./dashboard/style.css', import.meta.url)]],
    ['/schema.js', ['text/javascript', new URL(import.meta.resolve('@rayfin-pulse/sdk/schema'))]]
  ]);
  // Only immutable allow-listed assets and validated in-memory results are exposed.
  const loaded = new Map(await Promise.all([...assets].map(async ([route, [type, url]]) =>
    [route, { type, body: await readFile(fileURLToPath(url)) }])));
  loaded.set('/results.json', { type: 'application/json', body: JSON.stringify(results) });
  const server = createServer((request, response) => {
    const expectedHost = `127.0.0.1:${server.address().port}`;
    const expectedOrigin = `http://${expectedHost}`;
    const headers = {
      'Content-Security-Policy': "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'",
      'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer',
      'Cache-Control': 'no-store', 'Cross-Origin-Resource-Policy': 'same-origin'
    };
    if (request.headers.host !== expectedHost ||
      (request.headers.origin && request.headers.origin !== expectedOrigin) ||
      (request.headers['sec-fetch-site'] && !['same-origin', 'none'].includes(request.headers['sec-fetch-site'])) ||
      request.method !== 'GET') {
      response.writeHead(403, headers); response.end(); return;
    }
    const asset = loaded.get(request.url);
    if (!asset) { response.writeHead(404, headers); response.end(); return; }
    response.writeHead(200, { ...headers, 'Content-Type': `${asset.type}; charset=utf-8` });
    response.end(asset.body);
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', resolve);
  });
  return { server, url: `http://127.0.0.1:${server.address().port}` };
}
