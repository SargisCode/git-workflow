import { STATE_VERSION } from './manager.js';

const HOUR = 60 * 60 * 1000;

/**
 * Decide whether a saved selection may be used for the commit that is about to be made.
 *
 * The selection is only a hint for the commit scope; the Git index stays the source of
 * truth for what is committed. Any doubt means "ask the user again".
 *
 * @param {ReturnType<import('./manager.js').loadState>} loaded
 * @param {object} context
 * @param {string} context.repositoryId
 * @param {string | null} context.branch
 * @param {string | null} context.head
 * @param {import('../config/schema.js').WorkflowConfig} context.config
 * @param {Date} [context.now]
 * @returns {{ valid: true, state: import('./manager.js').WorkflowState, area: import('../config/schema.js').Area | null, scope: string | null }
 *         | { valid: false, reason: string, message: string }}
 */
export function validateState(loaded, { repositoryId, branch, head, config, now = new Date() }) {
  const invalid = (reason, message) => ({ valid: false, reason, message });

  if (loaded.status === 'missing')
    return invalid('missing', 'No project area was selected with "git add .".');
  if (loaded.status === 'corrupt')
    return invalid('corrupt', 'The saved area selection could not be read.');

  const state = loaded.state;
  if (state === null || typeof state !== 'object' || Array.isArray(state)) {
    return invalid('corrupt', 'The saved area selection is malformed.');
  }
  if (state.version !== STATE_VERSION) {
    return invalid(
      'version',
      'The saved area selection was written by a different version of this tool.',
    );
  }
  if (typeof state.area !== 'string' || (state.scope !== null && typeof state.scope !== 'string')) {
    return invalid('corrupt', 'The saved area selection is malformed.');
  }
  if (state.repositoryId !== repositoryId) {
    return invalid('repository', 'The saved area selection belongs to a different repository.');
  }
  if ((state.branch ?? null) !== (branch ?? null)) {
    return invalid(
      'branch',
      `The area was selected on ${state.branch ? `branch "${state.branch}"` : 'a detached HEAD'}, but you are now on ${branch ? `"${branch}"` : 'a detached HEAD'}.`,
    );
  }
  if ((state.head ?? null) !== (head ?? null)) {
    return invalid('head', 'A commit was made (or HEAD moved) since the area was selected.');
  }
  const created = Date.parse(state.createdAt);
  const ttl = config.state.ttlHours * HOUR;
  if (
    !Number.isFinite(created) ||
    now.getTime() - created > ttl ||
    created - now.getTime() > HOUR
  ) {
    return invalid('expired', `The area selection is older than ${config.state.ttlHours} hour(s).`);
  }

  if (state.area === 'all') return { valid: true, state, area: null, scope: null };
  if (state.area === 'selection') {
    if (!Array.isArray(state.paths) || !state.paths.every((entry) => typeof entry === 'string')) {
      return invalid('corrupt', 'The saved selection is malformed.');
    }
    return { valid: true, state, area: null, scope: null, paths: state.paths };
  }

  const area = config.areas.find((candidate) => candidate.name === state.area);
  if (!area) {
    return invalid(
      'area',
      `The selected area "${state.area}" no longer exists in the configuration.`,
    );
  }
  // The configuration is authoritative: if the area's scope was edited, use the new one.
  return { valid: true, state, area, scope: area.scope };
}
