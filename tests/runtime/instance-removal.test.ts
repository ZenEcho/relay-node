import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { join, resolve } from 'node:path';
import test, { type TestContext } from 'node:test';
import { promisify } from 'node:util';
import { managementSocket, saveJson } from '../../apps/worker/src/runtime/release.js';

const exec = promisify(execFile);
const terminal = String.raw`
import errno, json, os, pty, select, signal, sys, time

node, cli, home, dialog, arguments = sys.argv[1:]
prompts = [(label.encode(), answer.encode() + b'\n') for label, answer in json.loads(dialog)]
pid, master = pty.fork()
if pid == 0:
    env = dict(os.environ, RELAY_NODE_HOME=home, RELAY_NODE_NO_SERVICE='1')
    os.execve(node, [node, cli, *json.loads(arguments)], env)

output = b''
unmatched = b''
finished = False
try:
    deadline = time.monotonic() + 12
    while time.monotonic() < deadline:
        if not select.select([master], [], [], .1)[0]:
            continue
        try:
            chunk = os.read(master, 65536)
        except OSError as error:
            if error.errno != errno.EIO:
                raise
            break
        if not chunk:
            break
        output += chunk
        unmatched += chunk
        if prompts and prompts[0][0] in unmatched:
            label, answer = prompts.pop(0)
            unmatched = unmatched.split(label, 1)[1]
            os.write(master, answer)
    else:
        raise TimeoutError(repr(output))

    _, status = os.waitpid(pid, 0)
    finished = True
    sys.stdout.buffer.write(output)
    assert not prompts, f'Missing prompts: {prompts!r}'
    sys.exit(os.waitstatus_to_exitcode(status))
finally:
    if not finished:
        os.kill(pid, signal.SIGKILL)
        os.waitpid(pid, 0)
    os.close(master)
`;

async function fixture(t: TestContext) {
  const root = await mkdtemp('/tmp/relay-instance-removal-');
  t.after(() => rm(root, { recursive: true, force: true }));
  for (const instance of ['primary', 'secondary']) {
    const directory = join(root, instance);
    await mkdir(directory);
    await saveJson(join(directory, 'config.json'), {
      instance,
      consoleUrl: 'http://127.0.0.1:1',
      token: `relaynode.test.${instance}.fixture`,
    });
    await writeFile(join(directory, 'local.log'), instance);
  }
  await writeFile(join(root, 'shared-browser-marker'), 'shared');
  const instances = (await readdir(root, { withFileTypes: true })).filter((entry) => entry.isDirectory());
  const index = String(instances.findIndex((entry) => entry.name === 'primary') + 1);
  return {
    root,
    target: join(root, 'primary'),
    index,
    run(prompts: [string, string][], ...args: string[]) {
      return exec('python3', [
        '-c', terminal, process.execPath, resolve('dist/apps/worker/src/cli.js'),
        root, JSON.stringify(prompts), JSON.stringify(args),
      ], { timeout: 15000 });
    },
  };
}

test('the node menu deletes only the explicitly confirmed local instance', async (t) => {
  const { root, target, index, run } = await fixture(t);
  const openRemoval: [string, string][] = [['选择实例', index], ['请选择', '11']];
  const cancelled = await run([...openRemoval, ['输入实例名', 'secondary'], ['请选择', '0']]);
  assert.match(cancelled.stdout, /11\. 删除当前实例/);
  assert.equal(await readFile(join(target, 'local.log'), 'utf8'), 'primary');

  await run([...openRemoval, ['输入实例名', 'primary']]);
  assert.deepEqual((await readdir(root)).sort(), ['secondary', 'shared-browser-marker']);
  assert.equal(await readFile(join(root, 'secondary/local.log'), 'utf8'), 'secondary');
  assert.equal(await readFile(join(root, 'shared-browser-marker'), 'utf8'), 'shared');
});

test('an offline instance with cached unfinished orders cannot be removed', async (t) => {
  const { target, run } = await fixture(t);
  await saveJson(join(target, 'status.json'), {
    connected: true,
    control: { desiredState: 'paused' },
    blockers: [{ orderNo: 'unfinished' }],
  });
  await assert.rejects(run([], '--instance', 'primary', 'uninstall'), { code: 1, stdout: /订单/ });
  assert.equal(await readFile(join(target, 'local.log'), 'utf8'), 'primary');
});

test('an online instance that is taking orders, executing, or updating cannot be removed', async (t) => {
  const { target, run } = await fixture(t);
  const socketPath = await managementSocket(target);
  let activity: { control: object; inFlightCount: number };
  const server = createServer((client) => {
    client.once('data', () => {
      client.end(JSON.stringify({
        connected: true,
        instance: 'primary',
        blockers: [],
        ...activity,
      }) + '\n');
    });
  });
  await new Promise<void>((resolve, reject) => server.once('error', reject).listen(socketPath, resolve));
  t.after(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(socketPath, { force: true });
  });

  for (const { state, message } of [
    { state: { control: { desiredState: 'running' }, inFlightCount: 0 }, message: /暂停接单/ },
    { state: { control: { desiredState: 'paused' }, inFlightCount: 1 }, message: /订单|执行/ },
    { state: { control: { desiredState: 'paused', update: { phase: 'restarting' } }, inFlightCount: 0 }, message: /更新|维护/ },
  ]) {
    activity = state;
    await assert.rejects(run([], '--instance', 'primary', 'uninstall'), { code: 1, stdout: message });
    assert.equal(await readFile(join(target, 'local.log'), 'utf8'), 'primary');
  }
});
