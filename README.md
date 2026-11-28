# @itslil/node-pty

[node-pty](https://github.com/microsoft/node-pty)'s API (1.2.0-beta, the version VS Code uses),
reimplemented in LilScript. It is a drop-in replacement for unix ptys. You can use it from
JavaScript through the npm dist (ESM + CJS + d.ts), or from LilScript as a source package.

There is no Node addon, so nothing is built against Node or Electron headers. The terminal is a
small native executable, `pty-helper`. It is written in LilScript (`--target native`), with about
400 lines of C for the system calls LilScript cannot make itself.

## Use from JavaScript

```js
import * as pty from '@itslil/node-pty';          // or: const pty = require('@itslil/node-pty')

const term = pty.spawn('/bin/zsh', ['-l'], {
  name: 'xterm-256color', cols: 80, rows: 24, cwd: process.env.HOME, env: process.env,
});
const sub = term.onData((data) => process.stdout.write(data));
term.onExit(({ exitCode, signal }) => console.log('exit', exitCode, signal));
term.write('ls\r');
term.resize(120, 40);            // TIOCSWINSZ: the shell gets SIGWINCH
console.log(term.pid, term.process); // the foreground process, e.g. "zsh" or "vim"
sub.dispose();
term.kill();                     // SIGHUP by default, like node-pty
```

The exports match node-pty's: `spawn`, `fork`, `createTerminal`, `open` (unsupported, throws),
and `native` (null). `IPty` has `pid`, `cols`, `rows`, `process`, `handleFlowControl`,
`onData`, `onExit`, `write`, `resize`, `clear`, `kill(signal?)`, `pause` and `resume`.
All options are supported: `name`, `cols`, `rows`, `cwd`, `env`, `encoding` (`null` gives
Buffers), `handleFlowControl`, `flowControlPause`, `flowControlResume`, `uid` and `gid`.
Types are in `types/node-pty.d.ts`, with the same shapes as upstream.

Electron: it works in the main process and in utility processes. Inside an asar, the helper
is looked up in `app.asar.unpacked/`, so unpack `prebuilds/` (for example with electron-builder's
`asarUnpack`). `NODE_PTY_LIL_HELPER=/path/to/pty-helper` overrides the lookup.

## Use from LilScript

```toml
# lilscript.toml
[dependencies]
node-pty = { path = "node_modules/@itslil/node-pty", version = "^1.2", abi = 1 }
```

```lil
import { spawn } from "node-pty";
JsValue term = spawn("/bin/sh", JS.array("-c", "echo hi"), JS.object());
```

The package's entry is `src/index.lil` (see `lilscript.toml`). The helper is still the
prebuilt executable from `prebuilds/`.

## Platforms

| platform | status |
| --- | --- |
| macOS arm64 | prebuilt (`prebuilds/darwin-arm64/pty-helper`), tested |
| macOS x64, Linux x64/arm64 | portable code (openpty from `<util.h>` / `<pty.h>`, `/proc` for `process`); build with `npm run build:helper` on that machine |
| Windows | not supported (no ConPTY/winpty) |

`npm run build` builds the helper for this machine into `prebuilds/<platform>-<arch>/`, then
builds the dist. It needs the LilScript compiler (`LILSCRIPT=...`, default
`~/lilscript/target/release/lilscript`) and a C compiler.

## Design

The helper owns the pty, and the process Node spawns *is* the shell:

1. Node spawns `pty-helper <cols> <rows> <utf8> <cwd> <file> args…` with `detached: true`,
   which calls setsid, and with four pipes.
2. The helper calls `openpty` with node-pty's termios settings (IUTF8 included), then forks.
3. The parent makes the slave its controlling tty (`TIOCSCTTY`), puts it on 0/1/2, chdirs and
   `execvp`s the program. `pty.pid`, `kill()` and the exit code and signal therefore come
   straight from `child_process`.
4. The forked relay moves bytes between the pipes and the master with non-blocking poll and
   backpressure. It speaks a line protocol on fd 3:
   - `R cols rows pw ph`: resize, done with `TIOCSWINSZ`.
   - `Q`: query.
   - `P name`: the foreground process (`tcgetpgrp` plus its name), sent when it changes and
     checked every 100 ms.
   - `T path`: the slave's device path.
5. When the shell exits, the relay drains the output and closes.

The JS side, `src/index.lil` built with `--target js-module`, follows node-pty's
`UnixTerminal`: validation, env sanitising, `PWD`/`TERM`, flow-control interception, the
200 ms output drain before `onExit`, and SIGHUP on `kill()`.

## Differences from node-pty

- `process` is refreshed every 100 ms rather than read synchronously on each access, so it can
  lag by up to one tick. Until the first report it is the spawned file's name.
- `open()` is not supported.
- When `exec` fails, the child prints `execvp(3) failed.: <reason>` on the terminal and exits
  with code 1. node-pty exits with code 1 and prints nothing.
- There is one extra process per terminal (the relay) and one hop through pipes. Throughput is
  about the same: 10 MB at about 24 MB/s here, while node-pty measured 14 to 24 MB/s across runs
  (`npm test` prints both).

## Tests

`npm test` runs `node --test`. The tests cover zsh and bash round trips, `stty size` and
`tput cols` across resize, SIGWINCH, UTF-8 and wide characters, 10 MB throughput, exit codes
and signals, `process` during `sleep 5`, env, cwd and TERM, flow control, the API shape, and
a run inside Electron's main process. Each scenario also runs against the real `node-pty`
(a devDependency), and the observed results must be equal.

## License

MIT. Derived from node-pty's API and behaviour; see NOTICE.md.
