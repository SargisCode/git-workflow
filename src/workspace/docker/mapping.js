import { hasCredentials, isSensitiveName, MASK } from '../core/redact.js';

export const jsonLines = (text) =>
  text
    .split('\n')
    .filter((line) => line.trim())
    .map((line) => JSON.parse(line));

export const jsonList = (text) => {
  const trimmed = text.trim();
  if (!trimmed) return [];
  return trimmed.startsWith('[') ? JSON.parse(trimmed) : jsonLines(trimmed);
};

const UNITS = { b: 1, kb: 1e3, mb: 1e6, gb: 1e9, tb: 1e12, kib: 1024, mib: 1024 ** 2, gib: 1024 ** 3, tib: 1024 ** 4 };

export function parseSize(text) {
  const match = /([\d.]+)\s*([kmgt]?i?b)/i.exec(String(text ?? ''));
  return match ? Math.round(Number(match[1]) * UNITS[match[2].toLowerCase()]) : null;
}

const pair = (text) => String(text ?? '').split('/').map((part) => parseSize(part));
const percent = (text) => {
  const value = Number.parseFloat(text);
  return Number.isFinite(value) ? value : null;
};
const time = (text) => {
  const value = Date.parse(text);
  return Number.isFinite(value) && value > 0 ? value : null;
};

export function mapPorts(ports = {}) {
  return Object.entries(ports ?? {}).flatMap(([key, bindings]) => {
    const [containerPort, protocol] = key.split('/');
    if (!bindings?.length) return [{ containerPort: Number(containerPort), protocol, hostPort: null, hostIp: null }];
    return bindings.map((binding) => ({ containerPort: Number(containerPort), protocol, hostPort: Number(binding.HostPort) || null, hostIp: binding.HostIp || null }));
  });
}

