#!/usr/bin/env node
// Builds the native pty helper for this machine into prebuilds/<platform>-<arch>/pty-helper.
// LilScript (`--target native`) compiles src/helper/pty-helper.lil and links src/helper/pty.c
// with the system C compiler. Works on macOS and Linux; run it on each platform to add a prebuild.
//
//   node scripts/build-helper.mjs            (LILSCRIPT=/path/to/lilscript to pick the compiler)
import { execFileSync } from 'node:child_process';
import { copyFileSync, chmodSync, mkdirSync, existsSync, renameSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { homedir } from 'node:os';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const platform = process.platform;
if (platform !== 'darwin' && platform !== 'linux') {
  console.error(`pty-helper: ${platform} is not supported (unix ptys only; macOS and Linux)`);
  process.exit(1);
}
const compiler =
  process.env.LILSCRIPT ??
  [join(homedir(), 'lilscript/target/release/lilscript')].find((p) => existsSync(p)) ??
  'lilscript';

const buildDir = join(root, 'build');
mkdirSync(buildDir, { recursive: true });
const out = join(buildDir, 'pty-helper');
execFileSync(
  compiler,
  ['src/helper/pty-helper.lil', '--config', 'lilscript.helper.toml', '--target', 'native', '-o', out],
  { cwd: root, stdio: 'inherit' },
);

const dest = join(root, 'prebuilds', `${platform}-${process.arch}`);
mkdirSync(dest, { recursive: true });
// Copy then rename: overwriting a binary in place keeps macOS's cached code signature for the
// old inode, and the kernel then kills the new one with SIGKILL on launch.
const tmp = join(dest, `.pty-helper.${process.pid}`);
copyFileSync(out, tmp);
chmodSync(tmp, 0o755);
renameSync(tmp, join(dest, 'pty-helper'));
console.log(`pty-helper -> ${join('prebuilds', `${platform}-${process.arch}`, 'pty-helper')}`);
