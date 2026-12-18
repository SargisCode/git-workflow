import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { configureGraphics, needsSoftwareRendering } from '../../desktop/environment.js';

function fakeApp(initialSwitches = {}) {
  const switches = new Map(Object.entries(initialSwitches));
  let hardwareAccelerationDisabled = false;
  return {
    get hardwareAccelerationDisabled() {
      return hardwareAccelerationDisabled;
    },
    disableHardwareAcceleration() {
      hardwareAccelerationDisabled = true;
    },
    commandLine: {
      hasSwitch: (name) => switches.has(name),
      getSwitchValue: (name) => switches.get(name) ?? '',
      appendSwitch: (name, value = '') => switches.set(name, value),
    },
    switches,
  };
}

describe('needsSoftwareRendering', () => {
  let dir;
  beforeEach(() => {
    dir = mkdtempSync(path.join(os.tmpdir(), 'gw-dmi-'));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('is on for a Linux guest in VirtualBox', () => {
    writeFileSync(path.join(dir, 'product_name'), 'VirtualBox\n');
    expect(needsSoftwareRendering('linux', dir)).toBe(true);
  });

  it('also detects VirtualBox via sys_vendor when product_name is absent', () => {
    writeFileSync(path.join(dir, 'sys_vendor'), 'innotek GmbH\n');
    expect(needsSoftwareRendering('linux', dir)).toBe(true);
  });

  it('is off on other hardware, on other systems and when the machine is unknown', () => {
    expect(needsSoftwareRendering('linux', dir)).toBe(false);
    writeFileSync(path.join(dir, 'product_name'), 'ThinkPad X1\n');
    expect(needsSoftwareRendering('linux', dir)).toBe(false);
    writeFileSync(path.join(dir, 'product_name'), 'VirtualBox\n');
    expect(needsSoftwareRendering('darwin', dir)).toBe(false);
  });
});

describe('configureGraphics', () => {
  let dir;
  beforeEach(() => {
    dir = mkdtempSync(path.join(os.tmpdir(), 'gw-dmi-'));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('disables hardware acceleration, GPU sandbox, Vulkan, and prefers X11 when DISPLAY is set on VirtualBox', () => {
    writeFileSync(path.join(dir, 'product_name'), 'VirtualBox\n');
    const app = fakeApp({ 'disable-features': 'WebAssemblyTrapHandler' });
    expect(configureGraphics(app, { platform: 'linux', dmiDir: dir, env: { DISPLAY: ':0' } })).toBe(true);
    expect(app.hardwareAccelerationDisabled).toBe(true);
    expect(app.switches.get('disable-gpu-sandbox')).toBe('');
    expect(app.switches.get('disable-features')).toBe('WebAssemblyTrapHandler,Vulkan');
    expect(app.switches.get('ozone-platform')).toBe('x11');
  });

  it('does not override an explicit ozone-platform or force X11 without DISPLAY', () => {
    writeFileSync(path.join(dir, 'product_name'), 'VirtualBox\n');
    const headless = fakeApp();
    configureGraphics(headless, { platform: 'linux', dmiDir: dir, env: {} });
    expect(headless.switches.has('ozone-platform')).toBe(false);

    const explicit = fakeApp({ 'ozone-platform': 'wayland' });
    configureGraphics(explicit, { platform: 'linux', dmiDir: dir, env: { DISPLAY: ':0' } });
    expect(explicit.switches.get('ozone-platform')).toBe('wayland');
  });

  it('leaves graphics untouched outside VirtualBox', () => {
    const app = fakeApp();
    expect(configureGraphics(app, { platform: 'linux', dmiDir: dir, env: { DISPLAY: ':0' } })).toBe(false);
    expect(app.hardwareAccelerationDisabled).toBe(false);
    expect(app.switches.size).toBe(0);
  });
});
