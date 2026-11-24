import { copyFile, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
await copyFile(fileURLToPath(import.meta.resolve('@rayfin-pulse/sdk/schema')),
  new URL('./dashboard/schema.js', import.meta.url));
await writeFile(new URL('./dashboard/results.json', import.meta.url), '[]\n');
