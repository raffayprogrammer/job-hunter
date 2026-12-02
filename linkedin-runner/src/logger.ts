/**
 * Terminal output: what a person watching the window sees. Colour only when a terminal is
 * attached, so redirected logs stay greppable.
 */
import * as fs from 'fs';
import * as path from 'path';

const C = { reset: '\x1b[0m', dim: '\x1b[2m', red: '\x1b[31m', green: '\x1b[32m', yellow: '\x1b[33m', blue: '\x1b[34m', cyan: '\x1b[36m' };

function stamp(): string {
  const d = new Date();
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

function line(level: string, glyph: string, colour: string, msg: string, stream: NodeJS.WriteStream): string {
  const tty = Boolean(stream.isTTY) && process.env.NO_COLOR === undefined;
  return tty
    ? `${C.dim}${new Date().toLocaleTimeString()}${C.reset} ${colour}${glyph}${C.reset} ${msg}`
    : `${stamp()} ${level.padEnd(5)} ${msg}`;
}

/**
 * `--log <file>` on the command line: also append every line to that file.
 * The scheduled tasks start node directly (not through cmd.exe, whose `>>`
 * redirect was the only thing writing the log) so that stopping the task
 * actually stops node — through cmd, "Stop" killed the shell and left the
 * runner running with its old settings.
 */
const logArg = process.argv.indexOf('--log');
const logFile = logArg > 0 ? process.argv[logArg + 1] : undefined;
if (logFile) {
  try { fs.mkdirSync(path.dirname(path.resolve(logFile)), { recursive: true }); } catch { /* reported on first write */ }
}

function emit(level: string, glyph: string, colour: string, m: string, stream: NodeJS.WriteStream): void {
  const text = line(level, glyph, colour, m, stream);
  (stream === process.stderr ? console.error : console.log)(text);
  if (logFile) {
    try { fs.appendFileSync(logFile, `${stamp()} ${level.padEnd(5)} ${m}\n`, 'utf8'); } catch { /* never let logging stop the runner */ }
  }
}

export const log = {
  info: (m: string) => emit('INFO', '·', C.blue, m, process.stdout),
  ok: (m: string) => emit('OK', '✓', C.green, m, process.stdout),
  step: (m: string) => emit('STEP', '→', C.cyan, m, process.stdout),
  warn: (m: string) => emit('WARN', '!', C.yellow, m, process.stdout),
  error: (m: string) => emit('ERROR', '✗', C.red, m, process.stderr),
  plain: (m: string) => console.log(m),
};
