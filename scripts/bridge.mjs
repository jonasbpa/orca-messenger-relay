#!/usr/bin/env node
// Runs wa-bridge with the variables from .env (building it first if needed).
import { spawn, spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';

if (existsSync('.env')) process.loadEnvFile('.env');

const exe =
  process.platform === 'win32'
    ? 'bin/orca-messenger-relay-bridge.exe'
    : 'bin/orca-messenger-relay-bridge';
if (!existsSync(exe) || process.argv.includes('--build')) {
  const build = spawnSync('go', ['build', '-o', `../${exe}`, '.'], {
    cwd: 'wa-bridge',
    stdio: 'inherit',
  });
  if (build.status !== 0) process.exit(build.status ?? 1);
}

const child = spawn(exe, [], { stdio: 'inherit', env: process.env });
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => child.kill(signal));
child.on('exit', (code) => {
  process.exitCode = code ?? 0;
});