export function mapContainer(raw) {
  const labels = raw.Config?.Labels ?? {};
  const state = raw.State ?? {};
  const running = state.Running === true;
  return {
    id: raw.Id,
    shortId: raw.Id.slice(0, 12),
    name: raw.Name.replace(/^\//, ''),
    image: raw.Config?.Image ?? raw.Image,
    imageId: raw.Image,
    state: state.Status ?? 'unknown',
    health: state.Health?.Status && state.Health.Status !== 'none' ? state.Health.Status : null,
    exitCode: running || state.Status === 'created' ? null : (state.ExitCode ?? null),
    createdAt: time(raw.Created),
    startedAt: running ? time(state.StartedAt) : null,
    finishedAt: running ? null : time(state.FinishedAt),
    ports: mapPorts(raw.NetworkSettings?.Ports),
    composeProject: labels['com.docker.compose.project'] ?? null,
    composeService: labels['com.docker.compose.service'] ?? null,
    networks: Object.keys(raw.NetworkSettings?.Networks ?? {}),
    volumes: (raw.Mounts ?? []).filter((mount) => mount.Type === 'volume').map((mount) => mount.Name),
  };
}

const maskArguments = (parts) => (parts ?? []).map((part) => (hasCredentials(part) || /^--?[\w-]*(password|secret|token)[\w-]*=/i.test(part) ? part.replace(/=.*/, `=${MASK}`).replace(/:\/\/.*/, `://${MASK}`) : part));

export function mapContainerDetails(raw) {
  return {
    ...mapContainer(raw),
    environment: (raw.Config?.Env ?? []).map((entry) => {
      const index = entry.indexOf('=');
      const name = entry.slice(0, index);
      const value = entry.slice(index + 1);
      const masked = isSensitiveName(name) || hasCredentials(value);
      return { name, value: masked ? MASK : value, masked };
    }),
    mounts: (raw.Mounts ?? []).map((mount) => ({ type: mount.Type, name: mount.Name ?? null, source: mount.Source, destination: mount.Destination, readOnly: mount.RW === false })),
    networkDetails: Object.entries(raw.NetworkSettings?.Networks ?? {}).map(([name, network]) => ({ name, ipAddress: network.IPAddress || null, gateway: network.Gateway || null, aliases: network.Aliases ?? [] })),
    restartPolicy: raw.HostConfig?.RestartPolicy?.Name || 'no',
    entrypoint: maskArguments([raw.Config?.Entrypoint ?? []].flat()),
    command: maskArguments([raw.Config?.Cmd ?? []].flat()),
    workingDirectory: raw.Config?.WorkingDir || null,
    user: raw.Config?.User || null,
    hostname: raw.Config?.Hostname || null,
    tty: Boolean(raw.Config?.Tty),
    healthLog: (raw.State?.Health?.Log ?? []).slice(-3).map((entry) => ({ at: time(entry.Start), exitCode: entry.ExitCode, output: String(entry.Output ?? '').trim().slice(0, 500) })),
    error: raw.State?.Error || null,
    oomKilled: Boolean(raw.State?.OOMKilled),
    platform: raw.Platform ?? null,
    labels: Object.entries(raw.Config?.Labels ?? {}).map(([name, value]) => ({ name, value: isSensitiveName(name) || hasCredentials(value) ? MASK : value })),
  };
}

export function mapStats(raw) {
  const [memory, memoryLimit] = pair(raw.MemUsage);
  const [networkIn, networkOut] = pair(raw.NetIO);
  const [blockRead, blockWrite] = pair(raw.BlockIO);
  return { id: raw.Container ?? raw.ID, name: raw.Name, cpu: percent(raw.CPUPerc), memory, memoryLimit, memoryPercent: percent(raw.MemPerc), networkIn, networkOut, blockRead, blockWrite, processes: Number(raw.PIDs) || 0 };
}

export function mapImage(raw, containers) {
  const id = raw.ID;
  const users = containers.filter((container) => container.imageId === id);
  const named = raw.Repository && raw.Repository !== '<none>';
  const tagged = raw.Tag && raw.Tag !== '<none>';
  return {
    id,
    shortId: id.replace(/^sha256:/, '').slice(0, 12),
    repository: named ? raw.Repository : null,
    tag: tagged ? raw.Tag : null,
    reference: named && tagged ? `${raw.Repository}:${raw.Tag}` : id,
    size: parseSize(raw.Size),
    sizeLabel: raw.Size,
    createdAt: time(String(raw.CreatedAt ?? '').replace(/ [A-Z+-]\w*$/, '')),
    dangling: !named && !tagged,
    containers: users.map(({ id: containerId, name, state }) => ({ id: containerId, name, state })),
  };
}

export const mapVolume = (raw, containers) => {
  const users = containers.filter((container) => container.volumes.includes(raw.Name));
  return { name: raw.Name, driver: raw.Driver, scope: raw.Scope, mountpoint: raw.Mountpoint, anonymous: /^[0-9a-f]{64}$/.test(raw.Name), composeProject: /com\.docker\.compose\.project=([^,]+)/.exec(raw.Labels ?? '')?.[1] ?? null, containers: users.map(({ id, name, state }) => ({ id, name, state })), unused: users.length === 0 };
};

export const mapNetwork = (raw, containers) => ({
  id: raw.ID,
  name: raw.Name,
  driver: raw.Driver,
  scope: raw.Scope,
  internal: raw.Internal === 'true',
  builtIn: ['bridge', 'host', 'none'].includes(raw.Name),
  composeProject: /com\.docker\.compose\.project=([^,]+)/.exec(raw.Labels ?? '')?.[1] ?? null,
  containers: containers.filter((container) => container.networks.includes(raw.Name)).map(({ id, name, state }) => ({ id, name, state })),
});

export const mapDiskUsage = (rows) => rows.map((row) => ({ type: row.Type, total: Number(row.TotalCount), active: Number(row.Active), size: row.Size, sizeBytes: parseSize(row.Size), reclaimable: row.Reclaimable }));
