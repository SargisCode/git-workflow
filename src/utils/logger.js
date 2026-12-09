import { styleText, stripVTControlCharacters } from 'node:util';

const SYMBOLS = Object.freeze({ success: '✔', error: '✖', warn: '⚠', info: 'ℹ', hint: '→' });

/**
 * Small terminal logger. Colors are applied only when the target stream supports them
 * (styleText honours NO_COLOR, FORCE_COLOR and isTTY).
 *
 * @param {{ stdout?: NodeJS.WritableStream, stderr?: NodeJS.WritableStream }} [streams]
 */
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
    /** Plain line on stdout. */
    log: (text = '') => write(stdout, text),
    info: (text) => write(stdout, `${paint('cyan', SYMBOLS.info, stdout)} ${text}`),
    success: (text) => write(stdout, `${paint('green', SYMBOLS.success, stdout)} ${text}`),
    warn: (text) => write(stderr, `${paint('yellow', `${SYMBOLS.warn} ${text}`, stderr)}`),
    error: (text) => write(stderr, `${paint('red', `${SYMBOLS.error} ${text}`, stderr)}`),
    hint: (text) => write(stderr, `  ${paint('dim', `${SYMBOLS.hint} ${text}`, stderr)}`),
    /** Style helper for building lines (bold, dim, green, ...). */
    style: (format, text) => paint(format, text, stdout),
  };
}

/**
 * Logger that records lines instead of printing them (used by tests and dry runs).
 */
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
    /** All recorded text joined with newlines. */
    output: () => lines.map((line) => line.text).join('\n'),
  };
}
