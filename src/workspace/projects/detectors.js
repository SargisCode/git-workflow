const DEPENDENCY_TECHNOLOGIES = [
  ['react', 'React'],
  ['vue', 'Vue'],
  ['svelte', 'Svelte'],
  ['@angular/core', 'Angular'],
  ['next', 'Next.js'],
  ['vite', 'Vite'],
  ['@nestjs/core', 'NestJS'],
  ['express', 'Express'],
  ['fastify', 'Fastify'],
  ['electron', 'Electron'],
  ['typescript', 'TypeScript'],
  ['prisma', 'Prisma'],
];

const LOCKFILES = [
  ['pnpm-lock.yaml', 'pnpm'],
  ['yarn.lock', 'yarn'],
  ['bun.lock', 'bun'],
  ['bun.lockb', 'bun'],
  ['package-lock.json', 'npm'],
  ['npm-shrinkwrap.json', 'npm'],
];

const SERVICE_SCRIPT = /^(dev|start|serve|server|watch|preview|storybook)(:|$)|:(dev|watch|serve)$/;
const LIFECYCLE = /^(pre|post)(?=[a-z])|^(prepare|prepublishOnly|prepack|install|dependencies)$/;

const portOf = (command) => {
  const match = /(?:--port[= ]|\s-p[= ]?|\bPORT=)(\d{2,5})\b/.exec(command);
  const port = Number(match?.[1]);
  return port > 0 && port < 65_536 ? [port] : [];
};

const fileDetector = (id, matches, technology, extra = {}) => ({
  id,
  detect: (context) => {
    const file = context.files.find((name) => (matches instanceof RegExp ? matches.test(name) : matches.includes(name)));
    return file ? { technologies: [technology], sources: [file], ...(extra.detect?.(context, file) ?? {}) } : null;
  },
});

const suggestion = (name, type, executable, args, extra = {}) => ({ name, type, executable, arguments: args, startupMode: 'non-interactive', expectedPorts: [], ...extra });

function packageManager(context, manifest) {
  const declared = /^(npm|pnpm|yarn|bun)@/.exec(String(manifest.packageManager ?? ''))?.[1];
  if (declared) return { name: declared, source: 'package.json' };
  const lock = LOCKFILES.find(([file]) => context.files.includes(file));
  if (lock) return { name: lock[1], source: lock[0] };
  return context.inheritedManager ?? { name: 'npm', source: 'default' };
}

const nodeDetector = {
  id: 'node',
  detect(context) {
    if (!context.files.includes('package.json')) return null;
    const manifest = context.readJson('package.json');
    if (!manifest) return { technologies: ['Node.js'], sources: ['package.json'], warnings: ['package.json could not be read, so its scripts are not listed.'] };
    const dependencies = { ...manifest.dependencies, ...manifest.devDependencies };
    const manager = packageManager(context, manifest);
    const scripts = Object.entries(manifest.scripts ?? {}).filter(([name, command]) => typeof command === 'string' && !LIFECYCLE.test(name));
    const names = new Set(Object.keys(manifest.scripts ?? {}));
    const lockManagers = new Set(LOCKFILES.filter(([file]) => context.files.includes(file)).map(([, name]) => name));
    return {
      technologies: ['Node.js', ...DEPENDENCY_TECHNOLOGIES.filter(([name]) => Object.hasOwn(dependencies, name)).map(([, label]) => label)],
      sources: ['package.json'],
      packageManagers: [manager],
      warnings: lockManagers.size > 1 ? [`Lock files of several package managers were found (${[...lockManagers].join(', ')}).`] : [],
      name: typeof manifest.name === 'string' ? manifest.name : null,
      description: typeof manifest.description === 'string' ? manifest.description : null,
      workspaces: [manifest.workspaces?.packages ?? manifest.workspaces ?? []].flat().filter((entry) => typeof entry === 'string'),
      scripts: scripts.map(([name, command]) => ({ name, command, manager: manager.name })),
      suggestions: scripts
        .filter(([name]) => !/^(pre|post)/.test(name) || !names.has(name.replace(/^(pre|post):?/, '')))
        .map(([name, command]) => {
          const service = SERVICE_SCRIPT.test(name);
          return suggestion(name, 'package-script', manager.name, ['run', name], { service, expectedPorts: service ? portOf(` ${command}`) : [], detail: command });
        }),
    };
  },
};

