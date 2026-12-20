import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const rootDir = process.cwd();
const tsxCliPath = path.resolve(rootDir, 'node_modules/tsx/dist/cli.mjs');

if (!fs.existsSync(tsxCliPath)) {
  console.error(`[run-tests] Impossible de trouver tsx CLI à ${tsxCliPath}. Exécutez npm install.`);
  process.exit(1);
}

const rawArgs = process.argv.slice(2);
const tsxArgs = ['--test', ...rawArgs];

const childEnv = {
  ...process.env,
  NODE_ENV: 'test',
};

const child = spawn(process.execPath, [tsxCliPath, ...tsxArgs], {
  cwd: rootDir,
  env: childEnv,
  stdio: 'inherit',
});

child.on('error', (err) => {
  console.error('[run-tests] Erreur de lancement des tests:', err);
  process.exit(1);
});

child.on('exit', (code, signal) => {
  if (signal) {
    process.kill(process.pid, signal);
    return;
  }
  process.exit(code ?? 1);
});
