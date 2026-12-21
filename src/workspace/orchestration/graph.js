export function findCycle(nodes, edges) {
  const next = new Map(nodes.map((node) => [node, []]));
  for (const { source, target } of edges) next.get(source)?.push(target);
  const state = new Map();
  const trail = [];
  const visit = (node) => {
    state.set(node, 'open');
    trail.push(node);
    for (const target of next.get(node) ?? []) {
      if (state.get(target) === 'open') return [...trail.slice(trail.indexOf(target)), target];
      if (!state.has(target)) {
        const cycle = visit(target);
        if (cycle) return cycle;
      }
    }
    trail.pop();
    state.set(node, 'done');
    return null;
  };
  for (const node of nodes) {
    if (state.has(node)) continue;
    const cycle = visit(node);
    if (cycle) return cycle;
  }
  return null;
}

export function layers(nodes, edges) {
  const waiting = new Map(nodes.map((node) => [node, new Set()]));
  for (const { source, target } of edges) if (waiting.has(source)) waiting.get(target)?.add(source);
  const result = [];
  while (waiting.size) {
    const ready = [...waiting].filter(([, sources]) => sources.size === 0).map(([node]) => node);
    if (!ready.length) throw new Error('The graph has a cycle.');
    result.push(ready);
    for (const node of ready) waiting.delete(node);
    for (const sources of waiting.values()) for (const node of ready) sources.delete(node);
  }
  return result;
}

export function withPrerequisites(selected, edges) {
  const result = new Set(selected);
  const queue = [...selected];
  while (queue.length) {
    const node = queue.pop();
    for (const { source, target } of edges) {
      if (target === node && !result.has(source)) {
        result.add(source);
        queue.push(source);
      }
    }
  }
  return result;
}
