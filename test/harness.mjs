// Shared helpers: the implementations under test and small waiting utilities.
import { createRequire } from 'node:module';
import * as lil from '../dist/node-pty.js';

const require = createRequire(import.meta.url);

/** The implementations to run each scenario against: ours always, the original when it loads. */
export const impls = [{ name: '@itslil/node-pty', pty: lil }];
export let originalError = null;
try {
  const original = require('node-pty');
  impls.push({ name: 'node-pty', pty: original });
} catch (e) {
  originalError = e;
}

export const lilPty = lil;

/** Collects a terminal's output and lets a test wait for a pattern in it. */
export function watch(term) {
  const state = { text: '', bytes: 0, exit: null, waiters: [] };
  const check = () => {
    state.waiters = state.waiters.filter((w) => {
      const ok = w.test();
      if (ok) {
        clearTimeout(w.timer);
        w.resolve(ok);
      }
      return !ok;
    });
  };
  term.onData((d) => {
    state.text += d;
    state.bytes += Buffer.byteLength(d);
    check();
  });
  term.onExit((e) => {
    state.exit = e;
    check();
  });
  const until = (test, what, ms = 8000) =>
    new Promise((resolve, reject) => {
      const w = { test, resolve };
      w.timer = setTimeout(() => {
        state.waiters = state.waiters.filter((x) => x !== w);
        reject(new Error(`timed out waiting for ${what}; output tail: ${JSON.stringify(state.text.slice(-400))}`));
      }, ms);
      state.waiters.push(w);
      check();
    });
  return {
    state,
    /** Resolves with the regex match once the output (from `from` on) matches. */
    output(re, from = 0, ms) {
      return until(() => state.text.slice(from).match(re), String(re), ms);
    },
    exited(ms) {
      return until(() => state.exit, 'exit', ms);
    },
    mark() {
      return state.text.length;
    },
  };
}

/** Runs `command` in an interactive shell and resolves with the text between two markers. */
export async function run(term, w, command, ms) {
  const id = Math.random().toString(36).slice(2, 8);
  const from = w.mark();
  // The markers are built by the shell, so the echoed command line never matches.
  term.write(`echo "<${id}""["; ${command}; echo "]""${id}>"\r`);
  const m = await w.output(new RegExp(`<${id}\\[\\r?\\n([\\s\\S]*?)\\]${id}>`), from, ms);
  return m[1].replace(/\r/g, '');
}

export const delay = (ms) => new Promise((r) => setTimeout(r, ms));

/** Polls a condition (for values the terminal reports asynchronously, like `process`). */
export async function eventually(fn, what, ms = 4000) {
  const end = Date.now() + ms;
  let last;
  while (Date.now() < end) {
    last = fn();
    if (last) return last;
    await delay(25);
  }
  throw new Error(`timed out waiting for ${what} (last: ${JSON.stringify(last)})`);
}

/** A quiet environment for shells: no rc-file surprises, a fixed prompt. */
export function shellEnv(extra = {}) {
  return { ...process.env, BASH_SILENCE_DEPRECATION_WARNING: '1', LANG: 'en_US.UTF-8', LC_ALL: 'en_US.UTF-8', ...extra };
}
