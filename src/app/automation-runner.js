import path from 'node:path';
import { CommandRunner, classifyCommand } from '../engine/command-runner.js';
import { UsageError } from '../utils/errors.js';
import { branchMatches } from './automation.js';

const MATCH_LIMIT = 20;
const FILE_LIMIT = 2000;

const tail = (value, lines = 40) => value.split('\n').slice(-lines).join('\n').trim();

export class AutomationRunner {
  #repo;
  #runner;

  constructor({ repo, env }) {
    this.#repo = repo;
    this.#runner = new CommandRunner({ env });
  }

  describe(command) {
    return { ...classifyCommand(command.shell ? { shell: true } : { argv: command.argv }), display: command.shell ? command.script : command.argv.map((arg) => (/[\s"']/.test(arg) ? JSON.stringify(arg) : arg)).join(' ') };
  }

  async runCommand(command) {
    const cwd = command.directory ? path.join(this.#repo.root, ...command.directory.split('/')) : this.#repo.root;
    const result = await this.#runner.run(command.shell ? { shell: true, script: command.script, cwd, timeout: command.timeoutSeconds * 1000 } : { argv: command.argv, cwd, timeout: command.timeoutSeconds * 1000 });
    return { ok: result.code === 0, code: result.code, stdout: result.stdout, stderr: result.stderr, truncated: result.truncated, durationMs: result.durationMs, shell: result.shell };
  }

  async #range() {
    const upstream = await this.#repo.remotes.upstream();
    if (upstream) return { args: ['@{upstream}..HEAD'], label: `commits not on ${upstream}` };
    return { args: ['HEAD', '--not', '--remotes'], label: 'commits not on any remote' };
  }

  async #changedFiles(stage) {
    if (stage === 'pre-commit') {
      const out = await this.#repo.git.output(['-c', 'core.quotePath=false', 'diff', '--cached', '--name-only', '-z', '--diff-filter=AMCR', '--no-renames'], { trim: false });
      return { files: out.split('\0').filter(Boolean), spec: (file) => `:${file}` };
    }
    const range = await this.#range();
    const out = await this.#repo.git.output(['log', '--format=', '--name-only', '-z', '--diff-filter=AMCR', '--no-renames', ...range.args], { trim: false });
    return { files: [...new Set(out.split('\0').map((file) => file.trim()).filter(Boolean))], spec: (file) => `HEAD:${file}` };
  }

  async #addedLines(stage) {
    const args = stage === 'pre-commit' ? ['-c', 'core.quotePath=false', 'diff', '--cached', '-U0', '--no-color', '--no-ext-diff', '--no-renames'] : ['-c', 'core.quotePath=false', 'log', '-p', '-U0', '--format=', '--no-color', '--no-ext-diff', '--no-renames', ...(await this.#range()).args];
    const out = await this.#repo.git.output(args, { trim: false });
    const lines = [];
    let file = null;
    let number = 0;
    for (const line of out.split('\n')) {
      if (line.startsWith('+++ ')) {
        file = line === '+++ /dev/null' ? null : line.slice(4).replace(/\t$/, '').replace(/^b\//, '');
        continue;
      }
      const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line);
      if (hunk) {
        number = Number(hunk[1]);
        continue;
      }
      if (line.startsWith('+') && file) {
        lines.push({ file, line: number, text: line.slice(1) });
        number += 1;
      }
    }
    return lines;
  }

  async #evaluate(check, stage, commands) {
    if (check.kind === 'protected-branch') {
      const branch = await this.#repo.currentBranch();
      const match = branch ? check.branches.find((pattern) => branchMatches(pattern, branch)) : null;
      return match ? { passed: false, message: `${stage === 'pre-commit' ? 'Committing' : 'Pushing'} directly to ${branch} is not allowed by this check (${match}).` } : { passed: true, message: branch ? `${branch} is not protected.` : 'Not on a branch.' };
    }
    if (check.kind === 'max-file-size') {
      const { files, spec } = await this.#changedFiles(stage);
      const big = [];
      for (const file of files.slice(0, FILE_LIMIT)) {
        const result = await this.#repo.git.run(['cat-file', '-s', spec(file)]);
        const size = result.code === 0 ? Number(result.stdout.trim()) : 0;
        if (size > check.limitKb * 1024) big.push(`${file} (${Math.ceil(size / 1024)} KB)`);
      }
      return big.length ? { passed: false, message: `${big.length} file${big.length === 1 ? ' is' : 's are'} over ${check.limitKb} KB: ${big.slice(0, MATCH_LIMIT).join(', ')}` } : { passed: true, message: `No file over ${check.limitKb} KB.` };
    }
    if (check.kind === 'forbidden-text') {
      const found = (await this.#addedLines(stage)).filter((entry) => entry.text.includes(check.text));
      return found.length ? { passed: false, message: `“${check.text}” is in ${found.length} added line${found.length === 1 ? '' : 's'}: ${found.slice(0, MATCH_LIMIT).map((entry) => `${entry.file}:${entry.line}`).join(', ')}` } : { passed: true, message: `No added line contains “${check.text}”.` };
    }
    const command = commands.find((entry) => entry.id === check.commandId);
    if (!command) return { passed: false, message: 'Its command no longer exists.' };
    const result = await this.runCommand(command);
    return { passed: result.ok, message: result.ok ? `${command.name} passed.` : `${command.name} exited with code ${result.code}.`, output: tail(`${result.stdout}\n${result.stderr}`) };
  }

  async runChecks(stage, { checks, commands }) {
    if (!['pre-commit', 'pre-push'].includes(stage)) throw new UsageError('Choose pre-commit or pre-push checks.');
    const results = [];
    for (const check of checks.filter((entry) => entry.stage === stage && entry.enabled)) {
      let outcome;
      try {
        outcome = await this.#evaluate(check, stage, commands);
      } catch (error) {
        outcome = { passed: false, message: `The check could not run: ${error.message}` };
      }
      results.push({ id: check.id, name: check.name, kind: check.kind, blocking: check.blocking, status: outcome.passed ? 'passed' : check.blocking ? 'failed' : 'warning', message: outcome.message, output: outcome.output ?? null });
    }
    return { stage, results, blocked: results.some((entry) => entry.status === 'failed'), warnings: results.filter((entry) => entry.status === 'warning').length };
  }
}
