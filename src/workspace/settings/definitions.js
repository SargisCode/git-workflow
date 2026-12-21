import { t } from '../core/schema.js';

export const EVENT_PREFERENCES = {
  'process.started': false,
  'process.failed': true,
  'process.unhealthy': true,
  'process.startup-timeout': true,
  'port.conflict': true,
  'docker.disconnected': true,
  'container.failed': true,
  'environment.ready': true,
  'environment.failed': true,
  'environment.stopped': true,
};

const MINUTE = 60_000;

export const SETTINGS = {
  general: {
    startupPage: [t.oneOf(['overview', 'projects', 'runs', 'terminal', 'docker', 'environments', 'monitoring', 'logs', 'git']), 'overview'],
    language: [t.oneOf(['en']), 'en'],
    confirmStop: [t.boolean(), false],
    confirmTerminate: [t.boolean(), true],
    confirmQuit: [t.boolean(), true],
    confirmCloseTerminal: [t.boolean(), true],
  },
  notifications: {
    inApp: [t.boolean(), true],
    system: [t.boolean(), false],
    minimumSeverity: [t.oneOf(['info', 'warning', 'error']), 'info'],
    events: [t.object(Object.fromEntries(Object.entries(EVENT_PREFERENCES).map(([key, value]) => [key, t.optional(t.boolean(), value)]))), EVENT_PREFERENCES],
  },
  terminal: {
    shell: [t.string({ max: 1024 }), ''],
    shellArguments: [t.nullable(t.array(t.string({ max: 1024 }), { max: 50 })), null],
    workingDirectory: [t.string({ max: 4096 }), ''],
    fontFamily: [t.string({ max: 200 }), ''],
    fontSize: [t.integer({ min: 8, max: 32 }), 12],
    cursorStyle: [t.oneOf(['block', 'underline', 'bar']), 'block'],
    cursorBlink: [t.boolean(), true],
    scrollback: [t.integer({ min: 100, max: 100_000 }), 5000],
    theme: [t.oneOf(['app', 'dark', 'light']), 'app'],
    shortcuts: [
      t.object({ newSession: t.string({ max: 40 }), closeSession: t.string({ max: 40 }), splitRight: t.string({ max: 40 }), splitDown: t.string({ max: 40 }), find: t.string({ max: 40 }), nextSession: t.string({ max: 40 }), previousSession: t.string({ max: 40 }) }),
      { newSession: 'Ctrl+Shift+T', closeSession: 'Ctrl+Shift+W', splitRight: 'Ctrl+Shift+D', splitDown: 'Ctrl+Shift+E', find: 'Ctrl+Shift+F', nextSession: 'Ctrl+Tab', previousSession: 'Ctrl+Shift+Tab' },
    ],
  },
  processes: {
    shutdownPolicy: [t.oneOf(['stop', 'keep']), 'stop'],
    startupTimeout: [t.integer({ min: 1000, max: 60 * MINUTE }), MINUTE],
    shutdownTimeout: [t.integer({ min: 0, max: 10 * MINUTE }), 10_000],
    forceAfterTimeout: [t.boolean(), true],
    restartPolicy: [t.oneOf(['never', 'on-failure', 'always']), 'never'],
    maxRestarts: [t.integer({ min: 1, max: 100 }), 5],
    maxConcurrent: [t.integer({ min: 1, max: 200 }), 30],
  },
  logs: {
    bufferLines: [t.integer({ min: 100, max: 100_000 }), 5000],
    fileSizeMb: [t.integer({ min: 1, max: 500 }), 10],
    retainedExecutions: [t.integer({ min: 1, max: 5000 }), 200],
    retentionDays: [t.integer({ min: 1, max: 365 }), 14],
    exportFormat: [t.oneOf(['text', 'json']), 'text'],
  },
  docker: {
    executable: [t.string({ max: 1024 }), ''],
    composeExecutable: [t.string({ max: 1024 }), ''],
    context: [t.string({ max: 200, pattern: /^[\w.+-]*$/ }), ''],
    commandTimeout: [t.integer({ min: 2000, max: 10 * MINUTE }), 30_000],
    monitoringInterval: [t.integer({ min: 2000, max: 10 * MINUTE }), 10_000],
    pruneScope: [t.oneOf(['dangling', 'unused']), 'dangling'],
  },
  environments: {
    confirmStop: [t.boolean(), false],
    openLogOnFailure: [t.boolean(), false],
  },
  monitoring: {
    interval: [t.integer({ min: 1000, max: 10 * MINUTE }), 3000],
  },
  projects: {
    defaultDirectory: [t.string({ max: 4096 }), ''],
    scanSubfolders: [t.boolean(), true],
    suggestTasks: [t.boolean(), true],
    defaultEditor: [t.string({ max: 100 }), ''],
    editors: [t.array(t.object({ id: t.string({ min: 1, max: 100, pattern: /^[\w-]+$/ }), name: t.string({ min: 1, max: 100 }), executable: t.string({ min: 1, max: 1024 }), arguments: t.array(t.string({ max: 1024 }), { max: 20 }) }), { max: 20 }), []],
    sort: [t.oneOf(['name', 'registered', 'activity']), 'activity'],
  },
};
