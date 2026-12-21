import { DarwinPlatform } from './darwin.js';
import { LinuxPlatform } from './linux.js';
import { WindowsPlatform } from './windows.js';

const ADAPTERS = { darwin: DarwinPlatform, linux: LinuxPlatform, win32: WindowsPlatform };

export function createPlatform({ platform = process.platform, env = process.env } = {}) {
  const Adapter = ADAPTERS[platform] ?? LinuxPlatform;
  return new Adapter({ env });
}
