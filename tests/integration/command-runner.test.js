import { chmodSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { classifyCommand, CommandRunner, parseCommandLine } from '../../src/engine/command-runner.js';
import { OperationManager } from '../../src/engine/operations.js';
import { MissingDependencyError, OperationCancelledError, OperationTimeoutError, UsageError } from '../../src/utils/errors.js';
import { cleanupTemp, tempDir } from '../helpers/repo.js';

afterEach(cleanupTemp);

const NODE = process.execPath;
const ECHO_ARGS = 'process.stdout.write(JSON.stringify(process.argv.slice(1)))';
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const windows = process.platform === 'win32';

function slowTree(marker, ms) {
  const child = `setTimeout(() => require('fs').writeFileSync(${JSON.stringify(marker)}, 'done'), ${ms})`;
  return `require('child_process').spawn(process.execPath, ['-e', ${JSON.stringify(child)}], { stdio: 'ignore' }); setTimeout(() => {}, ${ms + 1000})`;
}

describe('parseCommandLine', () => {
  it('splits on whitespace and keeps quoted text together, without expanding anything', () => {
    expect(parseCommandLine('npm  run "lint all" \'$HOME\' a"b c"d')).toEqual(['npm', 'run', 'lint all', '$HOME', 'ab cd']);
    expect(parseCommandLine('echo "say \\"hi\\"" C:\\tools\\x.exe')).toEqual(['echo', 'say "hi"', 'C:\\tools\\x.exe']);
    expect(parseCommandLine('test "" end')).toEqual(['test', '', 'end']);
    expect(parseCommandLine('a;b $(rm -rf x) `id` | c')).toEqual(['a;b', '$(rm', '-rf', 'x)', '`id`', '|', 'c']);
  });

  it('refuses empty input, unclosed quotes and control characters', () => {
    expect(() => parseCommandLine('   ')).toThrow(UsageError);
    expect(() => parseCommandLine('echo "open')).toThrow(/unclosed double quote/);
    expect(() => parseCommandLine("echo 'open")).toThrow(/unclosed single quote/);
    expect(() => parseCommandLine('echo a\nrm b')).toThrow(/single line/);
  });
});

describe('classifyCommand', () => {
  it('marks read-only Git commands and treats everything else as possibly changing the repository', () => {
    expect(classifyCommand({ argv: ['git', 'status'] }).mayModify).toBe(false);
    expect(classifyCommand({ argv: ['/usr/bin/git', '-C', 'sub', 'log', '-5'] }).mayModify).toBe(false);
    expect(classifyCommand({ argv: ['C:\\Git\\cmd\\git.exe', 'diff'] }).mayModify).toBe(false);
    expect(classifyCommand({ argv: ['git', 'reset', '--hard'] }).mayModify).toBe(true);
    expect(classifyCommand({ argv: ['git', '-c', 'alias.x=!rm -rf .', 'status'] }).mayModify).toBe(true);
    expect(classifyCommand({ argv: ['npm', 'test'] }).mayModify).toBe(true);
    expect(classifyCommand({ shell: true }).mayModify).toBe(true);
  });
});

describe('CommandRunner', () => {
  it('passes every argument literally, with no shell involved', async () => {
    const cwd = tempDir('gw-cmd ñ-');
    const tricky = ['two words', '$HOME', '$(touch pwned)', 'a;b', '`id`', '"quoted"', "it's", '*', '|', '&&', ''];
    const result = await new CommandRunner().run({ argv: [NODE, '-e', ECHO_ARGS, ...tricky], cwd });
    expect(result.code).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual(tricky);
    expect(result.shell).toBe(false);
    expect(existsSync(path.join(cwd, 'pwned'))).toBe(false);
  });

  it('returns the exit code and both output streams', async () => {
    const result = await new CommandRunner().run({ argv: [NODE, '-e', 'process.stdout.write("out"); process.stderr.write("err"); process.exit(3)'], cwd: tempDir() });
    expect(result).toMatchObject({ code: 3, stdout: 'out', stderr: 'err', truncated: false });
  });

  it('runs in the given folder', async () => {
    const cwd = tempDir('gw-cwd with space-');
    const result = await new CommandRunner().run({ argv: [NODE, '-e', 'process.stdout.write(process.cwd())'], cwd });
    expect(path.resolve(result.stdout).toLowerCase()).toBe(path.resolve(cwd).toLowerCase());
  });

  it('reports a missing program as a missing dependency', async () => {
    const runner = new CommandRunner({ env: { PATH: tempDir() } });
    await expect(runner.run({ argv: ['no-such-program-xyz'], cwd: tempDir() })).rejects.toBeInstanceOf(MissingDependencyError);
    await expect(runner.run({ argv: [path.join(tempDir(), 'missing')], cwd: tempDir() })).rejects.toBeInstanceOf(MissingDependencyError);
  });

  it('refuses invalid requests before starting anything', async () => {
    const runner = new CommandRunner();
    const cwd = tempDir();
    await expect(runner.run({ argv: [], cwd })).rejects.toThrow(UsageError);
    await expect(runner.run({ argv: [NODE, 'a\0b'], cwd })).rejects.toThrow(/control character/);
    await expect(runner.run({ argv: ['-rf'], cwd })).rejects.toThrow(/cannot start with "-"/);
    await expect(runner.run({ argv: [NODE], cwd: 'relative' })).rejects.toThrow(/repository folder/);
    await expect(runner.run({ script: 'echo hi', cwd })).rejects.toThrow(/Run through the shell/);
    await expect(runner.run({ argv: [NODE], shell: 'yes', cwd })).rejects.toThrow(/true or false/);
    await expect(runner.run({ argv: [NODE], script: 'echo', shell: true, cwd })).rejects.toThrow(/not both/);
    await expect(runner.run({ argv: ['../outside/tool'], cwd })).rejects.toThrow(/outside the repository/);
  });

  it('runs a repository script named by a relative path', async () => {
    const cwd = tempDir('gw-scripts-');
    mkdirSync(path.join(cwd, 'scripts'));
    const script = path.join(cwd, 'scripts', windows ? 'node-copy.exe' : 'hello');
    if (windows) {
      writeFileSync(script, '');
      expect(new CommandRunner({ platform: 'win32' }).resolve('scripts/node-copy.exe', { cwd })).toBe(script);
      return;
    }
    writeFileSync(script, '#!/bin/sh\nprintf "hello %s" "$1"\n');
    chmodSync(script, 0o755);
    const result = await new CommandRunner().run({ argv: ['./scripts/hello', 'world'], cwd });
    expect(result.stdout).toBe('hello world');
  });

  it('runs through the shell only when asked, and reports that it did', async () => {
    const cwd = tempDir();
    const result = await new CommandRunner().run({ shell: true, script: 'echo one && echo two', cwd });
    expect(result.code).toBe(0);
    expect(result.stdout.replace(/\r/g, '').trim().split('\n').map((line) => line.trim())).toEqual(['one', 'two']);
    expect(result).toMatchObject({ shell: true, program: null, script: 'echo one && echo two' });
  });

  it('stops the command and every process it started when cancelled', async () => {
    const cwd = tempDir();
    const marker = path.join(tempDir(), 'finished');
    const controller = new AbortController();
    const running = new CommandRunner().run({ argv: [NODE, '-e', slowTree(marker, 2500)], cwd, signal: controller.signal });
    setTimeout(() => controller.abort(), 400);
    await expect(running).rejects.toBeInstanceOf(OperationCancelledError);
    await wait(3200);
    expect(existsSync(marker)).toBe(false);
  });

  it('stops the command when its timeout runs out', async () => {
    const marker = path.join(tempDir(), 'finished');
    await expect(new CommandRunner().run({ argv: [NODE, '-e', slowTree(marker, 2500)], cwd: tempDir(), timeout: 400 })).rejects.toBeInstanceOf(OperationTimeoutError);
    await wait(3200);
    expect(existsSync(marker)).toBe(false);
  });

  it('records the program and its result on the surrounding operation', async () => {
    const manager = new OperationManager();
    const cwd = tempDir();
    await manager.run({ type: 'check', label: 'Run check' }, () => new CommandRunner().run({ argv: [NODE, '-e', 'console.error("lint failed"); process.exit(2)'], cwd }));
    const [entry] = manager.history();
    expect(entry.commands).toHaveLength(1);
    expect(entry.commands[0]).toMatchObject({ program: NODE, shell: false, code: 2, args: ['-e', 'console.error("lint failed"); process.exit(2)'] });
    expect(entry.stderr).toMatch(/lint failed/);
    expect(entry.exitCode).toBe(2);
  });

  it('keeps output bounded', async () => {
    const result = await new CommandRunner().run({ argv: [NODE, '-e', 'process.stdout.write("x".repeat(3 * 1024 * 1024))'], cwd: tempDir() });
    expect(result.truncated).toBe(true);
    expect(result.stdout.length).toBe(1024 * 1024);
  });
});

describe('CommandRunner program lookup', () => {
  it('ignores relative PATH entries and uses the platform separator', () => {
    const dir = tempDir('gw-bin-');
    const name = windows ? 'tool.exe' : 'tool';
    writeFileSync(path.join(dir, name), windows ? '' : '#!/bin/sh\n');
    chmodSync(path.join(dir, name), 0o755);
    const runner = new CommandRunner({ env: { PATH: ['.', 'bin', dir].join(path.delimiter), PATHEXT: '.EXE;.CMD' } });
    expect(runner.resolve('tool')).toBe(path.join(dir, name));
  });

  it('refuses a Windows batch script named by its path', () => {
    const dir = tempDir('gw-win-');
    writeFileSync(path.join(dir, 'build.cmd'), '@echo off\r\n');
    writeFileSync(path.join(dir, 'tool.ps1'), '');
    const runner = new CommandRunner({ platform: 'win32' });
    expect(() => runner.resolve(path.join(dir, 'build.cmd'))).toThrow(/batch script/);
    expect(() => runner.resolve(path.join(dir, 'tool.ps1'))).toThrow(/not a Windows program/);
  });

  it.runIf(windows)('refuses a Windows batch script found on PATH', () => {
    const dir = tempDir('gw-win-');
    writeFileSync(path.join(dir, 'npm-like.cmd'), '@echo off\r\n');
    const runner = new CommandRunner({ env: { PATH: dir, PATHEXT: '.COM;.EXE;.BAT;.CMD' } });
    expect(() => runner.resolve('npm-like')).toThrow(/batch script/);
  });

  it.runIf(!windows)('refuses files that are not executable', () => {
    const dir = tempDir();
    const file = path.join(dir, 'plain');
    writeFileSync(file, 'text');
    chmodSync(file, 0o644);
    expect(() => new CommandRunner().resolve(file)).toThrow(MissingDependencyError);
  });
});
