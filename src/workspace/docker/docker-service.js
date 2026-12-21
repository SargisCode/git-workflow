import { spawn } from 'node:child_process';
import { dockerError, validationError } from '../core/errors.js';
import { maskUrlCredentials } from '../core/redact.js';
import { newId } from '../core/ids.js';
import { LineAssembler } from '../run/log-lines.js';
import { connectionProblem } from './docker-errors.js';
import { jsonLines, jsonList, mapContainer, mapContainerDetails, mapDiskUsage, mapImage, mapNetwork, mapStats, mapVolume } from './mapping.js';

const STATUS_TTL = 4000;
const CONTAINER_TTL = 800;
const REFERENCE = /^[\w][\w.\-/:@]*$/;

const reference = (value, what) => {
  if (!REFERENCE.test(value)) throw validationError(`“${value}” is not a valid ${what}.`);
  return value;
};

const names = (items) => items.map((item) => item.name).join(', ');

export class DockerService {
  #cli;
  #db;
  #events;
  #jobs;
  #settings;
  #platform;
  #status = null;
  #statusAt = 0;
  #pending = null;
  #containers = null;
  #timer = null;
  #known = null;
  #connected = null;

  constructor({ cli, db, events, jobs, settings, platform }) {
    this.#cli = cli;
    this.#db = db;
    this.#events = events;
    this.#jobs = jobs;
    this.#settings = settings;
    this.#platform = platform;
  }

