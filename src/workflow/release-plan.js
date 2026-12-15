const HEADER = /^(?<type>[a-zA-Z][a-zA-Z0-9-]*)(?:\((?<scope>[^()\r\n]+)\))?(?<bang>!)?: (?<description>.+)$/;
const BREAKING_FOOTER = /^BREAKING[ -]CHANGE: ?(.*)$/;
const VERSION = /^(?<prefix>(?:[A-Za-z0-9._/-]+@)?v?)(?<major>0|[1-9]\d*)\.(?<minor>0|[1-9]\d*)\.(?<patch>0|[1-9]\d*)$/;
const SKIPPED = new Set(['chore', 'ci', 'build', 'style', 'test']);
const SECTIONS = [
  ['breaking', 'Breaking changes'],
  ['feat', 'Features'],
  ['fix', 'Fixes'],
  ['perf', 'Performance'],
  ['other', 'Other changes'],
];
const RANK = { major: 3, minor: 2, patch: 1 };

export function parseCommit({ sha, short, message }) {
  const lines = String(message ?? '').replace(/\r\n/g, '\n').split('\n');
  const subject = lines[0].trim();
  const match = HEADER.exec(subject);
  const notes = [];
  let collecting = null;
  for (const line of lines.slice(1)) {
    const footer = BREAKING_FOOTER.exec(line);
    if (footer) {
      collecting = [footer[1].trim()];
      notes.push(collecting);
    } else if (collecting && line.trim() && !/^[A-Za-z-]+: /.test(line)) {
      collecting.push(line.trim());
    } else {
      collecting = null;
    }
  }
  const breakingNotes = notes.map((parts) => parts.filter(Boolean).join(' ')).filter(Boolean);
  if (!match) return { sha, short, subject, type: null, scope: null, description: subject, breaking: breakingNotes.length > 0, breakingNotes, conventional: false };
  const { type, scope = null, bang, description } = match.groups;
  return { sha, short, subject, type: type.toLowerCase(), scope: scope?.trim() || null, description: description.trim(), breaking: Boolean(bang) || breakingNotes.length > 0, breakingNotes, conventional: true };
}

export function parseVersion(tag, component = null) {
  const match = VERSION.exec(String(tag ?? ''));
  if (!match) return null;
  const { prefix } = match.groups;
  const owner = prefix.includes('@') ? prefix.slice(0, prefix.indexOf('@')) : null;
  if ((component ?? null) !== owner) return null;
  return { tag, prefix, major: Number(match.groups.major), minor: Number(match.groups.minor), patch: Number(match.groups.patch) };
}

export function compareVersions(a, b) {
  return a.major - b.major || a.minor - b.minor || a.patch - b.patch;
}

export function formatVersion(version) {
  return `${version.prefix}${version.major}.${version.minor}.${version.patch}`;
}

export function levelOf(commit, preStable) {
  if (commit.breaking) return preStable ? 'minor' : 'major';
  if (commit.type === 'feat') return 'minor';
  if (commit.type === 'fix' || commit.type === 'perf') return 'patch';
  return null;
}

export function nextVersion(current, level) {
  if (!level) return null;
  if (level === 'major') return { ...current, major: current.major + 1, minor: 0, patch: 0 };
  if (level === 'minor') return { ...current, minor: current.minor + 1, patch: 0 };
  return { ...current, patch: current.patch + 1 };
}

export function suggestBump(current, commits, { prefix = 'v' } = {}) {
  const base = current ?? { prefix, major: 0, minor: 0, patch: 0 };
  const preStable = base.major === 0;
  let level = null;
  for (const commit of commits) {
    const candidate = levelOf(commit, preStable);
    if (candidate && (!level || RANK[candidate] > RANK[level])) level = candidate;
  }
  const reasons = level ? commits.filter((commit) => levelOf(commit, preStable) === level) : [];
  const next = current === null && level ? { ...base, major: 0, minor: 1, patch: 0 } : nextVersion(base, level);
  return { level, next: next ? formatVersion(next) : null, reasons, preStable, first: current === null };
}

function sectionOf(commit) {
  if (commit.type === 'feat') return 'feat';
  if (commit.type === 'fix') return 'fix';
  if (commit.type === 'perf') return 'perf';
  if (commit.type && SKIPPED.has(commit.type)) return null;
  return 'other';
}

function linkify(text, links) {
  if (!links) return text;
  return text.replace(/\(#(\d+)\)/g, (whole, number) => `([#${number}](${links.pulls}/${number}))`);
}

function entry(commit, links) {
  const scope = commit.scope ? `**${commit.scope}:** ` : '';
  const sha = links ? `[${commit.short}](${links.commits}/${commit.sha})` : commit.short;
  return `- ${scope}${linkify(commit.description, links)} (${sha})`;
}

export function renderNotes({ version, date, commits, links = null, previous = null }) {
  const groups = new Map(SECTIONS.map(([key]) => [key, []]));
  for (const commit of commits) {
    if (commit.breaking) {
      const notes = commit.breakingNotes.length ? commit.breakingNotes : [commit.description];
      for (const note of notes) groups.get('breaking').push(`- ${commit.scope ? `**${commit.scope}:** ` : ''}${linkify(note, links)} (${links ? `[${commit.short}](${links.commits}/${commit.sha})` : commit.short})`);
    }
    const section = sectionOf(commit);
    if (section) groups.get(section).push(entry(commit, links));
  }
  const heading = links && previous ? `## [${version}](${links.compare}/${previous}...${version}) (${date})` : `## ${version} (${date})`;
  const parts = [heading];
  for (const [key, title] of SECTIONS) {
    const lines = groups.get(key);
    if (lines.length) parts.push('', `### ${title}`, '', ...lines);
  }
  if (parts.length === 1) parts.push('', '- Maintenance only.');
  return `${parts.join('\n')}\n`;
}

export function prependChangelog(existing, notes) {
  const title = '# Changelog';
  const body = String(existing ?? '');
  if (!body.trim()) return `${title}\n\n${notes}`;
  if (body.startsWith(title)) {
    const rest = body.slice(title.length).replace(/^\n+/, '');
    return `${title}\n\n${notes}${rest ? `\n${rest}` : ''}`;
  }
  return `${notes}\n${body}`;
}
