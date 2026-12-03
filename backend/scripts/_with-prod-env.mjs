/**
 * Run a command with DATABASE_URL / DIRECT_URL from production credentials in .env.
 * Prefers PROD_DIRECT_URL (session pooler :5432) for migrations; falls back to PROD_DATABASE_URL.
 * Does not print secrets.
 *
 * Usage: node scripts/_with-prod-env.mjs -- <command> [args...]
 */
import { spawnSync } from 'child_process';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, '..');
const envFile = path.join(root, '.env');

function loadEnvFile(filePath) {
  const out = {};
  for (const raw of fs.readFileSync(filePath, 'utf8').split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    let value = line.slice(eq + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    out[key] = value;
  }
  return out;
}

const args = process.argv.slice(2);
const sep = args.indexOf('--');
if (sep < 0 || args.length <= sep + 1) {
  console.error('Usage: node scripts/_with-prod-env.mjs -- <command> [args...]');
  process.exit(2);
}

const fileEnv = loadEnvFile(envFile);
const direct = fileEnv.PROD_DIRECT_URL || process.env.PROD_DIRECT_URL;
const pooled = fileEnv.PROD_DATABASE_URL || process.env.PROD_DATABASE_URL;
const databaseUrl = direct || pooled;

if (!databaseUrl) {
  console.error('No PROD_DIRECT_URL or PROD_DATABASE_URL in .env');
  process.exit(1);
}

try {
  const u = new URL(databaseUrl);
  console.log(`Using PROD DB host=${u.hostname} port=${u.port || '5432'} db=${u.pathname}`);
} catch {
  console.error('PROD database URL is not a valid URL');
  process.exit(1);
}

const command = args[sep + 1];
const commandArgs = args.slice(sep + 2);
const env = {
  ...process.env,
  ...fileEnv,
  DATABASE_URL: databaseUrl,
  DIRECT_URL: direct || databaseUrl,
};

const result = spawnSync(command, commandArgs, {
  cwd: root,
  env,
  stdio: 'inherit',
  shell: process.platform === 'win32',
});

process.exit(result.status ?? 1);
