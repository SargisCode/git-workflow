import { call } from './api.js';
import { h, icon } from './dom.js';
import { plural } from './format.js';
import { confirm, dialog, showError, toast } from './ui.js';

function moveTag(step) {
  if (step.reason === 'merged') return h('span', { class: 'tag blue' }, `${step.parent} was merged · moves onto ${step.onto}`);
  if (step.reason === 'deleted') return h('span', { class: 'tag blue' }, `${step.parent} was deleted · moves onto ${step.onto}`);
  if (step.follows) return h('span', { class: 'tag' }, `follows ${step.follows}`);
  return h('span', { class: 'tag' }, `onto ${step.onto}`);
}

function conflictTag(step) {
  if (!step.conflicts?.length) return null;
  const more = step.conflicts.length > 3 ? '…' : '';
  return h('span', { class: 'tag red', title: step.conflicts.join('\n') }, `likely conflicts: ${step.conflicts.slice(0, 3).join(', ')}${more}`);
}

function stepTags(step) {
  if (step.blocked) return [h('span', { class: 'tag red' }, step.blocked)];
  if (step.upToDate) return [h('span', { class: 'tag green' }, 'up to date')];
  return [moveTag(step), h('span', { class: 'muted' }, plural(step.commits, 'commit')), conflictTag(step), step.needsForce ? h('span', { class: 'tag amber' }, 'needs force push') : null];
}

export class StackActions {
  #app;

  constructor(app) {
    this.#app = app;
  }

  memberOf(name) {
    return this.#app.stacks.find((entry) => entry.branch === name) ?? null;
  }

  inStack(name) {
    return Boolean(this.memberOf(name)) || this.#app.stacks.some((entry) => entry.parent === name && this.memberOf(name));
  }

  childrenOf(name) {
    return this.#app.stacks.filter((entry) => entry.parent === name).map((entry) => entry.branch);
  }

  async setParent(branch) {
    const member = this.memberOf(branch);
    const others = this.#app.branches.local.map((entry) => entry.name).filter((name) => name !== branch);
    const select = h('select', {}, h('option', { value: '' }, 'Not stacked'), others.map((name) => h('option', { value: name, selected: member?.parent === name }, name)));
    const parent = await dialog({
      title: `Stack “${branch}” on another branch`,
      description: `Restack then keeps ${branch} on top of the chosen branch: when that branch gets new commits, or is merged, ${branch} is rebased onto it in one step. This is saved in this repository's Git settings (branch.${branch}.gwParent).`,
      initialFocus: select,
      body: [h('label', { class: 'field' }, 'Stacked on', select)],
      actions: [
        { label: 'Cancel', value: () => null },
        { label: 'Save', primary: true, value: () => ({ parent: select.value || null }) },
      ],
    });
    if (!parent) return false;
    if ((parent.parent ?? null) === (member?.parent ?? null)) return false;
    return this.#app.act(() => call('stackSet', { branch, parent: parent.parent }), parent.parent ? 'Stacked.' : 'Removed from the stack.');
  }

  async restack(branch = null) {
    let plan;
    try {
      plan = await call('stackPlan', { branch });
    } catch (error) {
      return showError(error);
    }
    const moving = plan.steps.filter((step) => !step.upToDate);
    if (!moving.length) return toast('success', 'The stack is already up to date', { detail: plan.steps.map((step) => step.branch).join(' → ') });
    const blocked = plan.steps.find((step) => step.blocked);
    const conflicting = moving.filter((step) => step.conflicts?.length);
    const ok = await dialog({
      title: `Restack ${plural(moving.length, 'branch', 'branches')}?`,
      description: 'Each branch is rebased onto its parent, bottom first. A backup branch is kept for each one, and your uncommitted work is saved first if snapshots are on.',
      wide: true,
      body: this.#planBody(plan, blocked, conflicting),
      actions: [
        { label: 'Cancel', value: () => null },
        { label: 'Restack', primary: true, disabled: () => Boolean(blocked), value: () => true },
      ],
    });
    if (!ok) return;
    let result = null;
    const done = await this.#app.act(async () => (result = await call('stackRestack', { branch: plan.branch })), 'Restacked.');
    if (result?.stopped) {
      await this.#app.show('changes');
      return;
    }
    if (!done || !result?.moved?.length) return;
    const published = result.moved.filter((entry) => entry.published).map((entry) => entry.branch);
    if (published.length) await this.#offerPush(published);
    await this.#offerRetarget(plan.steps.map((step) => step.branch));
  }