const workspaceDetector = {
  id: 'workspace-tools',
  detect(context) {
    const found = [
      ['pnpm-workspace.yaml', 'pnpm workspace'],
      ['turbo.json', 'Turborepo'],
      ['nx.json', 'Nx'],
      ['lerna.json', 'Lerna'],
    ].filter(([file]) => context.files.includes(file));
    if (!found.length) return null;
    const pnpm = context.files.includes('pnpm-workspace.yaml') ? context.readYaml('pnpm-workspace.yaml') : null;
    return { technologies: found.map(([, label]) => label), sources: found.map(([file]) => file), workspaces: Array.isArray(pnpm?.packages) ? pnpm.packages.filter((entry) => typeof entry === 'string') : [] };
  },
};

const pythonDetector = {
  id: 'python',
  detect(context) {
    const sources = ['pyproject.toml', 'requirements.txt', 'Pipfile', 'setup.py', 'manage.py'].filter((file) => context.files.includes(file));
    if (!sources.length) return null;
    const python = context.platform === 'win32' ? 'python' : 'python3';
    const django = context.files.includes('manage.py');
    const managers = [];
    if (context.files.includes('poetry.lock')) managers.push({ name: 'poetry', source: 'poetry.lock' });
    if (context.files.includes('uv.lock')) managers.push({ name: 'uv', source: 'uv.lock' });
    if (!managers.length && context.files.includes('requirements.txt')) managers.push({ name: 'pip', source: 'requirements.txt' });
    return {
      technologies: ['Python', ...(django ? ['Django'] : [])],
      sources,
      packageManagers: managers,
      suggestions: django ? [suggestion('runserver', 'service', python, ['manage.py', 'runserver'], { service: true, expectedPorts: [8000] }), suggestion('migrate', 'task', python, ['manage.py', 'migrate'])] : [],
    };
  },
};

export const COMPOSE_FILES = ['compose.yaml', 'compose.yml', 'docker-compose.yaml', 'docker-compose.yml'];

export const DETECTORS = [
  nodeDetector,
  workspaceDetector,
  fileDetector('typescript', /^tsconfig(\..+)?\.json$/, 'TypeScript'),
  fileDetector('vite', /^vite\.config\.[cm]?[jt]s$/, 'Vite'),
  fileDetector('next', /^next\.config\.[cm]?[jt]s$/, 'Next.js'),
  fileDetector('nest', ['nest-cli.json'], 'NestJS'),
  pythonDetector,
  fileDetector('rust', ['Cargo.toml'], 'Rust', {
    detect: () => ({ packageManagers: [{ name: 'cargo', source: 'Cargo.toml' }], suggestions: [suggestion('cargo run', 'command', 'cargo', ['run'], { service: true }), suggestion('cargo test', 'task', 'cargo', ['test']), suggestion('cargo build', 'task', 'cargo', ['build'])] }),
  }),
  fileDetector('go', ['go.mod'], 'Go', {
    detect: (context) => ({ suggestions: [...(context.files.includes('main.go') ? [suggestion('go run', 'command', 'go', ['run', '.'], { service: true })] : []), suggestion('go test', 'task', 'go', ['test', './...'])] }),
  }),
  fileDetector('maven', ['pom.xml'], 'Maven', {
    detect: (context) => {
      const tool = context.files.includes('mvnw') && context.platform !== 'win32' ? './mvnw' : 'mvn';
      return { packageManagers: [{ name: 'maven', source: 'pom.xml' }], suggestions: [suggestion('mvn test', 'task', tool, ['test']), suggestion('mvn package', 'task', tool, ['package'])] };
    },
  }),
  fileDetector('gradle', /^build\.gradle(\.kts)?$/, 'Gradle', {
    detect: (context, file) => {
      const tool = context.files.includes('gradlew') && context.platform !== 'win32' ? './gradlew' : 'gradle';
      return { packageManagers: [{ name: 'gradle', source: file }], suggestions: [suggestion('gradle build', 'task', tool, ['build']), suggestion('gradle test', 'task', tool, ['test'])] };
    },
  }),
  fileDetector('docker', /^(Dockerfile|Containerfile)(\..+)?$/, 'Docker'),
  {
    id: 'compose',
    detect: (context) => {
      const files = COMPOSE_FILES.filter((file) => context.files.includes(file));
      return files.length ? { technologies: ['Docker Compose'], sources: files } : null;
    },
  },
];
