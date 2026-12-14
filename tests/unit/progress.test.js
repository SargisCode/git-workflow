import { describe, expect, it } from 'vitest';
import { parseProgress, ProgressReader, stripProgress } from '../../src/engine/progress.js';
import { Operation } from '../../src/engine/operations.js';

describe('parseProgress', () => {
  it('reads the phase and percentage of Git progress lines', () => {
    expect(parseProgress('Receiving objects:  45% (450/1000), 1.2 MiB | 2 MiB/s')).toEqual({ phase: 'Receiving objects', percent: 45, step: 2 });
    expect(parseProgress('remote: Enumerating objects: 100% (5/5), done.')).toMatchObject({ phase: 'Enumerating objects', percent: 100 });
    expect(parseProgress('Writing objects:  12% (1/8)')).toMatchObject({ phase: 'Writing objects', percent: 12 });
  });

  it('ignores other output and unknown phases', () => {
    expect(parseProgress('From /tmp/remote')).toBeNull();
    expect(parseProgress('Something else: 50% (1/2)')).toBeNull();
    expect(parseProgress('fatal: could not read from remote repository')).toBeNull();
  });
});

describe('ProgressReader', () => {
  it('reports the latest progress of each chunk, joining lines split across chunks', () => {
    const seen = [];
    const reader = new ProgressReader((progress) => seen.push(`${progress.phase} ${progress.percent}`));
    reader.push(Buffer.from('Receiving objects:  10% (1/10)\rReceiving obj'));
    reader.push(Buffer.from('ects:  60% (6/10)\r'));
    reader.push(Buffer.from('Resolving deltas: 100% (2/2), done.'));
    reader.end();
    expect(seen).toEqual(['Receiving objects 10', 'Receiving objects 60', 'Resolving deltas 100']);
  });

  it('reports nothing for output without progress', () => {
    const seen = [];
    const reader = new ProgressReader((progress) => seen.push(progress));
    reader.push('From /tmp/remote\n * branch main -> FETCH_HEAD\n');
    reader.end();
    expect(seen).toEqual([]);
  });
});

describe('stripProgress', () => {
  it('removes progress updates and keeps messages', () => {
    const text = 'remote: Enumerating objects: 3, done.\nReceiving objects:  50% (1/2)\rReceiving objects: 100% (2/2), done.\nFrom /tmp/remote\nfatal: refusing\n';
    expect(stripProgress(text)).toBe('remote: Enumerating objects: 3, done.\nFrom /tmp/remote\nfatal: refusing\n');
  });
});

describe('Operation progress', () => {
  it('exposes the latest progress while running and clears it when finished', () => {
    const changes = [];
    const operation = new Operation({ id: 'op-1', type: 'fetch', onChange: (changed) => changes.push(changed.toJSON().progress) });
    operation.reportProgress({ phase: 'Receiving objects', percent: 40, step: 2 });
    expect(operation.toJSON().progress).toEqual({ phase: 'Receiving objects', percent: 40 });
    operation.settle('succeeded');
    expect(operation.toJSON().progress).toBeNull();
    operation.reportProgress({ phase: 'Receiving objects', percent: 90 });
    expect(operation.toJSON().progress).toBeNull();
    expect(changes).toEqual([{ phase: 'Receiving objects', percent: 40 }, null]);
  });
});