  #planBody(plan, blocked, conflicting) {
    const rows = plan.steps.map((step) => {
      const tags = stepTags(step);
      return h('div', { class: 'stack-step' }, icon(step.upToDate ? 'check' : 'branch'), h('span', { class: 'branch-name' }, step.branch), h('span', { class: 'stack-tags' }, tags));
    });
    return h(
      'div',
      { class: 'stack-plan' },
      rows,
      conflicting.length ? h('div', { class: 'field-note' }, icon('alert'), 'Where conflicts are likely, restacking stops at that branch. Resolve them in Changes, continue, then restack again for the rest.') : null,
      blocked ? h('div', { class: 'banner error' }, icon('alert'), h('span', { class: 'grow' }, `${blocked.branch}: ${blocked.blocked}`)) : null,
    );
  }

  async #offerPush(branches) {
    const ok = await confirm({
      title: `Force push ${plural(branches.length, 'branch', 'branches')}?`,
      description: `${branches.join(', ')} ${branches.length === 1 ? 'was' : 'were'} already pushed and now ${branches.length === 1 ? 'has' : 'have'} new commit IDs. Each is pushed with --force-with-lease, which is refused for a branch if someone pushed to it since your last fetch.`,
      confirmLabel: 'Force push',
    });
    if (ok) await this.#app.act(() => call('stackPush', { branches }), 'Pushed.');
  }

  async #offerRetarget(branches) {
    let info;
    try {
      info = await call('hosting.info');
    } catch {
      return;
    }
    if (!info?.linked || !info.target?.supported) return;
    let pulls;
    try {
      pulls = await call('hosting.call', { action: 'pulls', args: { state: 'open' } });
    } catch {
      return;
    }
    await this.#app.refresh();
    const wrong = pulls
      .map((pull) => ({ pull, member: branches.includes(pull.head) ? this.memberOf(pull.head) : null }))
      .filter(({ pull, member }) => member && pull.base !== member.parent && this.#app.branches.remote.some((entry) => entry.name.endsWith(`/${member.parent}`)));
    if (!wrong.length) return;
    const ok = await dialog({
      title: `Update ${plural(wrong.length, 'pull request')} on GitHub?`,
      description: 'Their base branch no longer matches the stack, so GitHub would show the wrong changes in them.',
      body: h('div', { class: 'stack-plan' }, wrong.map(({ pull, member }) => h('div', { class: 'stack-step' }, icon('pull'), h('span', { class: 'grow' }, `#${pull.number} ${pull.title}`), h('span', { class: 'tag' }, `${pull.base} → ${member.parent}`)))),
      actions: [
        { label: 'Not now', value: () => null },
        { label: 'Change the base', primary: true, value: () => true },
      ],
    });
    if (!ok) return;
    for (const { pull, member } of wrong) {
      try {
        await call('hosting.call', { action: 'updatePullBase', args: { number: pull.number, base: member.parent } });
        toast('success', `#${pull.number} now targets ${member.parent}`);
      } catch (error) {
        showError(error);
      }
    }
  }
}

export function stackSummary(app, name) {
  const member = app.stackActions.memberOf(name);
  const children = app.stackActions.childrenOf(name);
  if (!member && !children.length) return null;
  return h(
    'span',
    { class: 'stack-summary' },
    member ? h('span', { class: 'tag violet', title: `Stacked on ${member.parent}` }, `stacked on ${member.parent}`) : null,
    children.length ? h('span', { class: 'tag violet', title: children.join(', ') }, `${plural(children.length, 'branch', 'branches')} on top`) : null,
  );
}
