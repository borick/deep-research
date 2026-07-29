/** Tiny progress logger. Stage-aware, quiet by default, no deps. */

const C = {
  dim: '\x1b[2m',
  reset: '\x1b[0m',
  cyan: '\x1b[36m',
  green: '\x1b[32m',
  yellow: '\x1b[33m',
  red: '\x1b[31m',
  bold: '\x1b[1m',
};

const useColor = process.stdout.isTTY && !process.env.NO_COLOR;
const c = (code, s) => (useColor ? code + s + C.reset : s);

export function createLogger({ verbose = false } = {}) {
  const t0 = Date.now();
  const elapsed = () => ((Date.now() - t0) / 1000).toFixed(1).padStart(5) + 's';

  const line = (colour, tag, msg) =>
    process.stderr.write(`${c(C.dim, elapsed())} ${c(colour, tag.padEnd(8))} ${msg}\n`);

  return {
    stage: (name, msg = '') => line(C.cyan, name.toUpperCase(), c(C.bold, msg)),
    info: (msg) => line(C.dim, '', msg),
    ok: (msg) => line(C.green, 'ok', msg),
    warn: (msg) => line(C.yellow, 'warn', msg),
    error: (msg) => line(C.red, 'error', msg),
    debug: (msg) => {
      if (verbose) line(C.dim, 'debug', c(C.dim, msg));
    },
  };
}

/** Logger that swallows everything — used in tests. */
export const silentLogger = {
  stage() {},
  info() {},
  ok() {},
  warn() {},
  error() {},
  debug() {},
};
