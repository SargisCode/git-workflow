import { styleText, stripVTControlCharacters } from 'node:util';

const SYMBOLS = Object.freeze({ success: '✔', error: '✖', warn: '⚠', info: 'ℹ', hint: '→' });

export function createLogger({ stdout = process.stdout, stderr = process.stderr } = {}) {
  const paint = (format, text, stream) => {
    try {
      return styleText(format, text, { stream });
    } catch {
      return text;
    }
  };
  const write = (stream, text) => stream.write(`${text}\n`);

  return {
    stdout,
    stderr,
    log: (text = '') => write(stdout, text),
    info: (text) => write(stdout, `${paint('cyan', SYMBOLS.info, stdout)} ${text}`),
    success: (text) => write(stdout, `${paint('green', SYMBOLS.success, stdout)} ${text}`),
    warn: (text) => write(stderr, `${paint('yellow', `${SYMBOLS.warn} ${text}`, stderr)}`),
    error: (text) => write(stderr, `${paint('red', `${SYMBOLS.error} ${text}`, stderr)}`),
    hint: (text) => write(stderr, `  ${paint('dim', `${SYMBOLS.hint} ${text}`, stderr)}`),
    style: (format, text) => paint(format, text, stdout),
  };
}

export function createMemoryLogger() {
  const lines = [];
  const push =
    (level) =>
    (text = '') =>
      lines.push({ level, text: stripVTControlCharacters(String(text)) });
  const sink = {
    write: (chunk) => (lines.push({ level: 'raw', text: String(chunk) }), true),
    isTTY: false,
  };
  return {
    lines,
    stdout: sink,
    stderr: sink,
    log: push('log'),
    info: push('info'),
    success: push('success'),
    warn: push('warn'),
    error: push('error'),
    hint: push('hint'),
    style: (_format, text) => text,
    output: () => lines.map((line) => line.text).join('\n'),
  };
}
