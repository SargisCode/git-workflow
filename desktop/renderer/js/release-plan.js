import { call } from './api.js';
import { h, icon, replace } from './dom.js';
import { plural } from './format.js';
import { dialog, showError, toast } from './ui.js';

const LEVELS = { major: 'a major release: there are breaking changes', minor: 'a minor release: there are new features', patch: 'a patch release: there are only fixes' };

export class ReleasePlanner {
  #app;

  constructor(app) {
    this.#app = app;
  }

  async open(component = null) {
    let plan;
    try {
      plan = await call('releasePlan', { component });
    } catch (error) {
      return showError(error);
    }
    const version = h('input', { type: 'text', value: plan.next ?? '', placeholder: plan.component ? `${plan.component}@v1.0.0` : 'v1.0.0', spellcheck: 'false', autocomplete: 'off' });
    const notes = h('textarea', { rows: 10, class: 'mono release-notes', spellcheck: 'false', value: plan.notes });
    const changelog = h('input', { type: 'checkbox', checked: plan.changelog.exists });
    const packageJson = h('input', { type: 'checkbox', checked: false, disabled: !plan.packageJson });
    const tag = h('input', { type: 'checkbox', checked: true });
    const push = h('input', { type: 'checkbox', checked: false });
    const github = h('input', { type: 'checkbox', checked: false, disabled: !plan.github });
    const summary = h('div', { class: 'release-summary' });
    const componentSelect = plan.components.length
      ? h('select', { 'aria-label': 'What to release' }, h('option', { value: '' }, 'Whole repository'), plan.components.map((name) => h('option', { value: name, selected: name === plan.component }, `Component: ${name}`)))
      : null;
    let finish = () => {};
    componentSelect?.addEventListener('change', () => (finish(null), this.open(componentSelect.value || null)));
    const draw = () => {
      github.disabled = !plan.github || !push.checked || !tag.checked;
      if (github.disabled) github.checked = false;
      push.disabled = !tag.checked && !changelog.checked && !packageJson.checked;
      const steps = [
        changelog.checked ? `Add the notes to the top of CHANGELOG.md${plan.changelog.exists ? '' : ' (new file)'}` : null,
        packageJson.checked && plan.packageJson ? `Set "version" in ${plan.packageJson.path} from ${plan.packageJson.version} to ${version.value.trim().replace(/^.*@/, '').replace(/^v/, '')}` : null,
        changelog.checked || packageJson.checked ? `Commit ${changelog.checked && packageJson.checked ? 'both files' : 'it'} on ${plan.branch ?? 'HEAD'} as “chore(release): ${version.value.trim()}” (other staged changes stay staged)` : null,
        tag.checked ? `Create the annotated tag ${version.value.trim()} with these notes` : null,
        push.checked ? `Push ${changelog.checked || packageJson.checked ? `${plan.branch} and ` : ''}${tag.checked ? 'the tag' : ''}` : null,
        github.checked ? 'Create a draft GitHub release from the tag (you publish it on GitHub)' : null,
      ].filter(Boolean);
      replace(summary, h('strong', {}, 'What happens'), steps.length ? h('ol', {}, steps.map((step) => h('li', {}, step))) : h('div', { class: 'muted' }, 'Nothing is selected.'));
    };
    for (const input of [changelog, packageJson, tag, push, github]) input.addEventListener('change', draw);
    version.addEventListener('input', draw);
    draw();
    const reason = plan.level
      ? `Suggested: ${LEVELS[plan.level]}${plan.preStable && plan.level === 'minor' && plan.reasons.some((entry) => /!:|BREAKING/.test(entry.subject)) ? ' (below 1.0.0, breaking changes bump the minor version)' : ''}.`
      : plan.commits.length
        ? 'No feature, fix or breaking change since the last release, so no new version is needed. You can still enter one.'
        : 'There are no commits since the last release.';
    const request = await dialog({
      title: plan.component ? `Prepare a release of ${plan.component}` : 'Prepare a release',
      description: `${plan.current ? `Last release: ${plan.current}. ` : 'No release yet. '}${plural(plan.commits.length, 'commit')} since then. Nothing is changed until you click Release.`,
      size: 'xl',
      initialFocus: version,
      bind: (done) => (finish = done),
      body: [
        componentSelect ? h('label', { class: 'field' }, 'Release', componentSelect) : null,
        h(
          'div',
          { class: 'release-head' },
          h('label', { class: 'field release-version' }, 'New version', version),
          h('div', { class: 'release-reason' }, icon(plan.level ? 'arrowUp' : 'info'), h('div', {}, h('div', {}, reason), plan.reasons.length ? h('div', { class: 'muted' }, `Because of ${plan.reasons.slice(0, 3).map((entry) => `${entry.short} “${entry.subject}”`).join(', ')}${plan.reasons.length > 3 ? ` and ${plan.reasons.length - 3} more` : ''}.`) : null)),
        ),
        h('label', { class: 'field' }, 'Release notes', notes),
        h(
          'div',
          { class: 'release-options' },
          h('label', { class: 'check' }, changelog, plan.changelog.exists ? 'Add them to CHANGELOG.md' : 'Start a CHANGELOG.md with them'),
          h('label', { class: 'check' }, packageJson, plan.packageJson ? `Update the version in ${plan.packageJson.path} (now ${plan.packageJson.version})` : 'Update package.json (none found)'),
          h('label', { class: 'check' }, tag, 'Create the tag'),
          h('label', { class: 'check' }, push, 'Push to the remote'),
          h('label', { class: 'check' }, github, plan.github ? 'Create a draft GitHub release' : 'Create a GitHub release (the remote is not on GitHub)'),
        ),
        summary,
      ],
      actions: [
        { label: 'Cancel', value: () => null },
        {
          label: 'Release',
          primary: true,
          disabled: () => !version.value.trim() || !notes.value.trim() || (!tag.checked && !changelog.checked && !packageJson.checked),
          value: () => ({ component: plan.component, version: version.value.trim(), notes: notes.value, changelog: changelog.checked, packageJson: packageJson.checked, tag: tag.checked, push: push.checked && !push.disabled, github: github.checked }),
        },
      ],
    });
    if (!request) return;
    const { github: wantsRelease, ...apply } = request;
    let result = null;
    const ok = await this.#app.act(async () => (result = await call('releaseApply', apply)), 'Released.');
    if (!ok || !wantsRelease || !result?.pushed) return;
    try {
      await call('hosting.call', { action: 'createRelease', args: { tag: request.version, target: result.branch ?? plan.branch, name: request.version, body: request.notes, draft: true } });
      toast('success', `Draft release ${request.version} created on GitHub`, { detail: 'Open GitHub → Releases to review and publish it.' });
    } catch (error) {
      showError(error);
    }
  }
}
