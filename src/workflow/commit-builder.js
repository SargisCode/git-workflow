/**
 * Conventional Commits message construction and validation.
 * Pure functions only: no terminal and no Git access.
 *
 *   <type>[(<scope>)][!]: <description>
 *
 *   [body]
 *
 *   [footer(s)]
 */

/** Lowercase word, e.g. "feat", "fix", "release-notes". */
export const TYPE_PATTERN = /^[a-z][a-z0-9-]*$/;

/** A noun such as "backend", "ui-kit", "api/v2". No spaces, parentheses or colons. */
export const SCOPE_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._/-]*$/;

/** A description that already starts with a Conventional Commit prefix. */
const PREFIX_PATTERN = /^[a-z][a-z0-9-]*(\([^)]*\))?!?:\s/i;

/**
 * @typedef {object} CommitDraft
 * @property {string} type
 * @property {string | null} scope
 * @property {string} description
 * @property {boolean} [breaking]
 * @property {string} [breakingDescription] Explanation for the BREAKING CHANGE footer.
 * @property {string} [body]
 * @property {string} [footer]
 */

/**
 * @param {string} type
 * @param {{ type: string }[] | string[]} allowedTypes
 * @param {{ allowCustom?: boolean }} [options] Accept any well-formed type, not only listed ones.
 * @returns {string | null} Error message or null.
 */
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

/**
 * @param {string | null | undefined} scope
 * @returns {string | null} Error message or null. A null/empty scope is valid (scope-less commit).
 */
export function validateScope(scope) {
  if (scope === null || scope === undefined || scope === '') return null;
  if (typeof scope !== 'string' || !SCOPE_PATTERN.test(scope)) {
    return `Invalid scope "${scope}": use a single word (letters, digits, ".", "_", "-", "/"), without spaces or parentheses.`;
  }
  return null;
}

/** Trim the description and collapse runs of whitespace. */
export function normalizeDescription(description) {
  return String(description ?? '')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Header without the description, e.g. "fix(backend)!: ".
 * @param {{ type: string, scope?: string | null, breaking?: boolean }} parts
 */
export function headerPrefix({ type, scope, breaking }) {
  return `${type}${scope ? `(${scope})` : ''}${breaking ? '!' : ''}: `;
}

/**
 * Validate the description the user typed.
 *
 * @param {string} description Raw input.
 * @param {{ type?: string, scope?: string | null, breaking?: boolean, maxHeaderLength?: number }} [context]
 * @returns {string | null} Error message or null.
 */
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

/** Normalise multi-line text: trim each line's end, drop leading/trailing blank lines. */
function cleanBlock(text) {
  return String(text ?? '')
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map((line) => line.trimEnd())
    .join('\n')
    .replace(/^\n+|\n+$/g, '');
}

/**
 * Build the final commit message from a draft.
 *
 * @param {CommitDraft} draft
 * @param {{ allowedTypes?: { type: string }[] | string[], allowCustomType?: boolean, maxHeaderLength?: number }} [options]
 * @returns {{ header: string, body: string, footer: string, paragraphs: string[], text: string }}
 * @throws {Error} when the draft is invalid.
 */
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
