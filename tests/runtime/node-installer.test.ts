import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';

async function fixture(t: TestContext, withSdkHelper: boolean) {
  const root = await mkdtemp('/tmp/relay-node-installer-');
  t.after(() => rm(root, { recursive: true, force: true }));
  const source = join(root, 'source');
  const commands = join(root, 'commands');
  await mkdir(join(source, 'runtime/bin'), { recursive: true });
  await mkdir(join(source, 'bin'));
  await mkdir(commands);
  await writeFile(
    join(source, 'runtime/bin/node'),
    '#!/bin/sh\nscript=${1##*/}\nshift\nprintf "%s %s\\n" "$script" "$*" >> "$TEST_ROOT/actions"\n',
    { mode: 0o755 },
  );
  if (withSdkHelper)
    await writeFile(
      join(source, 'bin/sdk-environment.sh'),
      '#!/bin/sh\n[ -z "${NODE_TOKEN-}" ] || exit 1\nprintf "sdk %s\\n" "$*" >> "$TEST_ROOT/actions"\n',
    );

  const bytes = execFileSync('tar', ['-czf', '-', '-C', source, '.']);
  await writeFile(join(root, 'package.tar.gz'), bytes);
  await writeFile(join(root, 'release.json'), '{"tag_name":"v1.0.0"}');
  await writeFile(
    join(root, 'SHA256SUMS'),
    `${createHash('sha256').update(bytes).digest('hex')}  relay-node-1.0.0-linux-x64.tar.gz\n`,
  );
  async function command(name: string, body: string) {
    await writeFile(join(commands, name), '#!/bin/sh\nset -eu\n' + body, { mode: 0o755 });
  }
  await command('uname', 'if [ "$1" = -s ]; then printf "Linux\\n"; else printf "x86_64\\n"; fi');
  await command('id', 'printf "1234\\n"');
  await command('curl', `
for argument do
  case "$argument" in
    */releases/latest) sample=release.json ;;
    */SHA256SUMS) sample=SHA256SUMS ;;
    */relay-node-1.0.0-linux-x64.tar.gz) sample=package.tar.gz ;;
  esac
done
cp "$TEST_ROOT/$sample" "$argument"
`);
  await command('sudo', 'test "$1" = --\nshift\nexec "$@"');
  await command('stat', 'case "$2" in %u:%a) printf "0:755\\n";; *) printf "0:0:755\\n";; esac');
  await command('install', `
if [ "$1" = -d ]; then
  shift 5
  /usr/bin/install -d "$@"
else
  shift 4
  /usr/bin/install "$@"
fi
`);
  await command('mv', 'test "$1" = -fT\nshift\nexec /bin/mv -f "$@"');
  const installer = await readFile(new URL('../../install.sh', import.meta.url), 'utf8');
  const script = join(root, 'install.sh');
  // The real system hierarchy and sudo are never reachable in this fixture.
  await writeFile(
    script,
    installer
      .replaceAll('/usr/local/lib', `${root}/usr/local/lib`)
      .replace('for parent in /usr /usr/local ', `for parent in ${root}/usr ${root}/usr/local `),
  );
  return {
    root,
    run(...args: string[]) {
      return spawnSync('/bin/sh', [script, ...args], {
        env: { PATH: commands + ':/usr/bin:/bin', TEST_ROOT: root, NODE_TOKEN: 'not-a-real-token' },
        encoding: 'utf8',
      });
    },
  };
}

test('an older verified release still installs a node and reports unsupported SDK-only setup', async (t) => {
  const { root, run } = await fixture(t, false);
  const install = run('--instance', 'main');
  assert.equal(install.status, 0, install.stderr);
  assert.match(install.stderr, /未包含 SDK 环境管理脚本/);
  const sdk = run('--sdk-only', '--instance', 'main');
  assert.equal(sdk.status, 1);
  assert.match(sdk.stderr, /未包含 SDK 环境管理脚本/);
  const actions = await readFile(join(root, 'actions'), 'utf8');
  assert.deepEqual(actions.match(/^cli\.js .*$/gm), ['cli.js install --instance main']);
});

test('SDK-only setup registers the selected instance and invokes only the installed helper', async (t) => {
  const { root, run } = await fixture(t, true);
  const sdk = run('--sdk-only', '--instance', 'node-test');
  assert.equal(sdk.status, 0, sdk.stderr);
  const actions = await readFile(join(root, 'actions'), 'utf8');
  assert.deepEqual(actions.trim().split('\n').slice(1), [
    'cli.js install-sdk-service --instance node-test',
    'sdk install',
  ]);
  assert.match(await readFile(join(root, 'usr/local/lib/relay-node/sdk-environment.sh'), 'utf8'), /sdk %s/);
});
