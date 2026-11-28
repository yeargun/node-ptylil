// Behaviour of @itslil/node-pty, each scenario also run against the original node-pty when
// it loads (a devDependency; its prebuilt addon), so the two are compared on the same inputs.
import { test, describe, after } from 'node:test';
import assert from 'node:assert/strict';
import { realpathSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { impls, originalError, lilPty, watch, run, delay, eventually, shellEnv } from './harness.mjs';

if (originalError) {
  console.log(`# original node-pty did not load, comparisons skipped: ${originalError.message}`);
}

const results = {}; // scenario -> impl -> observed value, compared at the end
function record(scenario, impl, value) {
  (results[scenario] ??= {})[impl] = value;
}

const live = new Set();
function track(term) {
  live.add(term);
  term.onExit(() => live.delete(term));
  return term;
}
after(() => {
  for (const t of live) t.kill('SIGKILL');
});

describe('API shape', () => {
  test('exports match node-pty', () => {
    for (const name of ['spawn', 'fork', 'createTerminal', 'open']) {
      assert.equal(typeof lilPty[name], 'function', name);
    }
    assert.ok('native' in lilPty);
  });

  test('IPty members and IDisposable events', async () => {
    const t = track(lilPty.spawn('/bin/sh', ['-c', 'exit 0'], { cols: 81, rows: 25 }));
    assert.equal(typeof t.pid, 'number');
    assert.ok(t.pid > 0);
    assert.equal(t.cols, 81);
    assert.equal(t.rows, 25);
    assert.equal(typeof t.process, 'string');
    assert.equal(t.handleFlowControl, false);
    for (const m of ['write', 'resize', 'clear', 'kill', 'pause', 'resume', 'onData', 'onExit']) {
      assert.equal(typeof t[m], 'function', m);
    }
    const d = t.onData(() => {});
    assert.equal(typeof d.dispose, 'function');
    d.dispose();
    d.dispose(); // idempotent
    await new Promise((r) => t.onExit(r));
  });

  test('argument validation as node-pty', () => {
    assert.throws(() => lilPty.spawn('/bin/sh', 'a b', {}), /args as a string is not supported on unix/);
    assert.throws(() => lilPty.spawn('/bin/sh', [], { cols: '80' }), /cols must be a number \(not a string\)/);
    assert.throws(() => lilPty.spawn('/bin/sh', [], { cwd: 5 }), /cwd must be a string/);
    const t = track(lilPty.spawn('/bin/sh', ['-c', 'sleep 1'], {}));
    assert.throws(() => t.resize(0, 10), /resizing must be done using positive cols and rows/);
    assert.throws(() => t.resize(10, NaN), /resizing must be done using positive cols and rows/);
    t.kill('SIGKILL');
  });

  test('a disposed listener stops receiving data', async () => {
    const t = track(lilPty.spawn('/bin/sh', ['-c', 'echo one; sleep 0.3; echo two'], {}));
    let first = '';
    let all = '';
    const d = t.onData((s) => {
      first += s;
      if (first.includes('one')) d.dispose();
    });
    t.onData((s) => (all += s));
    await new Promise((r) => t.onExit(r));
    assert.match(all, /two/);
    assert.doesNotMatch(first, /two/);
  });
});

for (const { name, pty } of impls) {
  describe(name, () => {
    test('zsh -l: echo round trip, stty size, resize, tput cols', async () => {
      const t = track(pty.spawn('/bin/zsh', ['-l'], { name: 'xterm-256color', cols: 80, rows: 24, env: shellEnv() }));
      const w = watch(t);
      assert.equal((await run(t, w, 'echo round-$((40+2))')).trim(), 'round-42');
      assert.equal((await run(t, w, 'stty size')).trim(), '24 80');
      t.resize(132, 43);
      assert.equal(t.cols, 132);
      assert.equal(t.rows, 43);
      assert.equal((await run(t, w, 'stty size')).trim(), '43 132');
      assert.equal((await run(t, w, 'tput cols')).trim(), '132');
      record('zsh sizes', name, [t.cols, t.rows]);
      t.write('exit\r');
      const e = await w.exited();
      assert.equal(e.exitCode, 0);
      record('zsh exit', name, e);
    });

    test('bash: round trip, the child gets SIGWINCH on resize', async () => {
      const t = track(pty.spawn('bash', ['--norc', '--noprofile'], { cols: 100, rows: 30, env: shellEnv({ PS1: '$ ' }) }));
      const w = watch(t);
      assert.equal((await run(t, w, 'echo bash-ok')).trim(), 'bash-ok');
      const from = w.mark();
      t.write(`trap 'echo "WIN""CH $(stty size)"' WINCH; echo "trap""-set"\r`);
      await w.output(/trap-set/, from);
      const before = w.mark();
      t.resize(70, 20);
      const m = await w.output(/WINCH (\d+ \d+)/, before);
      assert.equal(m[1], '20 70');
      record('bash winch', name, m[1]);
      t.write('exit 3\r');
      const e = await w.exited();
      assert.equal(e.exitCode, 3);
      record('bash exit 3', name, e);
    });

    test('UTF-8 and wide characters in both directions', async () => {
      const t = track(pty.spawn('bash', ['--norc', '--noprofile'], { env: shellEnv({ PS1: '$ ' }) }));
      const w = watch(t);
      const text = 'héllo 中文 日本語 🙂 ü';
      assert.equal((await run(t, w, `echo '${text}'`)).trim(), text);
      // Many multibyte characters cross chunk boundaries: no replacement characters.
      const many = await run(t, w, `for i in $(seq 1 400); do printf '中文🙂é'; done; echo`);
      assert.equal(many.trim(), '中文🙂é'.repeat(400));
      assert.ok(!w.state.text.includes('�'));
      record('utf8', name, text);
      t.kill('SIGKILL');
      await w.exited();
    });

    test('10 MB of output: throughput', async () => {
      const size = 10 * 1024 * 1024;
      const t = track(pty.spawn('/bin/sh', ['-c', `head -c ${size} /dev/zero | LC_ALL=C tr '\\0' x`], { env: shellEnv() }));
      let bytes = 0;
      const start = process.hrtime.bigint();
      t.onData((d) => (bytes += d.length));
      const e = await new Promise((r) => t.onExit(r));
      const seconds = Number(process.hrtime.bigint() - start) / 1e9;
      assert.equal(e.exitCode, 0);
      assert.equal(bytes, size);
      const rate = size / 1024 / 1024 / seconds;
      console.log(`# ${name}: 10 MB in ${seconds.toFixed(3)} s = ${rate.toFixed(1)} MB/s`);
      record('throughput MB/s', name, Number(rate.toFixed(1)));
    });

    test('exit code and signal', async () => {
      const codes = {};
      const t1 = track(pty.spawn('/bin/sh', ['-c', 'exit 7'], {}));
      codes.exit7 = await new Promise((r) => t1.onExit(r));
      for (const sig of ['SIGTERM', 'SIGKILL', undefined]) {
        const t = track(pty.spawn('/bin/sh', ['-c', 'sleep 5; echo never'], {}));
        await delay(150);
        t.kill(sig);
        codes[sig ?? 'default'] = await new Promise((r) => t.onExit(r));
      }
      assert.deepEqual(codes.exit7, { exitCode: 7, signal: 0 });
      assert.deepEqual(codes.SIGTERM, { exitCode: 0, signal: 15 });
      assert.deepEqual(codes.SIGKILL, { exitCode: 0, signal: 9 });
      assert.deepEqual(codes.default, { exitCode: 0, signal: 1 }); // SIGHUP
      record('exit codes', name, codes);
    });

    test('process: the foreground process name', async () => {
      const t = track(pty.spawn('/bin/zsh', ['-l'], { env: shellEnv() }));
      const w = watch(t);
      await run(t, w, 'true');
      assert.equal(await eventually(() => t.process === 'zsh' && t.process, 'zsh'), 'zsh');
      t.write('sleep 5\r');
      assert.equal(await eventually(() => t.process === 'sleep' && t.process, 'sleep'), 'sleep');
      t.write('\x03'); // ^C: SIGINT to the foreground group
      assert.equal(await eventually(() => t.process === 'zsh' && t.process, 'zsh again'), 'zsh');
      record('process', name, ['zsh', 'sleep', 'zsh']);
      t.write('exit\r');
      await w.exited();
    });

    test('env, cwd and TERM reach the child', async () => {
      const dir = realpathSync(mkdtempSync(join(tmpdir(), 'ptylil-')));
      try {
        const t = track(
          pty.spawn('/bin/sh', ['-c', 'echo "cwd=$(pwd) foo=$FOO term=$TERM pwd=$PWD tty=$(test -t 0 && echo yes)"'], {
            name: 'xterm-test',
            cwd: dir,
            env: { PATH: process.env.PATH, FOO: 'bar baz' },
          }),
        );
        const w = watch(t);
        await w.exited();
        const line = w.state.text.trim();
        assert.equal(line, `cwd=${dir} foo=bar baz term=xterm-test pwd=${dir} tty=yes`);
        record('env/cwd', name, line.replace(dir, '<dir>').replace(dir, '<dir>'));
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });

    test('flow control: XOFF pauses output, XON resumes it', async () => {
      const t = track(
        pty.spawn('/bin/sh', ['-c', 'i=0; while [ $i -lt 4000 ]; do echo line$i; i=$((i+1)); sleep 0.001; done'], {
          handleFlowControl: true,
        }),
      );
      const w = watch(t);
      await w.output(/line20\b/);
      t.write('\x13'); // flowControlPause: intercepted, not sent to the child
      await delay(100); // let what was already in flight arrive
      const paused = w.state.bytes;
      await delay(400);
      assert.equal(w.state.bytes, paused, 'no data while paused');
      t.write('\x11');
      const from = w.mark();
      await w.output(/line\d+/, from);
      assert.ok(w.state.bytes > paused, 'data again after resume');
      // pause()/resume() directly do the same.
      t.pause();
      await delay(100);
      const paused2 = w.state.bytes;
      await delay(300);
      assert.equal(w.state.bytes, paused2);
      t.resume();
      await w.output(/line\d+/, w.mark());
      record('flow control', name, 'paused+resumed');
      t.kill('SIGKILL');
      await w.exited();
    });

    test('a missing program reports a failure exit', async () => {
      const t = track(pty.spawn('/nonexistent/program-xyz', [], {}));
      const w = watch(t);
      const e = await w.exited();
      assert.notEqual(e.exitCode, 0);
      record('missing program exit', name, e.exitCode !== 0);
    });
  });
}

describe('differential', () => {
  test('both implementations observed the same results', { skip: impls.length < 2 && 'original node-pty not loaded' }, () => {
    for (const [scenario, byImpl] of Object.entries(results)) {
      if (scenario === 'throughput MB/s') continue;
      const [a, b] = impls.map((i) => byImpl[i.name]);
      assert.deepEqual(a, b, scenario);
    }
    const tp = results['throughput MB/s'] ?? {};
    console.log(`# throughput MB/s: ${JSON.stringify(tp)}`);
  });
});
