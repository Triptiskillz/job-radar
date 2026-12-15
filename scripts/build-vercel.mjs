// Builds the Vercel deployment with the Build Output API (https://vercel.com/docs/build-output-api):
//   static/index.html          the dashboard
//   functions/api.func/        every /api/* route (src/server.ts handler), bundled with esbuild
// Vercel runs this as the build command (see vercel.json).
import { build } from 'esbuild';
import { cpSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const OUT = resolve(ROOT, '.vercel/output');
const FN = resolve(OUT, 'functions/api.func');

rmSync(OUT, { recursive: true, force: true });
mkdirSync(resolve(OUT, 'static'), { recursive: true });
mkdirSync(resolve(FN, 'config'), { recursive: true });

cpSync(resolve(ROOT, 'public/index.html'), resolve(OUT, 'static/index.html'));
cpSync(resolve(ROOT, 'config/criteria.json'), resolve(FN, 'config/criteria.json'));

await build({
  entryPoints: [resolve(ROOT, 'src/server.ts')],
  outfile: resolve(FN, 'index.mjs'),
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node22',
  // bundled CommonJS deps (nodemailer) call require() for Node built-ins
  banner: { js: "import { createRequire as __cr } from 'node:module'; const require = __cr(import.meta.url);" },
  logLevel: 'warning',
});

writeFileSync(resolve(FN, '.vc-config.json'), JSON.stringify({
  runtime: 'nodejs24.x',
  handler: 'index.mjs',
  launcherType: 'Nodejs',
  shouldAddHelpers: false,
  maxDuration: 60,
  regions: ['sin1'],
}, null, 2));

writeFileSync(resolve(OUT, 'config.json'), JSON.stringify({
  version: 3,
  routes: [
    { src: '^/api/(.*)$', dest: '/api' },
  ],
  // daily safety net for the 30-minute scan loop (Hobby plan allows one cron a day)
  crons: [{ path: '/api/cron/watchdog', schedule: '30 2 * * *' }],
}, null, 2));

console.log('built .vercel/output');
