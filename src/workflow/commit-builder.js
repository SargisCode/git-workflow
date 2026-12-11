export const TYPE_PATTERN = /^[a-z][a-z0-9-]*$/;

export const SCOPE_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._/-]*$/;

const PREFIX_PATTERN = /^[a-z][a-z0-9-]*(\([^)]*\))?!?:\s/i;

export function validateType(type, allowedTypes, { allowCustom = false } = {}) {
  const allowed = allowedTypes.map((entry) => (typeof entry === 'string' ? entry : entry.type));
  if (typeof type !== 'string' || type.trim() === '') return 'Commit type is required.';
  if (!TYPE_PATTERN.test(type)) {
    return `Invalid commit type "${type}": use a lowercase word such as "feat".`;
  }
  if (!allowCustom && !allowed.includes(type)) {
    return `Unknown commit type "${type}". Allowed types: ${allowed.join(', ')}.`;
  }
  return null;
}

export function validateScope(scope) {
  if (scope === null || scope === undefined || scope === '') return null;
  if (typeof scope !== 'string' || !SCOPE_PATTERN.test(scope)) {
    return `Invalid scope "${scope}": use a single word (letters, digits, ".", "_", "-", "/"), without spaces or parentheses.`;
  }
  return null;
}

export function normalizeDescription(description) {
  return String(description ?? '')
    .replace(/\s+/g, ' ')
    .trim();
}

export function headerPrefix({ type, scope, breaking }) {
  return `${type}${scope ? `(${scope})` : ''}${breaking ? '!' : ''}: `;
}

export function validateDescription(
  description,
  { type = 'feat', scope = null, breaking = false, maxHeaderLength = 100 } = {},
) {
  if (typeof description !== 'string' || description.trim() === '')
    return 'The description cannot be empty.';
  if (/[\r\n]/.test(description))
    return 'The description must be a single line; add details in the body instead.';
  const normalized = normalizeDescription(description);
  if (PREFIX_PATTERN.test(normalized)) {
    return 'Enter only the description; the type and scope are added automatically.';
  }
  const length = headerPrefix({ type, scope, breaking }).length + normalized.length;
  if (length > maxHeaderLength) {
    return `The commit header would be ${length} characters; keep it at most ${maxHeaderLength} (shorten the description or move details to the body).`;
  }
  return null;
}

function cleanBlock(text) {
  return String(text ?? '')
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map((line) => line.trimEnd())
    .join('\n')
    .replace(/^\n+|\n+$/g, '');
}

export function buildCommitMessage(
  draft,
  { allowedTypes, allowCustomType = false, maxHeaderLength = 100 } = {},
) {
  const type = draft.type;
  const scope = draft.scope || null;
  const breaking = Boolean(draft.breaking);

  const typeError = allowedTypes
    ? validateType(type, allowedTypes, { allowCustom: allowCustomType })
    : TYPE_PATTERN.test(type ?? '')
      ? null
      : `Invalid commit type "${type}".`;
  const scopeError = validateScope(scope);
  const descriptionError = validateDescription(draft.description, {
    type,
    scope,
    breaking,
    maxHeaderLength,
  });
  const error = typeError || scopeError || descriptionError;
  if (error) throw new Error(error);

  const header = `${headerPrefix({ type, scope, breaking })}${normalizeDescription(draft.description)}`;
  const body = cleanBlock(draft.body);
  const footers = [];
  const breakingDescription = normalizeDescription(draft.breakingDescription);
  if (breaking && breakingDescription) footers.push(`BREAKING CHANGE: ${breakingDescription}`);
  const footerText = cleanBlock(draft.footer);
  if (footerText) footers.push(footerText);
  const footer = footers.join('\n');

  const paragraphs = [header, body, footer].filter(Boolean);
  return { header, body, footer, paragraphs, text: paragraphs.join('\n\n') };
}
