import { existsSync } from 'node:fs';
import { UsageError } from '../utils/errors.js';
import { unquotePath } from './inspect.js';
import { StagingStore } from '../staging/isolated.js';

const DIFF_LIMIT = 8 * 1024 * 1024;
const MAX_FINDINGS = 200;
const LINE_LIMIT = 4000;

const PLACEHOLDER = /^(\$\{|\$\(|<|\{\{|%\(|process\.env|os\.environ|env\(|getenv)|x{4,}|\*{4,}|changeme|change_me|example|placeholder|your[_-]|dummy|redacted|todo|replace[_-]?me/i;

export const RULES = [
  { id: 'private-key', label: 'Private key', pattern: /-----BEGIN (?:[A-Z]+ )*PRIVATE KEY(?: BLOCK)?-----/ },
  { id: 'aws-access-key', label: 'AWS access key ID', pattern: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/ },
  { id: 'aws-secret-key', label: 'AWS secret access key', pattern: /aws_?secret_?access_?key['"]?\s*[:=]\s*['"]?([A-Za-z0-9/+=]{40})\b/i, group: 1 },
  { id: 'github-token', label: 'GitHub token', pattern: /\b(?:gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{60,})\b/ },
  { id: 'gitlab-token', label: 'GitLab token', pattern: /\bglpat-[A-Za-z0-9_-]{20,}\b/ },
  { id: 'slack-token', label: 'Slack token', pattern: /\bxox[abeoprs]-[A-Za-z0-9-]{10,}\b/ },
  { id: 'slack-webhook', label: 'Slack webhook URL', pattern: /https:\/\/hooks\.slack\.com\/services\/T[A-Za-z0-9_]+\/B[A-Za-z0-9_]+\/[A-Za-z0-9_]+/ },
  { id: 'stripe-key', label: 'Stripe live key', pattern: /\b(?:sk|rk)_live_[A-Za-z0-9]{20,}\b/ },
  { id: 'google-api-key', label: 'Google API key', pattern: /\bAIza[0-9A-Za-z_-]{35}\b/ },
  { id: 'anthropic-key', label: 'Anthropic API key', pattern: /\bsk-ant-[A-Za-z0-9_-]{20,}/ },
  { id: 'openai-key', label: 'OpenAI API key', pattern: /\bsk-(?:proj-|svcacct-)?[A-Za-z0-9_-]{20,}T3BlbkFJ[A-Za-z0-9_-]{20,}|\bsk-proj-[A-Za-z0-9_-]{40,}/ },
  { id: 'npm-token', label: 'npm token', pattern: /\bnpm_[A-Za-z0-9]{36}\b/ },
  { id: 'jwt', label: 'JSON Web Token', pattern: /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/ },
  { id: 'url-password', label: 'Password in a URL', pattern: /\b[a-z][a-z0-9+.-]*:\/\/[^\s:/@'"]+:([^\s@/'"]{3,})@/i, group: 1 },
  {
    id: 'assignment',
    label: 'Hard-coded password or key',
    pattern: /\b(?:password|passwd|pwd|secret|api[_-]?key|apikey|access[_-]?token|auth[_-]?token|client[_-]?secret|private[_-]?key)['"]?\s*[:=]\s*['"]([^'"\s]{8,})['"]/i,
    group: 1,
  },
];

const FILES = [
  { id: 'env-file', label: 'Environment file', test: (name) => /^\.env(\..+)?$/i.test(name) && !/\.(example|sample|template|dist|defaults?)$/i.test(name) },
  { id: 'key-file', label: 'Private key file', test: (name) => /^id_(rsa|dsa|ecdsa|ed25519)$/.test(name) || /\.(pem|p12|pfx|key|keystore|jks)$/i.test(name) },
  { id: 'credentials-file', label: 'Credentials file', test: (name) => /^(credentials(\.json)?|\.npmrc|\.pypirc|\.netrc|\.git-credentials|service-account.*\.json)$/i.test(name) },
];

function mask(text) {
  if (text.length <= 8) return '•'.repeat(text.length);
  return `${text.slice(0, 4)}${'•'.repeat(Math.min(text.length - 6, 12))}${text.slice(-2)}`;
}

export function scanLine(text) {
  const line = text.length > LINE_LIMIT ? text.slice(0, LINE_LIMIT) : text;
  const found = [];
  for (const rule of RULES) {
    const match = rule.pattern.exec(line);
    if (!match) continue;
    const value = rule.group ? match[rule.group] : match[0];
    if (rule.group && PLACEHOLDER.test(value)) continue;
    if (rule.id === 'assignment' && /^[a-z_]+$/i.test(value) && !/\d/.test(value)) continue;
    found.push({ rule: rule.id, label: rule.label, preview: line.replace(value, mask(value)).trim().slice(0, 160) });
  }
  return found;
}

export function scanDiff(text) {
  const findings = [];
  let file = null;
  let next = 0;
  for (const row of text.split('\n')) {
    if (findings.length >= MAX_FINDINGS) break;
    if (row.startsWith('diff --git ')) {
      file = null;
      continue;
    }
    if (row.startsWith('+++ ')) {
      const target = row.slice(4).replace(/\t$/, '');
      file = target === '/dev/null' ? null : unquotePath(target).replace(/^b\//, '');
      if (file) {
        const name = file.split('/').pop();
        const kind = FILES.find((entry) => entry.test(name));
        if (kind) findings.push({ path: file, line: null, rule: kind.id, label: kind.label, preview: name });
      }
      continue;
    }
    const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(row);
    if (hunk) {
      next = Number(hunk[1]);
      continue;
    }
    if (!file) continue;
    if (row.startsWith('+')) {
      for (const hit of scanLine(row.slice(1))) findings.push({ path: file, line: next, ...hit });
      next += 1;
    } else if (row.startsWith(' ')) next += 1;
  }
  return findings.slice(0, MAX_FINDINGS);
}

export class SecretScanService {
  #repo;

  constructor(repo) {
    this.#repo = repo;
  }

  async scan({ area = null, paths = null } = {}) {
    if (paths !== null && (!Array.isArray(paths) || paths.some((path) => typeof path !== 'string' || !path))) throw new UsageError('Pass a list of paths.');
    const args = ['-c', 'core.quotePath=true', 'diff', '--cached', '--no-color', '--no-ext-diff', '--no-textconv', '-U0', '-M', '--src-prefix=a/', '--dst-prefix=b/'];
    let git = this.#repo.git;
    if (area) {
      const store = new StagingStore(this.#repo);
      if (typeof area !== 'string' || !existsSync(store.indexFile(area))) return { findings: [], scanned: false };
      const head = await store.head();
      git = git.withEnv({ GIT_INDEX_FILE: store.indexFile(area) });
      args.push(head.tree);
    } else if (!(await this.#repo.headCommit())) {
      args.push(await this.#repo.git.output(['hash-object', '-t', 'tree', '--stdin'], { input: '' }));
    }
    args.push('--');
    if (paths?.length) args.push(...paths.map((path) => `:(top,literal)${path}`));
    const result = await git.run(args, { encoding: 'buffer' });
    if (result.code !== 0) throw new UsageError(`Could not read the staged changes: ${result.stderr.toString('utf8').trim().split('\n').pop()}`);
    const text = result.stdout.subarray(0, DIFF_LIMIT).toString('utf8');
    const findings = scanDiff(text);
    return { findings, scanned: true, truncated: result.stdout.length > DIFF_LIMIT || findings.length >= MAX_FINDINGS };
  }
}
