/**
 * Run a command with DATABASE_URL (and DIRECT_URL if set) from .env.supabase-backup.
 * Does not print secrets.
 *
 * Usage: node scripts/_with-supabase-env.mjs -- <command> [args...]
 */
import { spawnSync } from 'child_process';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, '..');
const envFile = path.join(root, '.env.supabase-backup');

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
  console.error('Usage: node scripts/_with-supabase-env.mjs -- <command> [args...]');
  process.exit(2);
}

const fileEnv = loadEnvFile(envFile);
if (!fileEnv.DATABASE_URL) {
  console.error('No DATABASE_URL in .env.supabase-backup');
  process.exit(1);
}

try {
  const u = new URL(fileEnv.DATABASE_URL);
  console.log(`Using Supabase DB host=${u.hostname} db=${u.pathname}`);
} catch {
  console.error('DATABASE_URL in .env.supabase-backup is not a valid URL');
  process.exit(1);
}

const command = args[sep + 1];
const commandArgs = args.slice(sep + 2);
const env = { ...process.env, ...fileEnv };

const result = spawnSync(command, commandArgs, {
  cwd: root,
  env,
  stdio: 'inherit',
  shell: process.platform === 'win32',
});

process.exit(result.status ?? 1);
