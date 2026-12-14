// Upload config/profile.json and your resume to the database, so the hosted (Vercel) dashboard and the autofill
// extension can use them. Neither file is committed to git. Run again whenever you change them:
//   npm run push-profile          (needs DATABASE_URL in .env)
import { existsSync, readFileSync } from 'node:fs';
import { basename, resolve } from 'node:path';
import { ROOT, kvSet, loadEnv } from './db.ts';

loadEnv();
if (!process.env.DATABASE_URL) {
  console.error('DATABASE_URL is not set: add your Neon connection string to .env first.');
  process.exit(1);
}
const file = resolve(ROOT, 'config/profile.json');
if (!existsSync(file)) { console.error('config/profile.json not found'); process.exit(1); }
const profile = JSON.parse(readFileSync(file, 'utf8'));
await kvSet('profile', profile);
console.log(`profile uploaded (${profile.firstName} ${profile.lastName})`);
if (profile.resumePath && existsSync(profile.resumePath)) {
  const data = readFileSync(profile.resumePath);
  await kvSet('resume', { name: basename(profile.resumePath), base64: data.toString('base64') });
  console.log(`resume uploaded (${basename(profile.resumePath)}, ${Math.round(data.length / 1024)} KB)`);
} else {
  console.log('resumePath not found — resume not uploaded');
}
process.exit(0);
