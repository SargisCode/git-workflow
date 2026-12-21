import { spawn } from 'node:child_process';
import { mkdirSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { Redactor } from '../core/redact.js';
import { LogFileWriter } from './log-file.js';
import { LineAssembler } from './log-lines.js';

async function readSpec() {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

const spec = await readSpec();
let status = { supervisorPid: process.pid, pid: null, error: null, exitCode: null, signal: null, endedAt: null };

const report = (changes) => {
  status = { ...status, ...changes };
  mkdirSync(path.dirname(spec.statusFile), { recursive: true, mode: 0o700 });
  writeFileSync(`${spec.statusFile}.tmp`, JSON.stringify(status), { mode: 0o600 });
  renameSync(`${spec.statusFile}.tmp`, spec.statusFile);
};

for (const signal of ['SIGHUP', 'SIGINT', 'SIGTERM']) process.on(signal, () => {});

const writer = new LogFileWriter({ file: spec.logFile, maxBytes: spec.maxBytes });
const assembler = new LineAssembler({ redactor: new Redactor(spec.sensitive), emit: (lines) => writer.write(lines) });
const child = spawn(spec.executable, spec.arguments, { cwd: spec.cwd, env: spec.env, detached: process.platform !== 'win32', windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
child.stdout?.on('data', (chunk) => assembler.write('stdout', chunk));
child.stderr?.on('data', (chunk) => assembler.write('stderr', chunk));
child.once('spawn', () => report({ pid: child.pid }));
child.once('error', async (error) => {
  report({ error: error.code ?? error.message, endedAt: Date.now() });
  process.exitCode = 1;
});
child.once('exit', async (exitCode, signal) => {
  const closed = new Promise((resolve) => child.once('close', resolve));
  await Promise.race([closed, new Promise((resolve) => setTimeout(resolve, 500))]);
  assembler.end();
  await writer.flush();
  report({ exitCode, signal, endedAt: Date.now() });
  await closed;
  assembler.end();
  await writer.flush();
});
