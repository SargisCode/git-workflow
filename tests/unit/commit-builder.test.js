import { describe, expect, it } from 'vitest';
import {
  buildCommitMessage,
  normalizeDescription,
  validateDescription,
  validateScope,
  validateType,
} from '../../src/workflow/commit-builder.js';

const TYPES = ['feat', 'fix', 'docs', 'chore'];

describe('commit message builder', () => {
  it('builds the header from type, scope and description', () => {
    const message = buildCommitMessage(
      {
        type: 'fix',
        scope: 'backend',
        description: 'authentication endpoint path',
        breaking: false,
      },
      { allowedTypes: TYPES },
    );
    expect(message.header).toBe('fix(backend): authentication endpoint path');
    expect(message.text).toBe('fix(backend): authentication endpoint path');
    expect(message.paragraphs).toEqual(['fix(backend): authentication endpoint path']);
  });

  it.each([
    [
      { type: 'feat', scope: 'frontend', description: 'add user authentication' },
      'feat(frontend): add user authentication',
    ],
    [
      { type: 'docs', scope: 'docs', description: 'update installation guide' },
      'docs(docs): update installation guide',
    ],
    [
      { type: 'chore', scope: 'package', description: 'update dependencies' },
      'chore(package): update dependencies',
    ],
    [
      { type: 'fix', scope: null, description: 'resolve validation error' },
      'fix: resolve validation error',
    ],
    [{ type: 'feat', scope: 'api', description: 'drop v1', breaking: true }, 'feat(api)!: drop v1'],
    [{ type: 'feat', scope: '', description: 'drop v1', breaking: true }, 'feat!: drop v1'],
  ])('%j → %s', (draft, header) => {
    expect(buildCommitMessage(draft, { allowedTypes: TYPES }).header).toBe(header);
  });

  it('normalizes whitespace but keeps the wording, case and punctuation', () => {
    expect(normalizeDescription('  Handle   `null`\tIDs (again)!  ')).toBe(
      'Handle `null` IDs (again)!',
    );
    expect(
      buildCommitMessage({ type: 'fix', scope: 'a', description: '  Keep  CamelCase.' }).header,
    ).toBe('fix(a): Keep CamelCase.');
  });

  it('adds body and footers as separate paragraphs, preserving multi-line text', () => {
    const message = buildCommitMessage({
      type: 'feat',
      scope: 'api',
      description: 'new login',
      breaking: true,
      breakingDescription: 'tokens are now JWTs',
      body: 'Line one\r\nline two   \n\n\nNew paragraph\n',
      footer: 'Closes #1',
    });
    expect(message.paragraphs).toEqual([
      'feat(api)!: new login',
      'Line one\nline two\n\n\nNew paragraph',
      'BREAKING CHANGE: tokens are now JWTs\nCloses #1',
    ]);
  });

  it('rejects empty, multi-line and already-prefixed descriptions (no duplicated prefixes)', () => {
    expect(validateDescription('')).toBe('The description cannot be empty.');
    expect(validateDescription(' \t ')).toBe('The description cannot be empty.');
    expect(validateDescription('a\nb')).toMatch(/single line/);
    for (const prefixed of ['fix(backend): x', 'feat: x', 'feat!: x', 'chore(deps)!: x']) {
      expect(validateDescription(prefixed)).toMatch(/only the description/);
    }
    expect(validateDescription('fix: the thing'.slice(5))).toBeNull();
    expect(() => buildCommitMessage({ type: 'fix', scope: 'b', description: 'fix(b): x' })).toThrow(
      /only the description/,
    );
  });

  it('enforces the maximum header length including type and scope', () => {
    const description = 'x'.repeat(86);
    expect(
      validateDescription(description, { type: 'fix', scope: 'backend', maxHeaderLength: 100 }),
    ).toBeNull();
    expect(
      validateDescription(`${description}x`, {
        type: 'fix',
        scope: 'backend',
        maxHeaderLength: 100,
      }),
    ).toMatch(/101 characters/);
  });

  it('validates types and scopes', () => {
    expect(validateType('fix', TYPES)).toBeNull();
    expect(validateType('release', TYPES)).toMatch(/Unknown commit type/);
    expect(validateType('release', TYPES, { allowCustom: true })).toBeNull();
    expect(validateType('Fix', TYPES, { allowCustom: true })).toMatch(/Invalid commit type/);
    expect(validateType('', TYPES)).toMatch(/required/);
    expect(validateScope(null)).toBeNull();
    expect(validateScope('ui-kit')).toBeNull();
    expect(validateScope('api/v2')).toBeNull();
    for (const bad of ['two words', 'a(b)', 'a:b', '-x'])
      expect(validateScope(bad)).toMatch(/Invalid scope/);
  });
});
