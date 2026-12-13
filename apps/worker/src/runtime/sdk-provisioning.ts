import { execFile } from 'node:child_process';
import { lstat, writeFile } from 'node:fs/promises';
import { createConnection } from 'node:net';
import { dirname } from 'node:path';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const helper = '/usr/local/lib/relay-node/sdk-environment.sh';
const installTimeoutSeconds = 360;

export function sdkUnit(instance: string) {
  if (!/^[a-z][a-z0-9-]{0,19}$/.test(instance)) throw new Error('SDK 环境服务实例名无效');
  return `relay-node-sdk-${instance}`;
}

function setupHint(instance: string) {
  return `请在节点主机运行 sudo sh install.sh --sdk-only --instance ${instance}，授权补齐 SDK 环境`;
}

async function trustedHelper(instance: string) {
  if (process.getuid?.() !== 0) throw new Error('管理 SDK 环境需要管理员权限');
  for (let path = helper; path !== '/'; path = dirname(path)) {
    const info = await lstat(path).catch(() => null);
    // The worker can update its own release. Root only runs the copy installed by an administrator.
    if (!info || info.uid !== 0 || (info.mode & 0o022) || !(path === helper ? info.isFile() : info.isDirectory()))
      throw new Error(setupHint(instance));
  }
}

export async function registerSdkProvisioning(instance: string) {
  const unit = sdkUnit(instance);
  await trustedHelper(instance);
  await writeFile(
    `/etc/systemd/system/${unit}@.service`,
    `[Unit]
Description=Relay Node SDK environment installer
CollectMode=inactive-or-failed

[Service]
Type=oneshot
StandardInput=socket
StandardOutput=socket
StandardError=journal
TimeoutStartSec=${installTimeoutSeconds}
ExecStart=/bin/sh -c '/bin/sh ${helper} install </dev/null >&2 && echo OK || { echo ERROR; exit 1; }'
`,
  );
  await writeFile(
    `/etc/systemd/system/${unit}.socket`,
    `[Unit]
Description=Relay Node SDK environment installer socket

[Socket]
ListenStream=/run/${unit}.sock
Accept=yes
SocketUser=root
SocketGroup=relay-${instance}
SocketMode=0660
MaxConnections=1
RemoveOnStop=yes

[Install]
WantedBy=sockets.target
`,
  );
  await exec('systemctl', ['daemon-reload']);
  await exec('systemctl', ['enable', '--now', `${unit}.socket`]);
}

export async function uninstallSdkEnvironment(instance: string) {
  sdkUnit(instance);
  await trustedHelper(instance);
  return exec('/bin/sh', [helper, 'uninstall', '--instance', instance], {
    timeout: installTimeoutSeconds * 1000,
  });
}

export async function provisionSdkEnvironment(instance: string) {
  const unit = sdkUnit(instance);
  if (process.platform !== 'linux') throw new Error('请在节点主机安装 Chrome 或 Chromium');
  return new Promise<void>((resolve, reject) => {
    const socket = createConnection(`/run/${unit}.sock`);
    let response = '';
    socket.setTimeout((installTimeoutSeconds + 10) * 1000, () => socket.destroy(new Error('SDK 环境安装超时')));
    socket.setEncoding('utf8');
    socket.on('data', (chunk: string) => {
      response += chunk;
      if (response.length > 16) socket.destroy(new Error('SDK 环境安装响应无效'));
    });
    socket.once('end', () => {
      if (response === 'OK\n') resolve();
      else reject(new Error(`SDK 环境安装失败，请在节点主机运行 journalctl -u '${unit}@*.service' 查看日志`));
    });
    socket.once('error', (error: NodeJS.ErrnoException) => {
      reject(['ENOENT', 'ECONNREFUSED', 'EACCES'].includes(error.code || '') ? new Error(setupHint(instance)) : error);
    });
  });
}
