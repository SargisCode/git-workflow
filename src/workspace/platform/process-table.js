export function descendants(table, rootPid, { groups = true } = {}) {
  const children = new Map();
  for (const entry of table.values()) {
    if (!children.has(entry.ppid)) children.set(entry.ppid, []);
    children.get(entry.ppid).push(entry.pid);
  }
  const found = new Set();
  const queue = [rootPid];
  if (groups) for (const entry of table.values()) if (entry.pgid === rootPid) queue.push(entry.pid);
  while (queue.length) {
    const pid = queue.pop();
    if (found.has(pid)) continue;
    if (table.has(pid)) found.add(pid);
    queue.push(...(children.get(pid) ?? []));
  }
  return [...found].map((pid) => table.get(pid)).filter((entry) => !entry.zombie);
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const PS_ROW = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+([\d.,]+)\s+(\d+)\s+\w{3}\s+(\w{3})\s+(\d+)\s+(\d+):(\d+):(\d+)\s+(\d{4})\s+(.*)$/;

export function parsePs(output) {
  const table = new Map();
  for (const line of output.split('\n')) {
    const match = PS_ROW.exec(line);
    if (!match) continue;
    const [, pid, ppid, pgid, state, cpu, rss, month, day, hour, minute, second, year, command] = match;
    table.set(Number(pid), {
      pid: Number(pid),
      ppid: Number(ppid),
      pgid: Number(pgid),
      zombie: state.startsWith('Z'),
      cpu: Number(cpu.replace(',', '.')),
      memory: Number(rss) * 1024,
      startedAt: new Date(Number(year), MONTHS.indexOf(month), Number(day), Number(hour), Number(minute), Number(second)).getTime(),
      command: command.trim(),
    });
  }
  return table;
}

const splitAddress = (value) => {
  const index = value.lastIndexOf(':');
  const address = value.slice(0, index).replace(/^\[|\]$/g, '').replace(/%.*$/, '');
  return { address: address === '' ? '*' : address, port: Number(value.slice(index + 1)) };
};

export function parseLsof(output) {
  const listeners = [];
  let pid = null;
  let name = null;
  let protocol = 'tcp';
  for (const line of output.split('\n')) {
    const value = line.slice(1);
    if (line.startsWith('p')) {
      pid = Number(value);
      name = null;
    } else if (line.startsWith('c')) name = value.replaceAll(String.raw`\x20`, ' ');
    else if (line.startsWith('t')) protocol = value === 'IPv6' ? 'tcp6' : 'tcp';
    else if (line.startsWith('n')) {
      const { address, port } = splitAddress(value);
      if (port) listeners.push({ port, address, protocol, pid, process: name });
    }
  }
  return uniqueListeners(listeners);
}

export function parseSs(output) {
  const listeners = [];
  for (const line of output.split('\n')) {
    const columns = line.trim().split(/\s+/);
    const local = columns[0] === 'LISTEN' ? columns[3] : null;
    if (!local) continue;
    const { address, port } = splitAddress(local);
    if (!port) continue;
    const protocol = local.startsWith('[') || address === '*' ? 'tcp6' : 'tcp';
    const owners = [...line.matchAll(/\("((?:[^"\\]|\\.)*)",pid=(\d+)/g)];
    if (!owners.length) listeners.push({ port, address, protocol, pid: null, process: null });
    for (const [, process, pid] of owners) listeners.push({ port, address, protocol, pid: Number(pid), process });
  }
  return uniqueListeners(listeners);
}

export function parseNetstat(output) {
  const listeners = [];
  for (const line of output.split('\n')) {
    const match = /^\s*TCP\s+(\S+)\s+\S+\s+LISTENING\s+(\d+)/i.exec(line);
    if (!match) continue;
    const { address, port } = splitAddress(match[1]);
    if (port) listeners.push({ port, address, protocol: match[1].startsWith('[') ? 'tcp6' : 'tcp', pid: Number(match[2]), process: null });
  }
  return uniqueListeners(listeners);
}

function uniqueListeners(listeners) {
  const seen = new Map();
  for (const entry of listeners) seen.set(`${entry.port}|${entry.address}|${entry.protocol}|${entry.pid}`, entry);
  return [...seen.values()].sort((a, b) => a.port - b.port || String(a.address).localeCompare(String(b.address)));
}
