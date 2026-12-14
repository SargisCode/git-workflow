export const PROGRESS_PHASES = Object.freeze([
  'Counting objects',
  'Compressing objects',
  'Receiving objects',
  'Resolving deltas',
  'Updating files',
  'Checking out files',
  'Filtering content',
  'Enumerating objects',
  'Unpacking objects',
  'Writing objects',
]);

const PROGRESS_LINE = /^(?:remote: )?([A-Za-z ]+):\s+(\d{1,3})%/;

export function parseProgress(line) {
  const match = PROGRESS_LINE.exec(line.trim());
  if (!match) return null;
  const phase = match[1].trim();
  const step = PROGRESS_PHASES.indexOf(phase);
  if (step < 0) return null;
  return { phase, percent: Math.min(100, Number(match[2])), step };
}

export const isProgressLine = (line) => parseProgress(line) !== null;

export class ProgressReader {
  #pending = '';
  #onProgress;

  constructor(onProgress) {
    this.#onProgress = onProgress;
  }

  push(chunk) {
    const lines = (this.#pending + chunk.toString('utf8')).split(/[\r\n]/);
    this.#pending = lines.pop();
    let latest = null;
    for (const line of lines) latest = parseProgress(line) ?? latest;
    if (latest) this.#onProgress(latest);
  }

  end() {
    const latest = parseProgress(this.#pending);
    this.#pending = '';
    if (latest) this.#onProgress(latest);
  }
}

export function stripProgress(text) {
  return text
    .split('\n')
    .map((line) => line.split('\r').filter((part) => part.trim() && !isProgressLine(part)).at(-1) ?? '')
    .filter((line, index, lines) => line || index === lines.length - 1)
    .join('\n');
}
