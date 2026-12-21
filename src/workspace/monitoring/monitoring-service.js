import { statfs } from 'node:fs/promises';
import os from 'node:os';

const PROCESS_TTL = 900;

export class MonitoringService {
  #platform;
  #processes;
  #ports;
  #docker;
  #cpu = null;
  #metrics = null;

  constructor({ platform, processes, ports, docker }) {
    this.#platform = platform;
    this.#processes = processes;
    this.#ports = ports;
    this.#docker = docker;
    ports.addOwnerLookup(async () => {
      const published = await docker.describePorts();
      return ({ port, process }) => (published.has(port) && /docker|vpnkit|rootlessport/i.test(process ?? 'docker') ? { container: published.get(port) } : null);
    });
    this.#sample();
  }

  async getSystemMetrics() {
    const [memory, disk, processes] = await Promise.all([this.#platform.memory(), this.#disk(), this.getProcessMetrics()]);
    return {
      cpu: this.#sample(),
      cores: os.cpus().length,
      loadAverage: os.platform() === 'win32' ? null : os.loadavg()[0],
      memory,
      disk,
      managed: { processes: processes.length, cpu: processes.some((entry) => entry.cpu === null) ? null : processes.reduce((sum, entry) => sum + entry.cpu, 0), memory: processes.reduce((sum, entry) => sum + entry.memory, 0) },
      uptime: os.uptime(),
      measuredAt: Date.now(),
    };
  }

  getProcessMetrics() {
    if (!this.#metrics || Date.now() - this.#metrics.at > PROCESS_TTL) {
      const value = this.#processes.metrics();
      this.#metrics = { at: Date.now(), value };
      value.catch(() => {
        this.#metrics = null;
      });
    }
    return this.#metrics.value;
  }

  getActivePorts() {
    return this.#ports.getActivePorts();
  }

  inspectPort(port) {
    return this.#ports.inspectPort(port);
  }

  getContainerMetrics() {
    return this.#docker.getContainerMetrics();
  }

  getServiceHealth() {
    return this.#processes.listExecutions({ activeOnly: true }).map(({ id, name, projectId, projectName, configurationId, state, readiness, healthDetail, startedAt }) => ({ executionId: id, name, projectId, projectName, configurationId, state, readiness, detail: healthDetail, startedAt }));
  }

  async #disk() {
    try {
      const info = await statfs(os.homedir());
      return { total: info.blocks * info.bsize, used: (info.blocks - info.bfree) * info.bsize, available: info.bavail * info.bsize };
    } catch {
      return null;
    }
  }

  #sample() {
    const times = os.cpus().map((cpu) => cpu.times);
    const total = times.reduce((sum, entry) => sum + Object.values(entry).reduce((part, value) => part + value, 0), 0);
    const idle = times.reduce((sum, entry) => sum + entry.idle, 0);
    const previous = this.#cpu;
    if (previous && total - previous.total < 100 * times.length) return previous.value;
    const value = previous ? Math.max(0, Math.min(100, 100 * (1 - (idle - previous.idle) / (total - previous.total)))) : null;
    this.#cpu = { total, idle, value };
    return value;
  }
}
