import { WorkflowError } from '../../utils/errors.js';

export class WorkspaceError extends WorkflowError {
  constructor(code, message, { category = 'workspace', hint = null, component = null, command = null, diagnostics = null, recovery = [], recoverable = true, data = null, problems = [], cause } = {}) {
    super(message, { hint, cause });
    this.name = 'WorkspaceError';
    this.code = code;
    this.category = category;
    this.component = component;
    this.command = command;
    this.diagnostics = diagnostics;
    this.recovery = recovery;
    this.recoverable = recoverable;
    this.data = data;
    this.problems = problems;
    this.timestamp = Date.now();
  }
}

const make = (category) => (code, message, options = {}) => new WorkspaceError(code, message, { ...options, category });

export const projectError = make('project');
export const processError = make('process');
export const terminalError = make('terminal');
export const dockerError = make('docker');
export const orchestrationError = make('orchestration');
export const validationError = (message, problems = [], options = {}) => new WorkspaceError('invalid-request', message, { ...options, category: 'validation', problems });

export function describeError(error) {
  const known = error instanceof WorkspaceError;
  return {
    message: error instanceof Error ? error.message : String(error),
    hint: error?.hint ?? null,
    code: error?.code ?? null,
    category: known ? error.category : 'internal',
    component: error?.component ?? null,
    command: error?.command ?? null,
    diagnostics: error?.diagnostics ?? null,
    recovery: error?.recovery ?? [],
    recoverable: known ? error.recoverable : true,
    problems: Array.isArray(error?.problems) ? error.problems : [],
    data: known ? error.data : null,
    timestamp: error?.timestamp ?? Date.now(),
  };
}
