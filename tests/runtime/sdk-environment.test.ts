import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';

async function fixture(t: TestContext, arch = 'x86_64') {
  const root = await mkdtemp('/tmp/relay-sdk-environment-');
  t.after(() => rm(root, { recursive: true, force: true }));
  for (const name of ['commands', 'browser', 'dpkg', 'instances', 'units']) await mkdir(join(root, name));

  const source = await readFile(new URL('../../bin/sdk-environment.sh', import.meta.url), 'utf8');
  // Redirect every host path before running the shell with a fake package manager.
  const script = join(root, 'sdk-environment.sh');
  await writeFile(
    script,
    source
      .replaceAll('/var/lib/relay-node-sdk', join(root, 'sdk-state'))
      .replaceAll('/var/lib/relay-node', join(root, 'instances'))
      .replaceAll('/var/lib/dpkg/info', join(root, 'dpkg'))
      .replaceAll('/etc/systemd/system', join(root, 'units'))
      .replaceAll('/usr/bin/', join(root, 'browser') + '/')
      .replaceAll('/snap/bin/', join(root, 'browser/snap') + '/')
      .replaceAll('/Applications/', join(root, 'browser/Applications') + '/'),
  );
  async function command(name: string, body: string) {
    await writeFile(join(root, 'commands', name), '#!/bin/sh\nset -eu\n' + body, { mode: 0o755 });
  }
  await command('id', 'printf "0\\n"');
  await command('uname', 'if [ "$1" = -s ]; then printf "Linux\\n"; else printf "%s\\n" "$TEST_ARCH"; fi');
  await command('flock', 'exit 0');
  await command('curl', 'for last do :; done; touch "$last"');
  await command('stat', 'cat "$3"');
  await command('dpkg-query', `
for package do :; done
[ -f "$TEST_ROOT/dpkg/$package.list" ] || exit 1
printf '%s installed' "$package"
`);
  await command('apt-get', `
printf '%s\n' "$*" >> "$TEST_ROOT/apt.log"
action=$3
for package do :; done
case "$package" in */google-chrome.deb) package=google-chrome-stable ;; esac
case "$action" in
  install)
    printf 'install-generation-1\n' > "$TEST_ROOT/dpkg/$package.list"
    touch "$TEST_ROOT/browser/$package"
    chmod +x "$TEST_ROOT/browser/$package"
    ;;
esac
`);
  await command('dpkg', `
printf '%s\n' "$*" >> "$TEST_ROOT/apt.log"
[ "$1" = --remove ]
rm "$TEST_ROOT/dpkg/$2.list" "$TEST_ROOT/browser/$2"
`);
  return {
    root,
    run(...args: string[]) {
      return spawnSync('/bin/sh', [script, ...args], {
        env: { PATH: join(root, 'commands') + ':/usr/bin:/bin', TEST_ROOT: root, TEST_ARCH: arch },
        encoding: 'utf8',
      });
    },
  };
}

test('SDK setup skips an existing browser and preserves it during removal', async (t) => {
  const { root, run } = await fixture(t);
  await writeFile(join(root, 'browser/chromium'), '', { mode: 0o755 });
  assert.equal(run('install').status, 0);
  assert.match(run('uninstall').stdout, /已保留/);
  assert.equal(run('status').status, 0);
  await assert.rejects(readFile(join(root, 'apt.log')), { code: 'ENOENT' });
});

test('SDK removal protects other installed instances and removes only the recorded browser', async (t) => {
  const { root, run } = await fixture(t);
  const install = run('install');
  assert.equal(install.status, 0, install.stderr);
  assert.match(install.stdout, /已安装 Chrome/);
  await writeFile(join(root, 'units/relay-node-second.service'), 'ExecStart=/bin/sh "/alt/launcher.sh" "/alt"\n');
  const blocked = run('uninstall', '--instance', 'main');
  assert.equal(blocked.status, 1);
  assert.match(blocked.stderr, /节点 second/);
  assert.equal(run('status').status, 0);
  await rm(join(root, 'units/relay-node-second.service'));
  await mkdir(join(root, 'instances/main'));
  await writeFile(join(root, 'instances/main/config.json'), '{}');
  const uninstall = run('uninstall', '--instance', 'main');
  assert.equal(uninstall.status, 0, uninstall.stderr);
  const aptLog = await readFile(join(root, 'apt.log'), 'utf8');
  assert.match(aptLog, /install .*google-chrome\.deb/);
  assert.match(aptLog, /--remove google-chrome-stable/);
  assert.equal(run('status').status, 1);
});

test('SDK setup uses the ARM64 package and preserves an externally replaced browser', async (t) => {
  const { root, run } = await fixture(t, 'aarch64');
  const install = run('install');
  assert.equal(install.status, 0, install.stderr);
  await writeFile(join(root, 'dpkg/chromium.list'), 'install-generation-2\n');
  const uninstall = run('uninstall');
  assert.equal(uninstall.status, 1);
  assert.match(uninstall.stderr, /软件包已发生变化/);
  const aptLog = await readFile(join(root, 'apt.log'), 'utf8');
  assert.match(aptLog, /install .*chromium/);
  assert.doesNotMatch(aptLog, /remove/);
  assert.equal(run('status').status, 0);
});
