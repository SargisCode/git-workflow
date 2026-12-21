import path from 'node:path';
import { processError } from '../core/errors.js';
import { sensitiveValues } from '../core/redact.js';
import { readDotenv } from './dotenv.js';

export const PRECEDENCE = ['Inherited from the system', 'Environment file', 'Run configuration', 'Environment (orchestration)', 'Environment component'];

export function baseEnvironment(env) {
  return Object.fromEntries(Object.entries(env).filter(([name, value]) => value !== undefined && !/^(ELECTRON_|CHROME_|GIT_WORKFLOW_)/.test(name)));
}

export function resolveEnvironment({ inherited, file = null, cwd, layers = [] }) {
  const base = baseEnvironment(inherited);
  let fromFile = { variables: {}, problems: [], warnings: [] };
  if (file) {
    const location = path.resolve(cwd, file);
    fromFile = readDotenv(location);
    if (fromFile.problems.length) {
      throw processError('environment-file-invalid', `The environment file has syntax Prism cannot read: ${location}`, { problems: fromFile.problems, recovery: ['Fix the listed lines, or choose another file.'] });
    }
  }
  const secretNames = new Set(layers.flatMap((layer) => [...layer.secretNames]));
  const own = Object.assign({}, fromFile.variables, ...layers.map((layer) => layer.values));
  return { env: { ...base, ...own }, own, warnings: fromFile.warnings, sensitive: sensitiveValues(own, secretNames) };
}
