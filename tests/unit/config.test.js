import { describe, expect, it } from 'vitest';
import { validateConfig } from '../../src/config/schema.js';
import { inspectStartupFile } from '../../src/commands/doctor.js';
import { prefixIsInside, toPathspec, validateRepoPath } from '../../src/utils/paths.js';
import { parseNameStatus, parseStatusV2 } from '../../src/git/status.js';

const problemsOf = (raw) => {
  try {
    validateConfig(raw);
    return [];
  } catch (error) {
    return error.problems;
  }
};

describe('configuration validation', () => {
  it('accepts the documented format and fills in defaults', () => {
    const config = validateConfig({
      areas: {
        frontend: { paths: ['frontend/'], scope: 'frontend' },
        package: { paths: ['package.json', 'package-lock.json'] },
      },
      commit: { types: ['feat', 'fix'], suggestType: true, confirm: true },
      push: { confirm: true },
    });
    expect(config.areas[1]).toEqual({
      name: 'package',
      paths: ['package.json', 'package-lock.json'],
      scope: 'package',
    });
    expect(config.commit).toMatchObject({
      suggestType: true,
      confirm: true,
      allowCustomType: true,
      maxHeaderLength: 100,
    });
    expect(config.commit.types).toEqual([
      { type: 'feat', description: 'New feature' },
      { type: 'fix', description: 'Bug fix' },
    ]);
  });

  it('is optional: an empty object yields the 11 default types and no areas', () => {
    const config = validateConfig({});
    expect(config.areas).toEqual([]);
    expect(config.commit.types.map((t) => t.type)).toHaveLength(11);
  });

  it('reports every problem with its JSON path', () => {
    const problems = problemsOf({
      aeras: {},
      areas: {
        cancel: { paths: ['x/'] },
        web: { paths: ['../outside/', '/abs', ':(glob)x', 'a\\\\b'], scope: 'two words' },
        api: { paths: [] },
      },
      commit: { types: ['feat', 'feat', 'Bad'], confirm: 'yes', unknown: 1 },
      push: { confirm: 1 },
    });
    expect(problems).toEqual(
      expect.arrayContaining([
        expect.stringMatching(/^aeras: unknown setting/),
        expect.stringMatching(/^areas\.cancel: "cancel" is reserved/),
        expect.stringMatching(/^areas\.web\.paths\[0\]: must not contain "\.\." segments/),
        expect.stringMatching(/^areas\.web\.paths\[1\]: must be relative/),
        expect.stringMatching(/^areas\.web\.paths\[2\]: must not use Git pathspec magic/),
        expect.stringMatching(/^areas\.api\.paths: must be a non-empty array/),
        expect.stringMatching(/^commit\.types\[1\]: duplicate commit type "feat"/),
        expect.stringMatching(/^commit\.types\[2\]: commit types must be lowercase/),
        expect.stringMatching(/^commit\.confirm: must be true or false/),
        expect.stringMatching(/^commit\.unknown: unknown setting/),
        expect.stringMatching(/^push\.confirm: must be true or false/),
      ]),
    );
  });

  it('accepts the legacy top-level commitTypes, but not both spellings', () => {
    expect(validateConfig({ commitTypes: ['wip'] }).commit.types).toEqual([
      { type: 'wip', description: '' },
    ]);
    expect(problemsOf({ commitTypes: ['a'], commit: { types: ['b'] } })[0]).toMatch(
      /use only "commit.types"/,
    );
  });
});

describe('paths and pathspecs', () => {
  it('turns configured paths into root-anchored literal or glob pathspecs', () => {
    expect(toPathspec('frontend/')).toBe(':(top,literal)frontend/');
    expect(toPathspec('./package.json')).toBe(':(top,literal)package.json');
    expect(toPathspec('apps/*/package.json')).toBe(':(top,glob)apps/*/package.json');
  });

  it('rejects paths that leave the repository', () => {
    expect(validateRepoPath('../x')).toMatch(/\.\./);
    expect(validateRepoPath('a/../../x')).toMatch(/\.\./);
    expect(validateRepoPath('/etc/passwd')).toMatch(/relative/);
    expect(validateRepoPath('.')).toMatch(/all/);
    expect(validateRepoPath('frontend/')).toBeNull();
  });

  it('validates the path after a "literal:" / "glob:" prefix', () => {
    expect(validateRepoPath('literal:')).toMatch(/after "literal:"/);
    expect(validateRepoPath('glob:')).toMatch(/after "glob:"/);
    expect(validateRepoPath('literal:./')).toMatch(/all/);
    expect(validateRepoPath('literal:../x')).toMatch(/\.\./);
    expect(validateRepoPath('glob:/etc/*')).toMatch(/relative/);
    expect(validateRepoPath('literal:a[1].txt')).toBeNull();
    expect(validateRepoPath('glob:src/*.js')).toBeNull();
  });

  it('knows whether the current directory is inside an area', () => {
    expect(prefixIsInside('frontend/src/', 'frontend/')).toBe(true);
    expect(prefixIsInside('frontend-old/', 'frontend/')).toBe(false);
    expect(prefixIsInside('', 'frontend/')).toBe(false);
  });
});

describe('NUL-delimited Git output parsing', () => {
  it('parses porcelain v2 entries with odd file names byte-exactly', () => {
    const raw = Buffer.concat([
      Buffer.from('1 .M N... 100644 100644 100644 aaa bbb dir/with space.txt\0'),
      Buffer.from('2 R. N... 100644 100644 100644 aaa bbb R100 new\nname.js\0old name.js\0'),
      Buffer.from('u UU N... 100644 100644 100644 100644 a b c conflict.js\0'),
      Buffer.from('? untracked dir/\0'),
      Buffer.from([0x3f, 0x20, 0x62, 0xff, 0x00]), // "? b\xff" (not valid UTF-8)
    ]);
    const entries = parseStatusV2(raw);
    expect(entries.map((e) => [e.kind, e.x, e.y, e.path.text])).toEqual([
      ['changed', '.', 'M', 'dir/with space.txt'],
      ['renamed', 'R', '.', 'new\nname.js'],
      ['unmerged', 'U', 'U', 'conflict.js'],
      ['untracked', '?', '?', 'untracked dir/'],
      ['untracked', '?', '?', 'b�'],
    ]);
    expect(entries[1].originalPath.text).toBe('old name.js');
    expect(entries[4].path.raw).toEqual(Buffer.from([0x62, 0xff]));
  });

  it('parses name-status output including rename scores', () => {
    const parsed = parseNameStatus(Buffer.from('M\0a b.js\0R087\0old.js\0new.js\0D\0gone.js\0'));
    expect(parsed.map((e) => [e.status, e.score, e.originalPath?.text, e.path.text])).toEqual([
      ['M', undefined, undefined, 'a b.js'],
      ['R', 87, 'old.js', 'new.js'],
      ['D', undefined, undefined, 'gone.js'],
    ]);
  });
});

describe('doctor: startup file inspection', () => {
  it('finds the integration block and conflicting git aliases/functions outside it', () => {
    const block = '# >>> git-workflow >>>\nfunction git { :; }\n# <<< git-workflow <<<\n';
    expect(inspectStartupFile(block)).toEqual({ installed: true, alias: false, func: false });
    expect(inspectStartupFile(`alias git=hub\n${block}`)).toMatchObject({ alias: true });
    expect(inspectStartupFile('git() { echo; }\n')).toMatchObject({ installed: false, func: true });
    expect(inspectStartupFile('alias gs="git status"\n')).toEqual({
      installed: false,
      alias: false,
      func: false,
    });
  });
});
