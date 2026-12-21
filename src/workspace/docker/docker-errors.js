import { dockerError } from '../core/errors.js';
import { maskUrlCredentials } from '../core/redact.js';

const RULES = [
  [/context .*not found|unable to resolve docker endpoint|no such context/i, 'context-error', 'invalid-context', 'The selected Docker context cannot be used.', ['Choose another context in Settings → Docker.']],
  [/permission denied.*(docker|socket)|access is denied/i, 'permission-denied', 'permission-denied', 'You don’t have permission to use Docker.', ['On Linux, add your user to the “docker” group and sign in again, or use rootless Docker. Prism never uses sudo for you.']],
  [/cannot connect to the docker daemon|failed to connect to the docker api|is the docker daemon running|connection refused|error during connect|docker desktop is (not running|unable to start|manually paused)/i, 'engine-not-running', 'engine-unavailable', 'Docker is installed, but its engine is not running.', ['Start Docker Desktop or the Docker service, then try again.']],
];

const OPERATION_RULES = [
  [/no such (container|object|image|volume|network)|no such service/i, 'not-found', 'It no longer exists in Docker.', ['Refresh the list.']],
  [/port is already allocated|address already in use|ports are not available/i, 'port-occupied', 'A port this container publishes is already in use.', ['Find the program that uses the port in Monitoring → Ports.']],
  [/pull access denied|manifest unknown|manifest for .* not found|repository does not exist|unauthorized/i, 'image-pull-failed', 'The image could not be pulled.', ['Check the image name and tag, and that you are signed in to its registry.']],
  [/volume is in use|network .* has active endpoints|image is (being used|referenced)|conflict: unable to (delete|remove)/i, 'in-use', 'It is still in use.', ['Stop and remove what uses it first.']],
];

export function connectionProblem(text) {
  const rule = RULES.find(([pattern]) => pattern.test(text));
  return rule ? { status: rule[1], code: rule[2], message: rule[3], recovery: rule[4] } : null;
}

export function dockerFailure(text, { component = null, command = null, fallback = 'The Docker command failed.' } = {}) {
  const diagnostics = maskUrlCredentials(text.trim()).slice(-4000) || null;
  const connection = connectionProblem(text);
  if (connection) return dockerError(connection.code, connection.message, { component, command, diagnostics, recovery: connection.recovery });
  const rule = OPERATION_RULES.find(([pattern]) => pattern.test(text));
  if (rule) return dockerError(rule[1], rule[2], { component, command, diagnostics, recovery: rule[3] });
  return dockerError('docker-failed', fallback, { component, command, diagnostics });
}
