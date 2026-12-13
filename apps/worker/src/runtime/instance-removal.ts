import { execFile } from 'node:child_process';
import { lstat, readFile, rm } from 'node:fs/promises';
import { createConnection } from 'node:net';
import { basename, join } from 'node:path';
import { promisify } from 'node:util';
import { jsonFile, managementSocket } from './release.js';
import { sdkUnit } from './sdk-provisioning.js';

const exec = promisify(execFile);

export async function installedInstance(root: string, name: string) {
  const directory = await lstat(root);
  if (!directory.isDirectory() || basename(root) !== name || !/^[a-z][a-z0-9-]{0,19}$/.test(name))
    throw new Error('本地实例目录无效');
  const config = await jsonFile<{ instance: string }>(join(root, 'config.json'));
  if (config.instance !== name) throw new Error('本地配置与所选实例不匹配');
  return directory;
}

async function readUnitFile(path: string) {
  try {
    if (!(await lstat(path)).isFile()) throw new Error('实例的服务文件无效');
    return await readFile(path, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}

async function stopSystemd(root: string, name: string) {
  if (process.getuid?.() !== 0) throw new Error('删除实例需要管理员权限');
  const directory = '/etc/systemd/system';
  const worker = `relay-node-${name}.service`;
  const sdk = sdkUnit(name);
  const sdkSocket = `${sdk}.socket`;
  const paths = [worker, sdkSocket, `${sdk}@.service`].map((unit) => join(directory, unit));
  const [workerFile, socketFile] = await Promise.all(paths.map(readUnitFile));
  if (workerFile !== undefined && !workerFile.split('\n').includes(`ExecStart=/bin/sh "${root}/launcher.sh" "${root}"`))
    throw new Error('系统服务与所选实例目录不匹配');
  if (socketFile !== undefined && !socketFile.split('\n').includes(`ListenStream=/run/${sdk}.sock`))
    throw new Error('SDK 服务与所选实例不匹配');

  for (const [unit, file] of [[sdkSocket, socketFile], [worker, workerFile]] as const) {
    const { stdout } = await exec('systemctl', ['show', '--property=FragmentPath,ActiveState', unit]);
    const fields = stdout.split('\n');
    const fragment = fields.find((line) => line.startsWith('FragmentPath='))?.slice('FragmentPath='.length);
    const stopped = fields.includes('ActiveState=inactive') || fields.includes('ActiveState=failed');
    if ((fragment && fragment !== join(directory, unit)) || (file === undefined && !stopped))
      throw new Error(`系统服务 ${unit} 与所选实例不匹配`);
  }
  if (socketFile !== undefined) await exec('systemctl', ['disable', '--now', sdkSocket]);
  if (workerFile !== undefined) await exec('systemctl', ['disable', '--now', worker]);
  return paths;
}

async function stopLaunchd(root: string, name: string) {
  const label = `com.relay.node.${name}`;
  const path = join(process.env.HOME!, 'Library/LaunchAgents', `${label}.plist`);
  const service = `gui/${process.getuid!()}/${label}`;
  const plist = await readUnitFile(path);
  if (plist !== undefined) {
    const { stdout } = await exec('plutil', ['-extract', 'ProgramArguments.2', 'raw', '-o', '-', path]);
    if (stdout.trimEnd() !== root) throw new Error('系统服务与所选实例目录不匹配');
  } else {
    try {
      await exec('launchctl', ['print', service]);
    } catch (error) {
      if ((error as { code?: number }).code === 113) return [];
      throw error;
    }
    throw new Error('缺少所选实例的服务文件');
  }
  try {
    await exec('launchctl', ['bootout', service]);
  } catch (error) {
    // launchctl can report an already unloaded job as ESRCH or ENOENT-like 113.
    const { code } = error as { code?: number };
    if (code !== 3 && code !== 113) throw error;
  }
  return [path];
}

async function assertSocketStopped(path: string) {
  await new Promise<void>((resolve, reject) => {
    const socket = createConnection(path);
    socket.once('connect', () => socket.destroy(new Error('节点进程仍在运行，请停止后再删除')));
    socket.once('error', (error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT' || error.code === 'ECONNREFUSED') resolve();
      else reject(error);
    });
    socket.setTimeout(1000, () => socket.destroy(new Error('无法确认节点进程已停止')));
  });
}

export async function removeLocalInstance(root: string, name: string) {
  const directory = await installedInstance(root, name);
  const socket = await managementSocket(root);
  const managesService = !process.env.RELAY_NODE_NO_SERVICE;
  let serviceFiles: string[] = [];
  if (managesService) {
    if (process.platform === 'linux') serviceFiles = await stopSystemd(root, name);
    else if (process.platform === 'darwin') serviceFiles = await stopLaunchd(root, name);
    else throw new Error('此系统不支持删除节点实例');
  }

  await assertSocketStopped(socket);
  const current = await installedInstance(root, name);
  if (current.dev !== directory.dev || current.ino !== directory.ino)
    throw new Error('实例目录已变更，已停止删除');
  for (const file of serviceFiles) await rm(file, { force: true });
  if (managesService && process.platform === 'linux') await exec('systemctl', ['daemon-reload']);
  try {
    const info = await lstat(socket);
    if (info.isSocket() && info.uid === directory.uid) await rm(socket, { force: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  await rm(root, { recursive: true });
}
