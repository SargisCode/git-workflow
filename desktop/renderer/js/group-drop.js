const GROUP = 'application/x-git-workflow-group';
const REPOSITORY = 'application/x-git-workflow-repository';
const MARKS = ['drop-before', 'drop-after', 'drop-into'];

function receive(app, event, group) {
  try {
    const repository = JSON.parse(event.dataTransfer.getData(REPOSITORY) || 'null');
    if (repository?.group && repository.path && repository.group !== group.name) void app.moveRepository(repository.group, group.name, repository.path, { keep: event.altKey });
  } catch {}
}

function reorder(app, name, to) {
  const from = app.groups.findIndex((entry) => entry.name === name);
  const target = from < to ? to - 1 : to;
  if (from !== -1 && from !== target) void app.moveGroup(name, target);
}

export function groupTarget(app, node, group) {
  node.classList.add('group-target');
  node.draggable = true;
  const clear = () => {
    for (const other of document.querySelectorAll('.group-target')) other.classList.remove(...MARKS);
  };
  const isAfter = (event) => {
    const box = node.getBoundingClientRect();
    return event.clientX > box.left + box.width / 2;
  };
  const mark = (event, effect, name) => {
    event.preventDefault();
    event.dataTransfer.dropEffect = effect;
    clear();
    node.classList.add(name);
  };
  node.addEventListener('dragstart', (event) => {
    event.dataTransfer.setData(GROUP, group.name);
    event.dataTransfer.effectAllowed = 'move';
    node.classList.add('dragging');
  });
  node.addEventListener('dragend', () => {
    node.classList.remove('dragging');
    clear();
  });
  node.addEventListener('dragover', (event) => {
    const { types } = event.dataTransfer;
    if (types.includes(GROUP)) mark(event, 'move', isAfter(event) ? 'drop-after' : 'drop-before');
    else if (types.includes(REPOSITORY)) mark(event, event.altKey ? 'copy' : 'move', 'drop-into');
  });
  node.addEventListener('dragleave', () => node.classList.remove(...MARKS));
  node.addEventListener('drop', (event) => {
    event.preventDefault();
    clear();
    const moving = event.dataTransfer.getData(GROUP);
    const index = app.groups.findIndex((entry) => entry.name === group.name);
    if (moving) reorder(app, moving, index + (isAfter(event) ? 1 : 0));
    else receive(app, event, group);
  });
  return node;
}

export function draggableRepository(node, group, path) {
  node.draggable = true;
  node.addEventListener('dragstart', (event) => {
    event.dataTransfer.setData(REPOSITORY, JSON.stringify({ group, path }));
    event.dataTransfer.effectAllowed = 'copyMove';
    document.body.classList.add('dragging-repository');
  });
  node.addEventListener('dragend', () => document.body.classList.remove('dragging-repository'));
  return node;
}
