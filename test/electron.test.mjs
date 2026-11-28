// Loads the package in Electron's main process (the way VS Code's pty host uses node-pty).
// Uses ELECTRON_PATH, or the Electron in ~/vscodelil when present; skipped otherwise.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const candidates = [
  process.env.ELECTRON_PATH,
  join(homedir(), 'vscodelil/node_modules/electron/dist/Electron.app/Contents/MacOS/Electron'),
  join(homedir(), 'vscodelil/node_modules/electron/dist/electron'),
].filter(Boolean);
const electron = candidates.find((p) => existsSync(p));

test('works inside Electron main', { skip: !electron && 'no Electron binary found', timeout: 60000 }, async () => {
  const userData = mkdtempSync(join(tmpdir(), 'ptylil-electron-'));
  try {
    const env = { ...process.env };
    delete env.ELECTRON_RUN_AS_NODE;
    const child = spawn(electron, [join(here, 'electron-main.cjs'), `--user-data-dir=${userData}`], {
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    child.stdout.on('data', (d) => (out += d));
    child.stderr.on('data', (d) => (out += d));
    const code = await new Promise((r) => child.on('exit', r));
    assert.equal(code, 0, out);
    assert.match(out, /electron-pty: OK/);
    console.log(`# ${out.match(/electron-pty: OK.*/)[0]}`);
  } finally {
    rmSync(userData, { recursive: true, force: true });
  }
});