  async getConnectionStatus({ refresh = false } = {}) {
    if (!refresh && this.#status && Date.now() - this.#statusAt < STATUS_TTL) return this.#status;
    this.#pending ??= this.#probe().finally(() => {
      this.#pending = null;
    });
    return this.#pending;
  }

  get lastStatus() {
    return this.#status ?? { status: 'connecting', available: false, message: 'Checking Docker…', recovery: [], context: null };
  }

  async listContexts() {
    const result = await this.#cli.run(['context', 'ls', '--format', '{{json .}}']);
    return jsonList(result.stdout).map((entry) => ({ name: entry.Name, description: entry.Description, endpoint: entry.DockerEndpoint, current: entry.Current === true, error: entry.Error || null }));
  }

  async listContainers({ refresh = false } = {}) {
    if (!refresh && this.#containers && Date.now() - this.#containers.at < CONTAINER_TTL) return this.#containers.list;
    const list = this.#inspectAll();
    this.#containers = { at: Date.now(), list };
    list.catch(() => {
      this.#containers = null;
    });
    return list;
  }

  async containerHealth(name) {
    const result = await this.#cli.run(['container', 'inspect', reference(name, 'container')], { tolerate: true });
    if (result.code !== 0) {
      const problem = connectionProblem(result.stderr);
      if (problem) throw dockerError(problem.code, problem.message, { recovery: problem.recovery });
      return null;
    }
    const container = mapContainer(JSON.parse(result.stdout)[0]);
    return { state: container.state, health: container.health, exitCode: container.exitCode };
  }

  async inspectContainer(id) {
    return mapContainerDetails(await this.#rawContainer(id));
  }

  async revealEnvironment(id, name) {
    const raw = await this.#rawContainer(id);
    const entry = (raw.Config?.Env ?? []).find((item) => item.startsWith(`${name}=`));
    if (!entry) throw validationError(`The container has no variable “${name}”.`);
    return entry.slice(name.length + 1);
  }

  startContainer(id) {
    return this.#containerCommand(id, 'start');
  }

  stopContainer(id) {
    return this.#containerCommand(id, 'stop', { timeout: 120_000 });
  }

  restartContainer(id) {
    return this.#containerCommand(id, 'restart', { timeout: 120_000 });
  }

  pauseContainer(id) {
    return this.#containerCommand(id, 'pause');
  }

  unpauseContainer(id) {
    return this.#containerCommand(id, 'unpause');
  }

  async removeContainer(id, { force = false } = {}) {
    const container = await this.#container(id);
    if (container.state === 'running' && !force) throw dockerError('in-use', `${container.name} is running.`, { component: container.name, recovery: ['Stop it first, or use Force remove.'] });
    await this.#cli.run(['container', 'rm', ...(force ? ['--force'] : []), container.id], { component: container.name, fallback: `${container.name} could not be removed.` });
    this.#invalidate();
    return { removed: container.name };
  }

  async describeContainerRemoval(id, { force = false } = {}) {
    const container = await this.#container(id);
    return {
      title: `${force ? 'Force remove' : 'Remove'} ${container.name}?`,
      consequences: [
        container.state === 'running' ? 'The container is running and is ended immediately, without a clean shutdown.' : `The container is ${container.state}.`,
        'Everything written inside the container, outside its volumes, is lost.',
        container.volumes.length ? `Its volumes are kept: ${container.volumes.join(', ')}.` : 'It uses no volumes.',
      ],
    };
  }

  async executeInContainer(id, args) {
    const container = await this.#container(id);
    if (container.state !== 'running') throw dockerError('not-running', `${container.name} is not running.`, { component: container.name });
    return this.#jobs.start({ label: `${container.name}: ${maskUrlCredentials(args.join(' ')).slice(0, 80)}`, kind: 'docker.exec', target: container.id, steps: [this.#cli.command(['exec', container.id, ...args])] });
  }

  async shellCommand(id) {
    const container = await this.#container(id);
    if (container.state !== 'running') throw dockerError('not-running', `${container.name} is not running.`, { component: container.name, recovery: ['Start the container first.'] });
    const command = this.#cli.command(['exec', '-it', container.id, '/bin/sh', '-c', 'command -v bash >/dev/null 2>&1 && exec bash || exec sh']);
    return { ...command, container };
  }

  async getContainerMetrics() {
    const running = (await this.listContainers()).filter((container) => container.state === 'running');
    if (!running.length) return { containers: [], measuredAt: Date.now(), source: 'docker stats' };
    const result = await this.#cli.run(['stats', '--no-stream', '--no-trunc', '--format', '{{json .}}'], { timeout: 30_000 });
    return { containers: jsonLines(result.stdout).map(mapStats), measuredAt: Date.now(), source: 'docker stats' };
  }

  async getDiskUsage() {
    const result = await this.#cli.run(['system', 'df', '--format', '{{json .}}'], { timeout: 120_000 });
    return mapDiskUsage(jsonLines(result.stdout));
  }

  async listImages() {
    const [result, containers] = await Promise.all([this.#cli.run(['image', 'ls', '--no-trunc', '--format', '{{json .}}']), this.listContainers()]);
    return jsonLines(result.stdout).map((raw) => mapImage(raw, containers));
  }

  async inspectImage(id) {
    const [inspected, history] = await Promise.all([
      this.#cli.run(['image', 'inspect', reference(id, 'image')]),
      this.#cli.run(['image', 'history', '--no-trunc', '--format', '{{json .}}', id], { tolerate: true }),
    ]);
    const [raw] = JSON.parse(inspected.stdout);
    return {
      id: raw.Id,
      tags: raw.RepoTags ?? [],
      digests: raw.RepoDigests ?? [],
      createdAt: Date.parse(raw.Created) || null,
      size: raw.Size ?? null,
      platform: [raw.Os, raw.Architecture, raw.Variant].filter(Boolean).join('/'),
      entrypoint: [raw.Config?.Entrypoint ?? []].flat(),
      command: [raw.Config?.Cmd ?? []].flat(),
      ports: Object.keys(raw.Config?.ExposedPorts ?? {}),
      workingDirectory: raw.Config?.WorkingDir || null,
      environment: mapContainerDetails({ Id: raw.Id, Name: '', Config: { Env: raw.Config?.Env } }).environment,
      layers: raw.RootFS?.Layers?.length ?? 0,
      history: history.code === 0 ? jsonLines(history.stdout).map((entry) => ({ createdAt: entry.CreatedAt, createdBy: entry.CreatedBy, size: entry.Size })) : [],
    };
  }

  pullImage(name) {
    return this.#jobs.start({ label: `Pull ${name}`, kind: 'docker.pull', target: name, steps: [this.#cli.command(['pull', reference(name, 'image name')])], onFailure: (output) => dockerError('image-pull-failed', `${name} could not be pulled.`, { component: name, diagnostics: output.split('\n').slice(-6).join('\n'), recovery: ['Check the image name, your connection and your registry sign-in.'] }) });
  }

  buildImage({ directory, dockerfile = null, tag, buildArguments = [], noCache = false }) {
    const args = ['build', '--progress', 'plain', '--tag', reference(tag, 'tag'), ...(dockerfile ? ['--file', dockerfile] : []), ...(noCache ? ['--no-cache'] : []), ...buildArguments.flatMap((entry) => ['--build-arg', entry]), '.'];
    return this.#jobs.start({ label: `Build ${tag}`, kind: 'docker.build', target: tag, steps: [{ ...this.#cli.command(args), cwd: directory, sensitive: buildArguments.map((entry) => entry.slice(entry.indexOf('=') + 1)) }] });
  }

  async removeImage(id) {
    const image = await this.#image(id);
    if (image.containers.length) throw dockerError('in-use', `${image.reference} is used by ${names(image.containers)}.`, { component: image.reference, recovery: ['Remove those containers first.'] });
    await this.#cli.run(['image', 'rm', image.reference], { component: image.reference, fallback: `${image.reference} could not be removed.` });
    return { removed: image.reference };
  }

  async describeImageRemoval(id) {
    const image = await this.#image(id);
    if (image.containers.length) throw dockerError('in-use', `${image.reference} is used by ${names(image.containers)}, so it cannot be removed.`, { component: image.reference, recovery: ['Remove those containers first.'] });
    return { title: `Remove ${image.reference}?`, consequences: ['No container uses this image.', `Up to ${image.sizeLabel} is freed; layers shared with other images stay.`, 'It must be pulled or built again before it can be used.'] };
  }

  async #prunable(scope) {
    const images = await this.listImages();
    return images.filter((image) => !image.containers.length && (scope === 'unused' || image.dangling));
  }

  async describeImagePrune({ scope }) {
    const images = await this.#prunable(scope);
    return {
      title: scope === 'unused' ? 'Remove all unused images?' : 'Remove dangling images?',
      consequences: images.length ? [`${images.length} image${images.length === 1 ? '' : 's'} no container uses: ${images.slice(0, 12).map((image) => (image.dangling ? image.shortId : image.reference)).join(', ')}${images.length > 12 ? '…' : ''}`, 'Images used by any container, running or stopped, are kept.', 'Containers and volumes are not touched.'] : ['There is nothing to remove right now.'],
    };
  }

  pruneImages({ scope }) {
    return this.#jobs.start({ label: scope === 'unused' ? 'Remove unused images' : 'Remove dangling images', kind: 'docker.prune', steps: [this.#cli.command(['image', 'prune', '--force', ...(scope === 'unused' ? ['--all'] : [])])] });
  }

  async listVolumes() {
    const [result, containers] = await Promise.all([this.#cli.run(['volume', 'ls', '--format', '{{json .}}']), this.listContainers()]);
    return jsonLines(result.stdout).map((raw) => mapVolume(raw, containers));
  }

  async inspectVolume(name) {
    const [result, containers] = await Promise.all([this.#cli.run(['volume', 'inspect', reference(name, 'volume')]), this.listContainers()]);
    const [raw] = JSON.parse(result.stdout);
    return { ...mapVolume({ ...raw, Labels: Object.entries(raw.Labels ?? {}).map(([key, value]) => `${key}=${value}`).join(',') }, containers), createdAt: Date.parse(raw.CreatedAt) || null, options: raw.Options ?? {}, labels: raw.Labels ?? {} };
  }

  async createVolume({ name, driver = 'local' }) {
    await this.#cli.run(['volume', 'create', '--driver', reference(driver, 'driver'), reference(name, 'volume name')], { component: name });
    return this.inspectVolume(name);
  }

  async describeVolumeRemoval(name) {
    const volume = await this.inspectVolume(name);
    if (!volume.unused) throw dockerError('in-use', `${name} is used by ${names(volume.containers)}, so it cannot be removed.`, { component: name, recovery: ['Remove those containers first.'] });
    return { title: `Delete the volume ${name}?`, consequences: ['All data in this volume is deleted permanently. This cannot be undone.', 'No container uses it now, but a database or service may have stored its data there.', volume.composeProject ? `It belongs to the Compose project ${volume.composeProject}.` : `It is stored at ${volume.mountpoint}.`], typed: volume.anonymous ? null : name };
  }

  async removeVolume(name) {
    await this.describeVolumeRemoval(name);
    await this.#cli.run(['volume', 'rm', reference(name, 'volume')], { component: name });
    return { removed: name };
  }

  async listNetworks() {
    const [result, containers] = await Promise.all([this.#cli.run(['network', 'ls', '--no-trunc', '--format', '{{json .}}']), this.listContainers()]);
    return jsonLines(result.stdout).map((raw) => mapNetwork(raw, containers));
  }

  async inspectNetwork(id) {
    const [raw] = JSON.parse((await this.#cli.run(['network', 'inspect', reference(id, 'network')])).stdout);
    return { id: raw.Id, name: raw.Name, driver: raw.Driver, scope: raw.Scope, createdAt: Date.parse(raw.Created) || null, internal: raw.Internal, attachable: raw.Attachable, subnets: (raw.IPAM?.Config ?? []).map((entry) => ({ subnet: entry.Subnet ?? null, gateway: entry.Gateway ?? null })), options: raw.Options ?? {}, labels: raw.Labels ?? {}, containers: Object.entries(raw.Containers ?? {}).map(([containerId, entry]) => ({ id: containerId, name: entry.Name, ipv4: entry.IPv4Address || null })) };
  }

  async createNetwork({ name, driver = 'bridge', subnet = null, internal = false }) {
    await this.#cli.run(['network', 'create', '--driver', reference(driver, 'driver'), ...(subnet ? ['--subnet', subnet] : []), ...(internal ? ['--internal'] : []), reference(name, 'network name')], { component: name });
    return this.inspectNetwork(name);
  }

  async describeNetworkRemoval(id) {
    const network = await this.inspectNetwork(id);
    if (network.containers.length) throw dockerError('in-use', `${network.name} is used by ${names(network.containers)}.`, { component: network.name, recovery: ['Disconnect those containers first.'] });
    return { title: `Remove the network ${network.name}?`, consequences: ['No running container is connected to it.', 'Stopped containers that were created with it cannot start until it exists again.'] };
  }

  async removeNetwork(id) {
    await this.#cli.run(['network', 'rm', reference(id, 'network')]);
    this.#invalidate();
    return { removed: id };
  }

  async connectNetwork(network, container) {
    await this.#cli.run(['network', 'connect', reference(network, 'network'), reference(container, 'container')]);
    this.#invalidate();
    return this.inspectNetwork(network);
  }

  async disconnectNetwork(network, container) {
    await this.#cli.run(['network', 'disconnect', reference(network, 'network'), reference(container, 'container')]);
    this.#invalidate();
    return this.inspectNetwork(network);
  }

  async getContainerLogs(id, { tail = 500 } = {}) {
    const result = await this.#cli.run(['logs', '--timestamps', '--tail', String(tail), reference(id, 'container')]);
    const lines = [];
    const collect = (stream, text) => {
      const assembler = new LineAssembler({ emit: (entries) => lines.push(...entries) });
      assembler.write(stream, text);
      assembler.end();
    };
    collect('stdout', result.stdout);
    collect('stderr', result.stderr);
    return lines.map(withDockerTime).sort((a, b) => a.at - b.at).map((line, index) => ({ ...line, seq: index + 1 }));
  }

  followContainerLogs(id, listener, { tail = 500, onEnd = () => {} } = {}) {
    return followCommand(this.#cli.command(['logs', '--follow', '--timestamps', '--tail', String(tail), reference(id, 'container')]), (lines) => listener(lines.map(withDockerTime)), onEnd);
  }

  async describePorts() {
    if (!this.lastStatus.available) return new Map();
    const containers = await this.listContainers().catch(() => []);
    return new Map(containers.filter((entry) => entry.state === 'running').flatMap((container) => container.ports.filter((port) => port.hostPort).map((port) => [port.hostPort, container.name])));
  }

  startMonitoring() {
    const tick = async () => {
      await this.#observe().catch(() => {});
      if (this.#timer === null) return;
      this.#timer = setTimeout(() => void tick(), this.#settings.get('docker').monitoringInterval);
      this.#timer.unref?.();
    };
    if (this.#timer) return;
    this.#timer = setTimeout(() => void tick(), 0);
  }

  stopMonitoring() {
    clearTimeout(this.#timer);
    this.#timer = null;
  }

  async #observe() {
    const status = await this.getConnectionStatus({ refresh: true });
    if (!status.available) {
      this.#known = null;
      return;
    }
    const containers = await this.listContainers({ refresh: true });
    const previous = this.#known;
    this.#known = new Map(containers.map((container) => [container.id, container]));
    if (!previous) return;
    for (const container of containers) this.#compare(previous.get(container.id), container);
    if (previous.size !== this.#known.size) this.#events.publish('docker.updated', { severity: 'debug' });
  }

  #compare(before, container) {
    const source = { kind: 'container', id: container.id, name: container.name };
    const payload = { containerId: container.id, composeProject: container.composeProject };
    const running = container.state === 'running';
    const wasRunning = before?.state === 'running';
    if (running && !wasRunning) this.#events.publish('container.started', { source, severity: 'success', message: `The container ${container.name} started`, payload });
    else if (!running && wasRunning) {
      const failed = container.state === 'exited' && ![0, 130, 137, 143].includes(container.exitCode);
      this.#events.publish(failed ? 'container.failed' : 'container.stopped', { source, severity: failed ? 'error' : 'info', message: failed ? `The container ${container.name} ended with code ${container.exitCode}` : `The container ${container.name} is ${container.state}`, payload });
    } else if (before?.health !== container.health && container.health === 'unhealthy') this.#events.publish('container.unhealthy', { source, severity: 'error', message: `The container ${container.name} is unhealthy`, payload });
  }

  async #probe() {
    const selected = this.#settings.get('docker').context;
    const base = { available: false, dockerVersion: null, engineVersion: null, composeVersion: null, context: selected || null, endpoint: null, platform: this.#platform.id, enginePlatform: null, product: null, diagnostics: null, message: '', recovery: [] };
    let status;
    try {
      const result = await this.#cli.run(['version', '--format', '{{json .}}'], { timeout: 10_000, tolerate: true });
      const [client, contexts, compose] = [safeJson(result.stdout), await this.listContexts().catch(() => []), await this.#cli.run(['version', '--short'], { compose: true, timeout: 10_000, tolerate: true }).catch(() => null)];
      const context = contexts.find((entry) => (selected ? entry.name === selected : entry.current));
      const details = { ...base, dockerVersion: client?.Client?.Version ?? null, composeVersion: compose?.code === 0 ? compose.stdout.trim() : null, context: context?.name ?? (selected || 'default'), endpoint: context?.endpoint ?? null };
      if (result.code === 0 && client?.Server) {
        status = { ...details, status: 'available', available: true, engineVersion: client.Server.Version, enginePlatform: `${client.Server.Os}/${client.Server.Arch}`, product: client.Server.Platform?.Name ?? null, message: 'Docker is running.' };
      } else {
        const problem = connectionProblem(result.stderr) ?? { status: 'unavailable', message: 'Docker could not be reached.', recovery: ['Start Docker, then try again.'] };
        status = { ...details, status: problem.status, message: problem.message, recovery: problem.recovery, diagnostics: result.stderr.trim().slice(0, 1000) || null };
      }
    } catch (error) {
      const known = { 'cli-missing': 'cli-missing', 'permission-denied': 'permission-denied', 'docker-timeout': 'unavailable' }[error.code] ?? 'unknown';
      status = { ...base, status: known, message: error.message, recovery: error.recovery ?? [], diagnostics: error.diagnostics ?? null };
    }
    this.#status = { ...status, checkedAt: Date.now() };
    this.#statusAt = Date.now();
    this.#remember(this.#status);
    return this.#status;
  }

  #remember(status) {
    const changed = this.#connected !== null && this.#connected !== status.available;
    const first = this.#connected === null;
    this.#connected = status.available;
    if (status.context && status.dockerVersion) {
      const row = { name: status.context, endpoint_reference: status.endpoint && /@/.test(status.endpoint) ? status.endpoint.replace(/\/\/.*@/, '//') : status.endpoint, connection_status: status.status, docker_version: status.engineVersion ?? status.dockerVersion, compose_version: status.composeVersion, ...(status.available ? { last_connected_at: Date.now() } : {}) };
      const existing = this.#db.get('SELECT id FROM docker_connections WHERE context = ?', [status.context]);
      if (existing) this.#db.update('docker_connections', existing.id, row);
      else this.#db.insert('docker_connections', { id: newId(), context: status.context, ...row });
    }
    if (status.available && (changed || first)) this.#events.publish('docker.connected', { source: { kind: 'docker', id: status.context, name: 'Docker' }, severity: first ? 'debug' : 'success', message: 'Connected to Docker' });
    else if (changed) {
      this.#containers = null;
      this.#events.publish('docker.disconnected', { source: { kind: 'docker', id: status.context ?? 'docker', name: 'Docker' }, severity: 'error', message: `The connection to Docker was lost. ${status.message}` });
    }
  }

  async #inspectAll() {
    const ids = (await this.#cli.run(['container', 'ls', '--all', '--quiet', '--no-trunc'])).stdout.split('\n').filter(Boolean);
    if (!ids.length) return [];
    const result = await this.#cli.run(['container', 'inspect', ...ids], { tolerate: true });
    const raw = safeJson(result.stdout) ?? [];
    return raw.map(mapContainer).sort((a, b) => Number(b.state === 'running') - Number(a.state === 'running') || a.name.localeCompare(b.name));
  }

  async #rawContainer(id) {
    const result = await this.#cli.run(['container', 'inspect', reference(id, 'container')]);
    return JSON.parse(result.stdout)[0];
  }

  async #container(id) {
    return mapContainer(await this.#rawContainer(id));
  }

  async #image(id) {
    const image = (await this.listImages()).find((entry) => entry.id === id || entry.reference === id);
    if (!image) throw dockerError('not-found', 'That image no longer exists.', { recovery: ['Refresh the list.'] });
    return image;
  }

  async #containerCommand(id, action, options = {}) {
    const container = await this.#container(id);
    await this.#cli.run(['container', action, container.id], { ...options, component: container.name, fallback: `${container.name}: “${action}” failed.` });
    this.#invalidate();
    void this.#observe().catch(() => {});
    return this.#container(container.id);
  }

  #invalidate() {
    this.#containers = null;
  }
}

const safeJson = (text) => {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
};

const DOCKER_TIME = /^(?:(\S+)\s+\| )?(\d{4}-\d\d-\d\dT[\d:.]+Z) ?/;

export function withDockerTime(line) {
  const match = DOCKER_TIME.exec(line.text);
  if (!match) return line;
  return { ...line, at: Date.parse(match[2]) || line.at, text: `${match[1] ? `${match[1]} | ` : ''}${line.text.slice(match[0].length)}` };
}

export function followCommand({ executable, args, env, cwd }, listener, onEnd = () => {}) {
  const child = spawn(executable, args, { env, cwd, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  const assembler = new LineAssembler({ emit: listener });
  child.stdout.on('data', (chunk) => assembler.write('stdout', chunk));
  child.stderr.on('data', (chunk) => assembler.write('stderr', chunk));
  let ended = false;
  const finish = () => {
    if (ended) return;
    ended = true;
    assembler.end();
    onEnd();
  };
  child.once('error', finish);
  child.once('close', finish);
  return () => {
    ended = true;
    child.kill('SIGTERM');
  };
}
