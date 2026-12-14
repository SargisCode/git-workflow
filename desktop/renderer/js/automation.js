import { call } from './api.js';
import { button, h, icon, replace } from './dom.js';
import { plural } from './format.js';
import { confirm, dialog, popover, showError, toast } from './ui.js';

const TABS = [['commands', 'Commands'], ['checks', 'Checks'], ['workflows', 'Workflows'], ['templates', 'Templates']];
const STAGES = { 'pre-commit': 'Before commits', 'pre-push': 'Before pushes' };
const CHECK_KINDS = { command: 'Run a command', 'protected-branch': 'Protected branches', 'max-file-size': 'File size limit', 'forbidden-text': 'Forbidden text' };
const STEP_LABELS = { fetch: 'Fetch', pull: 'Pull (fast-forward only)', push: 'Push (after pre-push checks)' };
const RESULT_TONES = { passed: 'green', warning: 'amber', failed: 'red', ok: 'green', skipped: 'amber', waiting: '', running: 'accent', stopped: '' };
const RESULT_LABELS = { passed: 'Passed', warning: 'Warning', failed: 'Failed', ok: 'Done', skipped: 'Skipped', waiting: 'Waiting', running: 'Running…', stopped: 'Not run' };

const field = (label, control, note = null) => h('label', { class: 'field' }, label, control, note ? h('span', { class: 'field-note' }, note) : null);
const output = (text) => (text ? h('pre', { class: 'diag-output' }, text) : null);

export class Automation {
  #app;

  constructor(app) {
    this.#app = app;
  }

