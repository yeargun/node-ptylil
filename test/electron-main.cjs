// Runs in Electron's main process (no window): loads the CJS build, spawns a shell in a pty,
// checks an echo round trip, a resize and the exit, then quits with 0 on success.
const { app } = require('electron');
const pty = require('../dist/node-pty.cjs');

function fail(why) {
  console.error(`electron-pty: FAIL ${why}`);
  app.exit(1);
}

app.whenReady().then(() => {
  const timer = setTimeout(() => fail(`timeout; output ${JSON.stringify(out.slice(-300))}`), 15000);
  let out = '';
  const t = pty.spawn('/bin/sh', [], { cols: 90, rows: 33, env: { PATH: process.env.PATH, PS1: '$ ' } });
  t.onData((d) => {
    out += d;
    if (out.includes('size=33 90') && !out.includes('size=50 120') && !t._resized) {
      t._resized = true;
      t.resize(120, 50);
      t.write('echo "size=$(stty size)"; exit 5\r');
    }
  });
  t.onExit(({ exitCode, signal }) => {
    clearTimeout(timer);
    if (!/size=33 90/.test(out)) return fail('no first size');
    if (!/size=50 120/.test(out)) return fail('no size after resize');
    if (exitCode !== 5 || signal !== 0) return fail(`exit ${exitCode}/${signal}`);
    console.log(`electron-pty: OK electron ${process.versions.electron} pid ${t.pid}`);
    app.exit(0);
  });
  t.write('echo "size=$(stty size)"\r');
});
