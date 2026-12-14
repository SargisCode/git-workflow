import { afterEach, describe, expect, it } from 'vitest';
import { AppWorkspace } from '../../src/app/workspace.js';
import { WorkflowServices } from '../../src/config/services.js';
import { GitClient } from '../../src/git/git-client.js';
import { Repository } from '../../src/git/repository.js';
import { scanDiff, scanLine } from '../../src/git/secrets.js';
import { cleanupTemp, createRepo } from '../helpers/repo.js';

afterEach(cleanupTemp);

const join = (...parts) => parts.join('');
const AWS = join('AKIA', 'Q3EXAMPL7VZ2KLMN');
const GITHUB = join('ghp', '_', 'a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8');
const STRIPE = join('sk', '_live_', '4eC39HqLyjWDarjtT1zdp7dc');
const KEY = join('-----BEGIN ', 'RSA PRIVATE', ' KEY-----');

async function workspaceFor(repo) {
  const opened = await Repository.open(new GitClient({ cwd: repo.dir, env: process.env }));
  return new AppWorkspace({ repo: opened, services: new WorkflowServices(process.env), env: process.env });
}

describe('secret patterns', () => {
  it('finds common keys and tokens and masks them', () => {
    expect(scanLine(`const key = "${AWS}";`)[0]).toMatchObject({ rule: 'aws-access-key' });
    expect(scanLine(`token: ${GITHUB}`)[0].rule).toBe('github-token');
    expect(scanLine(`stripe(${STRIPE})`)[0].rule).toBe('stripe-key');
    expect(scanLine(KEY)[0].rule).toBe('private-key');
    expect(scanLine('DATABASE_URL=postgres://admin:s3cretPass@db.internal:5432/app')[0].rule).toBe('url-password');
    expect(scanLine('password = "hunter2hunter2"')[0].rule).toBe('assignment');
    const masked = scanLine(`const key = "${AWS}";`)[0].preview;
    expect(masked).not.toContain(AWS);
    expect(masked).toContain(AWS.slice(0, 4));
  });

  it('ignores placeholders and ordinary code', () => {
    expect(scanLine('password = "${DB_PASSWORD}"')).toEqual([]);
    expect(scanLine('api_key: "<your-api-key>"')).toEqual([]);
    expect(scanLine('const password = "changeme123"')).toEqual([]);
    expect(scanLine('password: "passwordField"')).toEqual([]);
    expect(scanLine('const passwordInput = form.password;')).toEqual([]);
    expect(scanLine('url = "https://example.com/path"')).toEqual([]);
  });

  it('reports the file and new line number of each added line', () => {
    const diff = ['diff --git a/a b/a', '--- a/config/app ñ.js', '+++ b/config/app ñ.js', '@@ -3,0 +4,2 @@', '+const ok = 1;', `+const key = "${AWS}";`, '-removed', ''].join('\n');
    expect(scanDiff(diff)).toEqual([expect.objectContaining({ path: 'config/app ñ.js', line: 5, rule: 'aws-access-key' })]);
  });
});

describe('scanning staged changes', () => {
  it('checks only what is staged, including sensitive file names', async () => {
    const repo = createRepo();
    repo.write('src dir/config ñ.js', `export const key = "${AWS}";\n`);
    repo.write('.env', 'TOKEN=abc\n');
    repo.write('.env.example', 'TOKEN=\n');
    repo.write('unstaged.js', `const token = "${GITHUB}";\n`);
    repo.git(['add', '--', 'src dir/config ñ.js', '.env', '.env.example']);
    const workspace = await workspaceFor(repo);
    const result = await workspace.scanSecrets();
    expect(result.findings.map((finding) => [finding.path, finding.rule]).sort()).toEqual([
      ['.env', 'env-file'],
      ['src dir/config ñ.js', 'aws-access-key'],
    ]);
    expect(result.findings.find((finding) => finding.rule === 'aws-access-key').line).toBe(1);

    const only = await workspace.scanSecrets({ paths: ['.env.example'] });
    expect(only.findings).toEqual([]);
  });

  it('finds nothing in clean changes and works before the first commit', async () => {
    const repo = createRepo({ commit: false });
    repo.write('README.md', '# Hello\n');
    repo.git(['add', 'README.md']);
    const workspace = await workspaceFor(repo);
    expect((await workspace.scanSecrets()).findings).toEqual([]);
    repo.write('id_ed25519', 'not really a key\n');
    repo.git(['add', 'id_ed25519']);
    expect((await workspace.scanSecrets()).findings.map((finding) => finding.rule)).toEqual(['key-file']);
  });

  it('returns nothing for an unknown staging area', async () => {
    const repo = createRepo();
    const workspace = await workspaceFor(repo);
    expect(await workspace.scanSecrets({ area: 'missing' })).toEqual({ findings: [], scanned: false });
  });
});