  async #load() {
    try {
      return await call('automation');
    } catch (error) {
      showError(error);
      return null;
    }
  }

  async #save(kind, item) {
    try {
      const result = await call('automationSave', { kind, item });
      toast('success', result.lines?.[0]?.text ?? 'Saved.');
      return result.item;
    } catch (error) {
      showError(error);
      return null;
    }
  }

  async #remove(kind, item) {
    const ok = await confirm({ title: `Delete “${item.name}”?`, description: 'Only the saved definition is deleted; nothing in the repository changes.', confirmLabel: 'Delete', danger: true });
    if (!ok) return false;
    try {
      await call('automationRemove', { kind, id: item.id });
      return true;
    } catch (error) {
      showError(error);
      return false;
    }
  }

  async open(tab = 'commands') {
    let config = await this.#load();
    if (!config) return;
    let current = tab;
    const tabs = h('div', { class: 'segmented' });
    const body = h('div', { class: 'tool-stack' });
    const reload = async () => {
      config = (await this.#load()) ?? config;
      draw();
    };
    const draw = () => {
      replace(tabs, TABS.map(([key, label]) => h('button', { type: 'button', class: current === key ? 'active' : '', onClick: () => ((current = key), draw()) }, label)));
      replace(body, current === 'commands' ? this.#commands(config, reload) : current === 'checks' ? this.#checks(config, reload) : current === 'workflows' ? this.#workflows(config, reload) : this.#templates(config, reload));
    };
    draw();
    await dialog({
      title: 'Automation',
      description: `Commands, checks, workflows and commit templates for this repository. Saved in ${config.file}; templates are shared by all repositories.`,
      size: 'xl',
      body: [tabs, body],
      actions: [{ label: 'Close', primary: true, value: () => true }],
      initialFocus: null,
    });
  }

  #commands(config, reload) {
    return [
      h('div', { class: 'config-toolbar' }, button('New command…', { small: true, iconName: 'plus', onClick: () => this.#editCommand(config).then((saved) => saved && reload()) })),
      h(
        'div',
        { class: 'tool-list' },
        config.commands.length
          ? config.commands.map((command) =>
              h(
                'div',
                { class: 'tool-row' },
                h('div', { class: 'list-main' }, h('span', { class: 'list-title' }, command.name), h('span', { class: 'list-meta' }, command.shell ? h('span', { class: 'tag red', title: config.shellWarning }, 'shell') : h('span', { class: 'tag' }, 'no shell'), h('span', { class: 'mono' }, command.display), command.directory ? h('span', { class: 'muted' }, `in ${command.directory}`) : null)),
                h('div', { class: 'tool-actions' }, button('Run', { small: true, iconName: 'sparkle', onClick: () => this.runCommand(command) }), button('Edit…', { small: true, kind: 'ghost', onClick: () => this.#editCommand(config, command).then((saved) => saved && reload()) }), button('', { small: true, kind: 'ghost danger', iconName: 'trash', title: 'Delete', onClick: () => this.#remove('command', command).then((removed) => removed && reload()) })),
              ),
            )
          : h('div', { class: 'field-note' }, icon('info'), 'No commands yet. A command is a program with its arguments, for example: npm test, or ./scripts/lint.sh.'),
      ),
    ];
  }

  async #editCommand(config, command = null) {
    const name = h('input', { type: 'text', value: command?.name ?? '', placeholder: 'Unit tests' });
    const line = h('input', { type: 'text', value: command ? command.display : '', placeholder: 'npm test', spellcheck: 'false', class: 'mono' });
    const directory = h('input', { type: 'text', value: command?.directory ?? '', placeholder: 'the repository root', spellcheck: 'false' });
    const timeout = h('input', { type: 'number', min: 1, max: 3600, value: command?.timeoutSeconds ?? 600 });
    const shell = h('input', { type: 'checkbox', checked: Boolean(command?.shell) });
    const warning = h('div', { class: 'banner error' }, icon('alert'), h('span', { class: 'grow' }, `${config.shellWarning} Without it, the command runs directly with its arguments, so text like ; | && $( ) is passed on literally and cannot start other programs.`));
    const paint = () => (warning.hidden = !shell.checked);
    shell.addEventListener('change', paint);
    paint();
    const result = await dialog({
      title: command ? `Edit “${command.name}”` : 'New command',
      description: 'Runs in this repository. Quote arguments that contain spaces. Windows batch files (.cmd, .bat, such as npm) can only run through the shell.',
      wide: true,
      body: [field('Name', name), field('Command', line), h('label', { class: 'check-row' }, shell, h('span', {}, 'Run through the shell')), warning, field('Folder', directory, 'Inside the repository, for example web or packages/api.'), field('Time limit (seconds)', timeout)],
      actions: [
        { label: 'Cancel', value: () => null },
        { label: 'Save', primary: true, disabled: () => !name.value.trim() || !line.value.trim(), value: () => ({ id: command?.id, name: name.value, line: line.value, shell: shell.checked, directory: directory.value, timeoutSeconds: Number(timeout.value) }) },
      ],
    });
    if (!result) return null;
    if (result.shell && !command?.shell && !(await confirm({ title: 'Save a shell command?', description: config.shellWarning, confirmLabel: 'Save shell command', danger: true }))) return null;
    return this.#save('command', result);
  }

  async runCommand(command) {
    const ok = await confirm({
      title: `Run “${command.name}”?`,
      description: `${command.shell ? 'Through the shell' : 'Without a shell'}: ${command.display}${command.directory ? ` (in ${command.directory})` : ''}. ${command.mayModify ? command.reason : ''} It may change files in the repository.`,
      confirmLabel: 'Run',
      danger: command.shell,
    });
    if (!ok) return;
    let result = null;
    await this.#app.act(async () => {
      result = await call('commandRun', { id: command.id });
    }, `Ran ${command.name}.`);
    if (!result) return;
    await dialog({
      title: `${command.name}: ${result.ok ? 'finished' : `exit code ${result.code}`}`,
      description: `${(result.durationMs / 1000).toFixed(1)} s${result.truncated ? ' · output was cut off at 1 MB' : ''}`,
      size: 'xl',
      body: [h('div', { class: `banner ${result.ok ? 'ok' : 'error'}` }, icon(result.ok ? 'check' : 'alert'), h('span', { class: 'grow' }, result.ok ? 'The command succeeded.' : `The command failed with exit code ${result.code}.`)), output(`${result.stdout}${result.stderr ? `\n${result.stderr}` : ''}`.trim() || '(no output)')],
      actions: [{ label: 'Close', primary: true, value: () => true }],
    });
  }

  #checks(config, reload) {
    const describe = (check) =>
      check.kind === 'command' ? `runs ${config.commands.find((command) => command.id === check.commandId)?.name ?? 'a missing command'}`
      : check.kind === 'protected-branch' ? `blocks ${check.branches.join(', ')}`
      : check.kind === 'max-file-size' ? `files up to ${check.limitKb} KB`
      : `no added line contains “${check.text}”`;
    return [
      h('div', { class: 'config-toolbar' }, button('New check…', { small: true, iconName: 'plus', onClick: () => this.#editCheck(config).then((saved) => saved && reload()) }), button('Run pre-commit checks', { small: true, kind: 'ghost', onClick: () => this.gate('pre-commit', { always: true }) }), button('Run pre-push checks', { small: true, kind: 'ghost', onClick: () => this.gate('pre-push', { always: true }) })),
      h('div', { class: 'field-note' }, icon('info'), 'Checks run in git-workflow before you commit or push from it. Blocking checks stop the commit or push; others only warn. Git hooks still run as usual.'),
      h(
        'div',
        { class: 'tool-list' },
        config.checks.length
          ? config.checks.map((check) =>
              h(
                'div',
                { class: 'tool-row' },
                h('div', { class: 'list-main' }, h('span', { class: 'list-title' }, check.name), h('span', { class: 'list-meta' }, h('span', { class: 'tag accent' }, STAGES[check.stage]), h('span', { class: `tag ${check.blocking ? 'red' : 'amber'}` }, check.blocking ? 'blocks' : 'warns'), check.enabled ? null : h('span', { class: 'tag' }, 'off'), h('span', {}, `${CHECK_KINDS[check.kind]}: ${describe(check)}`))),
                h('div', { class: 'tool-actions' }, button(check.enabled ? 'Turn off' : 'Turn on', { small: true, kind: 'ghost', onClick: () => this.#save('check', { ...check, enabled: !check.enabled }).then((saved) => saved && reload()) }), button('Edit…', { small: true, kind: 'ghost', onClick: () => this.#editCheck(config, check).then((saved) => saved && reload()) }), button('', { small: true, kind: 'ghost danger', iconName: 'trash', title: 'Delete', onClick: () => this.#remove('check', check).then((removed) => removed && reload()) })),
              ),
            )
          : h('div', { class: 'field-note' }, 'No checks yet.'),
      ),
    ];
  }

  async #editCheck(config, check = null) {
    const name = h('input', { type: 'text', value: check?.name ?? '', placeholder: 'No commits to main' });
    const stage = h('select', {}, Object.entries(STAGES).map(([value, label]) => h('option', { value, selected: (check?.stage ?? 'pre-commit') === value }, label)));
    const kind = h('select', {}, Object.entries(CHECK_KINDS).map(([value, label]) => h('option', { value, selected: (check?.kind ?? 'protected-branch') === value }, label)));
    const commandId = h('select', {}, config.commands.length ? config.commands.map((command) => h('option', { value: command.id, selected: check?.commandId === command.id }, command.name)) : h('option', { value: '' }, 'Save a command first'));
    const branches = h('input', { type: 'text', value: check?.branches?.join(', ') ?? 'main', spellcheck: 'false' });
    const limit = h('input', { type: 'number', min: 1, value: check?.limitKb ?? 1024 });
    const textInput = h('input', { type: 'text', value: check?.text ?? '', placeholder: 'console.log', spellcheck: 'false' });
    const blocking = h('input', { type: 'checkbox', checked: check?.blocking !== false });
    const specific = h('div');
    const paint = () =>
      replace(
        specific,
        kind.value === 'command' ? field('Command', commandId, 'The check passes when the command exits with code 0.')
        : kind.value === 'protected-branch' ? field('Branches', branches, 'Separate with commas. * matches anything, as in release/*.')
        : kind.value === 'max-file-size' ? field('Largest file (KB)', limit, 'Checks the staged files, or before a push the files changed in the commits to push.')
        : field('Text', textInput, 'Plain text, matched exactly in added lines.'),
      );
    kind.addEventListener('change', paint);
    paint();
    const result = await dialog({
      title: check ? `Edit “${check.name}”` : 'New check',
      wide: true,
      body: [field('Name', name), field('When', stage), field('Kind', kind), specific, h('label', { class: 'check-row' }, blocking, h('span', {}, 'Block the commit or push when it fails (otherwise only warn)'))],
      actions: [
        { label: 'Cancel', value: () => null },
        { label: 'Save', primary: true, disabled: () => !name.value.trim(), value: () => ({ id: check?.id, enabled: check?.enabled ?? true, name: name.value, stage: stage.value, kind: kind.value, commandId: commandId.value, branches: branches.value, limitKb: Number(limit.value), text: textInput.value, blocking: blocking.checked }) },
      ],
    });
    return result ? this.#save('check', result) : null;
  }

  async gate(stage, { always = false } = {}) {
    let result = null;
    try {
      result = await call('checksRun', { stage });
    } catch (error) {
      showError(error);
      return false;
    }
    if (!result.results.length) {
      if (always) toast('info', `No ${stage} checks are turned on.`);
      return true;
    }
    if (!always && !result.blocked && !result.warnings) return true;
    const verb = stage === 'pre-commit' ? 'Commit' : 'Push';
    const answer = await dialog({
      title: always ? `Checks ${STAGES[stage].toLowerCase()}` : result.blocked ? `${verb} blocked by checks` : `${verb} with warnings?`,
      description: result.blocked ? `${always ? `A ${stage === 'pre-commit' ? 'commit' : 'push'} would be blocked. ` : ''}Fix what the failed checks report, or change the checks in Repository → Automation.` : result.warnings ? 'Some checks that only warn did not pass.' : 'All checks passed.',
      size: 'xl',
      body: h('div', { class: 'tool-list' }, result.results.map((entry) => h('div', { class: 'tool-row' }, h('div', { class: 'list-main' }, h('span', { class: 'list-title' }, entry.name), h('span', { class: 'list-meta' }, h('span', { class: `tag ${RESULT_TONES[entry.status]}` }, RESULT_LABELS[entry.status]), h('span', {}, entry.message)), output(entry.output))))),
      actions: result.blocked || always ? [{ label: 'Close', primary: true, value: () => false }] : [{ label: 'Cancel', value: () => false }, { label: `${verb} anyway`, primary: true, value: () => true }],
    });
    return !always && !result.blocked && answer === true;
  }

  #workflows(config, reload) {
    return [
      h('div', { class: 'config-toolbar' }, button('New workflow…', { small: true, iconName: 'plus', onClick: () => this.#editWorkflow(config).then((saved) => saved && reload()) })),
      h(
        'div',
        { class: 'tool-list' },
        config.workflows.length
          ? config.workflows.map((flow) =>
              h(
                'div',
                { class: 'tool-row' },
                h('div', { class: 'list-main' }, h('span', { class: 'list-title' }, flow.name), h('span', { class: 'list-meta' }, flow.steps.map((step, index) => h('span', { class: 'tag' }, `${index + 1}. ${this.#stepLabel(step, config)}`)), flow.continueOnFailure ? h('span', { class: 'muted' }, 'continues after failures') : null)),
                h('div', { class: 'tool-actions' }, button('Run', { small: true, iconName: 'sparkle', onClick: () => this.runWorkflow(flow, config) }), button('Edit…', { small: true, kind: 'ghost', onClick: () => this.#editWorkflow(config, flow).then((saved) => saved && reload()) }), button('', { small: true, kind: 'ghost danger', iconName: 'trash', title: 'Delete', onClick: () => this.#remove('workflow', flow).then((removed) => removed && reload()) })),
              ),
            )
          : h('div', { class: 'field-note' }, 'No workflows yet. A workflow runs steps in order, for example: run the tests, run the pre-push checks, then push.'),
      ),
    ];
  }

  #stepLabel(step, config) {
    if (step.kind === 'command') return config.commands.find((command) => command.id === step.commandId)?.name ?? 'missing command';
    if (step.kind === 'checks') return step.stage === 'pre-commit' ? 'Pre-commit checks' : 'Pre-push checks';
    return STEP_LABELS[step.kind];
  }

  async #editWorkflow(config, flow = null) {
    const name = h('input', { type: 'text', value: flow?.name ?? '', placeholder: 'Test and push' });
    const steps = (flow?.steps ?? []).map((step) => ({ ...step }));
    const keepGoing = h('input', { type: 'checkbox', checked: Boolean(flow?.continueOnFailure) });
    const list = h('div', { class: 'tool-list short' });
    const choices = [...config.commands.map((command) => [`command:${command.id}`, `Command: ${command.name}`]), ['checks:pre-commit', 'Pre-commit checks'], ['checks:pre-push', 'Pre-push checks'], ['fetch', STEP_LABELS.fetch], ['pull', STEP_LABELS.pull], ['push', STEP_LABELS.push]];
    const picker = h('select', {}, choices.map(([value, label]) => h('option', { value }, label)));
    const paint = () => {
      replace(
        list,
        steps.length
          ? steps.map((step, index) =>
              h('div', { class: 'tool-row' }, h('span', { class: 'grow' }, `${index + 1}. ${this.#stepLabel(step, config)}`), h('div', { class: 'tool-actions' }, button('↑', { small: true, kind: 'ghost', disabled: index === 0, onClick: () => (steps.splice(index - 1, 0, ...steps.splice(index, 1)), paint()) }), button('↓', { small: true, kind: 'ghost', disabled: index === steps.length - 1, onClick: () => (steps.splice(index + 1, 0, ...steps.splice(index, 1)), paint()) }), button('', { small: true, kind: 'ghost danger', iconName: 'close', title: 'Remove step', onClick: () => (steps.splice(index, 1), paint()) }))),
            )
          : h('div', { class: 'field-note' }, 'No steps yet.'),
      );
      list.dispatchEvent(new Event('input', { bubbles: true }));
    };
    paint();
    const add = () => {
      const [kind, value] = picker.value.split(':');
      steps.push(kind === 'command' ? { kind, commandId: value } : kind === 'checks' ? { kind, stage: value } : { kind });
      paint();
    };
    const result = await dialog({
      title: flow ? `Edit “${flow.name}”` : 'New workflow',
      wide: true,
      body: [field('Name', name), h('div', { class: 'config-toolbar' }, picker, button('Add step', { small: true, iconName: 'plus', onClick: add })), list, h('label', { class: 'check-row' }, keepGoing, h('span', {}, 'Keep going after a step fails (otherwise the workflow stops there)'))],
      actions: [
        { label: 'Cancel', value: () => null },
        { label: 'Save', primary: true, disabled: () => !name.value.trim() || !steps.length, value: () => ({ id: flow?.id, name: name.value, steps, continueOnFailure: keepGoing.checked }) },
      ],
    });
    return result ? this.#save('workflow', result) : null;
  }

  async runWorkflow(flow, config) {
    const ok = await confirm({
      title: `Run “${flow.name}”?`,
      description: `Steps, in order: ${flow.steps.map((step, index) => `${index + 1}. ${this.#stepLabel(step, config)}`).join('; ')}. Commands may change files; pull and push change the branch and the remote. Steps are not undone if a later one fails.`,
      confirmLabel: 'Run workflow',
    });
    if (!ok) return;
    const state = flow.steps.map(() => ({ status: 'waiting', message: '', output: null }));
    let stopped = false;
    let running = true;
    const list = h('div', { class: 'tool-list' });
    const summary = h('div', { class: 'field-note' }, 'Running…');
    const paint = () => {
      replace(list, flow.steps.map((step, index) => h('div', { class: 'tool-row' }, h('div', { class: 'list-main' }, h('span', { class: 'list-title' }, `${index + 1}. ${this.#stepLabel(step, config)}`), h('span', { class: 'list-meta' }, h('span', { class: `tag ${RESULT_TONES[state[index].status]}` }, RESULT_LABELS[state[index].status]), state[index].message ? h('span', {}, state[index].message) : null), output(state[index].output)))));
      list.dispatchEvent(new Event('input', { bubbles: true }));
    };
    paint();
    const finished = dialog({
      title: flow.name,
      size: 'xl',
      body: [summary, list],
      actions: [
        { label: 'Stop after this step', disabled: () => !running || stopped, value: () => ((stopped = true), paint(), undefined) },
        { label: 'Close', primary: true, value: () => true },
      ],
      initialFocus: null,
    }).then(() => (stopped = true));
    let failed = false;
    for (let index = 0; index < flow.steps.length; index += 1) {
      if (stopped || (failed && !flow.continueOnFailure)) {
        state[index].status = failed && !stopped ? 'skipped' : 'stopped';
        if (failed && !stopped) state[index].message = 'An earlier step failed.';
        continue;
      }
      state[index].status = 'running';
      paint();
      try {
        const result = await call('workflowStep', { id: flow.id, index });
        Object.assign(state[index], { status: result.status, message: result.message, output: result.output || null });
        if (result.status === 'failed') failed = true;
      } catch (error) {
        Object.assign(state[index], { status: 'failed', message: error.message });
        failed = true;
      }
      paint();
    }
    running = false;
    const done = state.filter((entry) => entry.status === 'ok').length;
    summary.textContent = failed ? `Finished with failures: ${done} of ${plural(flow.steps.length, 'step')} done.` : stopped && done < flow.steps.length ? `Stopped: ${done} of ${plural(flow.steps.length, 'step')} done.` : `All ${plural(flow.steps.length, 'step')} done.`;
    summary.className = `banner ${failed ? 'error' : 'ok'}`;
    paint();
    await this.#app.refresh();
    await finished;
  }

  #templates(config, reload) {
    return [
      h('div', { class: 'config-toolbar' }, button('New template…', { small: true, iconName: 'plus', onClick: () => this.#editTemplate().then((saved) => saved && reload()) })),
      h('div', { class: 'field-note' }, icon('info'), 'Templates fill in the commit form. {branch} becomes the branch name and {ticket} a ticket found in it, such as ABC-123 in feature/ABC-123-login. Pick one with “Template” above the commit message.'),
      config.gitTemplate ? h('div', { class: 'field-note' }, icon('info'), `Git’s commit.template (${config.gitTemplate.path}) is offered too${config.gitTemplate.error ? `, but cannot be used: ${config.gitTemplate.error}` : '.'}`) : null,
      h(
        'div',
        { class: 'tool-list' },
        config.templates.length
          ? config.templates.map((template) =>
              h(
                'div',
                { class: 'tool-row' },
                h('div', { class: 'list-main' }, h('span', { class: 'list-title' }, template.name), h('span', { class: 'list-meta mono' }, `${template.type || '…'}${template.scope ? `(${template.scope})` : ''}: ${template.description || '…'}`)),
                h('div', { class: 'tool-actions' }, button('Edit…', { small: true, kind: 'ghost', onClick: () => this.#editTemplate(template).then((saved) => saved && reload()) }), button('', { small: true, kind: 'ghost danger', iconName: 'trash', title: 'Delete', onClick: () => this.#remove('template', template).then((removed) => removed && reload()) })),
              ),
            )
          : h('div', { class: 'field-note' }, 'No templates yet.'),
      ),
    ];
  }

  async #editTemplate(template = null) {
    const inputs = {
      name: h('input', { type: 'text', value: template?.name ?? '', placeholder: 'Bug fix' }),
      type: h('input', { type: 'text', value: template?.type ?? '', placeholder: 'fix', spellcheck: 'false' }),
      scope: h('input', { type: 'text', value: template?.scope ?? '', placeholder: 'optional', spellcheck: 'false' }),
      description: h('input', { type: 'text', value: template?.description ?? '', placeholder: '{ticket}: ' }),
      body: h('textarea', { rows: 4, placeholder: 'Cause:\n\nFix:' }, template?.body ?? ''),
      footer: h('input', { type: 'text', value: template?.footer ?? '', placeholder: 'Refs: {ticket}' }),
    };
    const result = await dialog({
      title: template ? `Edit “${template.name}”` : 'New template',
      wide: true,
      body: [field('Name', inputs.name), field('Type', inputs.type), field('Scope', inputs.scope), field('Summary', inputs.description), field('Description', inputs.body), field('References', inputs.footer)],
      actions: [
        { label: 'Cancel', value: () => null },
        { label: 'Save', primary: true, disabled: () => !inputs.name.value.trim(), value: () => ({ id: template?.id, ...Object.fromEntries(Object.entries(inputs).map(([key, input]) => [key, input.value])) }) },
      ],
    });
    return result ? this.#save('template', result) : null;
  }

  async pickTemplate(anchor, apply) {
    const config = await this.#load();
    if (!config) return;
    popover(anchor, (node, close) => {
      const item = (label, onClick) => h('button', { type: 'button', class: 'popover-item', onClick: () => (close(), onClick()) }, h('span', { class: 'grow' }, label));
      node.append(
        h(
          'div',
          { class: 'popover-list' },
          config.templates.map((template) =>
            item(template.name, async () => {
              try {
                apply(await call('templateFill', { id: template.id }));
              } catch (error) {
                showError(error);
              }
            }),
          ),
          config.gitTemplate?.text ? item('Git commit.template', () => apply({ body: config.gitTemplate.text })) : null,
          config.templates.length || config.gitTemplate?.text ? null : h('div', { class: 'popover-label' }, 'No templates yet'),
          item('Manage templates…', () => this.open('templates')),
        ),
      );
    });
  }
}
