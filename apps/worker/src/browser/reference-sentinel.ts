import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import dns from 'node:dns/promises';
import { isIP } from 'node:net';
import { isAbsolute } from 'node:path';
import { availableParallelism } from 'node:os';
import { access, stat } from 'node:fs/promises';
import { constants } from 'node:fs';
import { StringDecoder } from 'node:string_decoder';
import type { Cookie, RuntimeContext } from '../../../../packages/contracts/src/execution.js';
import {
  executionAborted,
  executionOperation,
  throwIfExecutionAborted,
} from '../../../../packages/runtime/src/cancellation.js';
import type { SentinelAuthorizer, SentinelRequest } from '../../../../packages/contracts/src/sentinel.js';
import { startSdkProxy } from '../transport/browser-proxy.js';

export type ReferenceSentinelOptions = {
  // Pinned packaged runtime, or an explicitly configured trusted local bridge.
  bridgePath: string;
  version?: string;
  timeoutMs?: number;
};

const OUTPUT_LIMIT = 512 * 1024;
// 桥的 error 字符串只用于分类，永远不外带：固定码表 + 内容指纹。日志里既不用靠
// "BRIDGE_RUNTIME_ERROR" 猜（起不来 / 代理构造失败 / 资产加载失败 / 驱动解码失败
// 全被压成同一个码），也不会把桥的私有输出、路径或凭据带进审计。
const bridgeFaults: readonly (readonly [RegExp, string])[] = [
  [/^bad args json/i, 'BRIDGE_ARGS_INVALID'],
  [/^ProxyAgent/i, 'BRIDGE_PROXY_AGENT'],
  [/^bootstrap:/i, 'BRIDGE_BOOTSTRAP'],
  [/^sdk\.__proto2/i, 'BRIDGE_SDK_PROTO'],
  [/^sdk:/i, 'BRIDGE_SDK_LOAD'],
  [/^proto2:/i, 'BRIDGE_PROTO'],
  [/^driver decode:/i, 'BRIDGE_DRIVER_DECODE'],
  [/^fatal:/i, 'BRIDGE_FATAL'],
];
// 起不来、资产读一半、内存/进程数不够：主机级偶发，换一次重试通常就过。
// 参数、协议、驱动解码是确定性错误，同一份输入重试只会重复同一次失败。
const transientFaults = new Set([
  'TIMEOUT',
  'UPSTREAM_TIMEOUT',
  'UPSTREAM_UNAVAILABLE',
  'BRIDGE_RUNTIME_ERROR',
  'BRIDGE_PROXY_AGENT',
  'BRIDGE_BOOTSTRAP',
  'BRIDGE_SDK_LOAD',
  'DRIVER_CHALLENGE_MISSING',
  'BRIDGE_FATAL',
]);
function bridgeFault(value: unknown): { reason: string; fingerprint?: string } {
  if (typeof value !== 'string') return { reason: 'BRIDGE_RUNTIME_ERROR' };
  const text = value.trim();
  const reason = bridgeFaults.find(([pattern]) => pattern.test(text))?.[1] ?? 'BRIDGE_RUNTIME_ERROR';
  const fingerprint = createHash('sha256').update(text).digest('hex').slice(0, 8);
  return { reason, fingerprint };
}
function failure(reason: string, fingerprint?: string): Error {
  // Never include bridge output, arguments, credentials or its private path.
  return Object.assign(new Error('参考 Sentinel 授权未完成：' + reason), {
    code: 'SENTINEL_AUTH_REQUIRED',
    runtimeDiagnostic: {
      component: 'reference_bridge',
      reason,
      ...(fingerprint ? { fingerprint } : {}),
      retryable: transientFaults.has(reason),
    },
  });
}
function validHeader(value: unknown): value is string {
  return typeof value === 'string' && !!value.trim() && value.length <= 100000 && !/[\r\n\0]/.test(value);
}
function header(context: RuntimeContext, name: string) {
  const entries = Object.entries(context.environment.headers).filter(([key]) => key.toLowerCase() === name);
  if (entries.some(([, value]) => value !== entries[0][1])) throw failure('PROFILE_BINDING');
  return entries[0]?.[1];
}
function platformFor(ua: string) {
  if (/Android/i.test(ua))
    return {
      platform: 'Linux armv8l',
      platformLabel: 'Android',
      maxTouchPoints: 1,
    };
  if (/iPhone|iPad|iPod/i.test(ua))
    return {
      platform: /iPad/.test(ua) ? 'iPad' : 'iPhone',
      platformLabel: 'iOS',
      maxTouchPoints: 1,
    };
  if (/Windows/i.test(ua)) return { platform: 'Win32', platformLabel: 'Windows', maxTouchPoints: 0 };
  if (/Macintosh|Mac OS X/i.test(ua))
    return { platform: 'MacIntel', platformLabel: 'macOS', maxTouchPoints: 0 };
  if (/Linux|X11/i.test(ua))
    return {
      platform: 'Linux x86_64',
      platformLabel: 'Linux',
      maxTouchPoints: 0,
    };
  throw failure('PROFILE_BINDING');
}
function matchesPath(path: string, cookiePath: string) {
  return (
    path === cookiePath ||
    (path.startsWith(cookiePath) && (cookiePath.endsWith('/') || path[cookiePath.length] === '/'))
  );
}
function cookieHeader(cookies: Cookie[], page: URL, deviceId: string) {
  const selected = cookies
    .filter((cookie) => {
      const domain = String(cookie.domain || '')
        .replace(/^\./, '')
        .toLowerCase();
      const path = cookie.path || '/';
      return (
        domain === page.hostname &&
        path.startsWith('/') &&
        matchesPath(page.pathname, path) &&
        (!cookie.secure || page.protocol === 'https:') &&
        (cookie.expires === undefined ||
          cookie.expires === 0 ||
          cookie.expires === -1 ||
          (Number.isFinite(cookie.expires) && cookie.expires > Date.now() / 1000))
      );
    })
    .sort((a, b) => (b.path || '/').length - (a.path || '/').length);
  for (const cookie of selected) {
    if (
      !/^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/.test(cookie.name) ||
      typeof cookie.value !== 'string' ||
      /[\x00-\x20\x7f;]/.test(cookie.value)
    )
      throw failure('COOKIE_BINDING');
    if (cookie.name === 'oai-did' && cookie.value !== deviceId) throw failure('COOKIE_BINDING');
  }
  if (!selected.some((cookie) => cookie.name === 'oai-did'))
    selected.push({ name: 'oai-did', value: deviceId, domain: page.hostname });
  const value = selected.map((cookie) => cookie.name + '=' + cookie.value).join('; ');
  if (Buffer.byteLength(value) > 100000) throw failure('COOKIE_BINDING');
  return value;
}
function bound(context: RuntimeContext, request: SentinelRequest) {
  const environment = context.environment;
  if (
    !request ||
    !context.accountId ||
    request.accountId !== context.accountId ||
    request.environmentId !== environment.id ||
    request.deviceId !== environment.deviceId ||
    !/^[a-zA-Z0-9_-]{1,128}$/.test(request.deviceId) ||
    request.observerFlow !== 'chatgpt_checkout' ||
    !['chatgpt_checkout', 'checkout_session_approval'].includes(request.flow)
  )
    throw failure('IDENTITY_BINDING');
  if (
    (context.session?.account?.id && context.session.account.id !== context.accountId) ||
    (context.session?.account?.account_id && context.session.account.account_id !== context.accountId)
  )
    throw failure('IDENTITY_BINDING');
  let page: URL;
  try {
    page = new URL(request.pageUrl);
  } catch {
    throw failure('PAGE_BINDING');
  }
  if (page.origin !== 'https://chatgpt.com' || page.username || page.password || page.hash)
    throw failure('PAGE_BINDING');
  return page;
}

async function runBridge(
  path: string,
  input: object,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<unknown> {
  throwIfExecutionAborted(signal);
  return new Promise((resolve, reject) => {
    let result = '',
      outputBytes = 0,
      stopping = false,
      finished = false,
      reason: Error | undefined;
    const decoder = new StringDecoder('utf8');
    let killTimer: ReturnType<typeof setTimeout> | undefined;
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      SENTINEL_CURL_DAEMON_DIR: ' ',
    };
    delete env.SENTINEL_DAEMON_SOCKET;
    delete env.SENTINEL_CURL_DAEMON_SOCKET;
    const child = spawn(process.execPath, [path], {
      stdio: ['pipe', 'pipe', 'pipe'],
      detached: process.platform !== 'win32',
      env,
    });
    const kill = (signal: NodeJS.Signals) => {
      if (!child.pid) return;
      try {
        if (process.platform !== 'win32') process.kill(-child.pid, signal);
        else child.kill(signal);
      } catch {}
    };
    const stop = (error: Error) => {
      if (finished || stopping) return;
      reason = error;
      stopping = true;
      kill('SIGTERM');
      killTimer = setTimeout(() => kill('SIGKILL'), 250);
    };
    const timer = setTimeout(() => stop(failure('TIMEOUT')), timeoutMs);
    const abort = () => stop(executionAborted());
    signal?.addEventListener('abort', abort, { once: true });
    if (signal?.aborted) abort();
    const complete = (error?: Error) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      clearTimeout(killTimer);
      signal?.removeEventListener('abort', abort);
      // Reference transports can launch a helper; reap any remaining process
      // group members after the one-shot bridge exits as well as on timeout.
      kill('SIGKILL');
      if (error) reject(error);
      else {
        result += decoder.end();
        try {
          resolve(JSON.parse(result));
        } catch {
          reject(failure('OUTPUT_INVALID'));
        }
      }
      result = '';
    };
    child.stdout.on('data', (chunk: Buffer) => {
      outputBytes += chunk.length;
      if (outputBytes > OUTPUT_LIMIT) stop(failure('OUTPUT_LIMIT'));
      else if (!stopping) result += decoder.write(chunk);
    });
    child.stderr.on('data', (chunk: Buffer) => {
      outputBytes += chunk.length;
      if (outputBytes > OUTPUT_LIMIT) stop(failure('OUTPUT_LIMIT'));
    });
    child.stdin.on('error', () => stop(failure('BRIDGE_IO')));
    child.once('error', () => complete(failure('BRIDGE_START')));
    child.once('close', (code, signal) =>
      complete(reason || (code !== 0 || signal ? failure('BRIDGE_EXIT') : undefined)),
    );
    if (!stopping) child.stdin.end(JSON.stringify(input));
  });
}

function upstreamFailure(value: unknown): string | undefined {
  if (typeof value !== 'string') return;
  if (/ETIMEDOUT|UND_ERR_.*TIMEOUT|req_timeout|timed?\s*out|AbortError/i.test(value))
    return 'UPSTREAM_TIMEOUT';
  if (/ECONNRESET|ECONNREFUSED|EAI_AGAIN|UND_ERR_SOCKET|fetch failed/i.test(value))
    return 'UPSTREAM_UNAVAILABLE';
}

async function resolveIPv4Proxy(proxy: URL, timeoutMs: number, signal?: AbortSignal) {
  const timeout = AbortSignal.timeout(Math.min(timeoutMs, 10000));
  try {
    const { address } = await executionOperation(
      signal ? AbortSignal.any([signal, timeout]) : timeout,
      () => dns.lookup(proxy.hostname, { family: 4 }),
    );
    if (isIP(address) !== 4) throw new Error();
    proxy.hostname = address;
    return proxy.href;
  } catch {
    throwIfExecutionAborted(signal);
    throw failure(timeout.aborted ? 'UPSTREAM_TIMEOUT' : 'UPSTREAM_UNAVAILABLE');
  }
}

function tokenFailure(value: unknown, request: SentinelRequest, kind: 'p' | 'so'): string | undefined {
  const prefix = kind === 'p' ? 'MAIN' : 'OBSERVER';
  if (!validHeader(value)) return prefix + '_HEADER_INVALID';
  try {
    const token = JSON.parse(value);
    if (!token || typeof token !== 'object' || Array.isArray(token)) return prefix + '_SHAPE_INVALID';
    if (token.id !== request.deviceId) return prefix + '_IDENTITY_MISMATCH';
    if (token.flow !== request.flow) return prefix + '_FLOW_MISMATCH';
    if (token.e) return upstreamFailure(token.e) || prefix + '_SDK_ERROR';
    if (typeof token[kind] !== 'string' || !token[kind].trim()) return prefix + '_PROOF_MISSING';
    if (kind === 'p' && token.p.startsWith('gAAAAABwQ8Lk5FbGpA2NcR9dShT6gYjU7VxZ4D'))
      return 'MAIN_PROOF_EXHAUSTED';
    if (typeof token.c !== 'string' || !token.c.trim()) return prefix + '_CHALLENGE_MISSING';
  } catch {
    return prefix + '_JSON_INVALID';
  }
}

function configuration(options: ReferenceSentinelOptions) {
  const bridgePath = options?.bridgePath;
  const version = options?.version ?? '20260810913b';
  const timeoutMs = options?.timeoutMs ?? 120000;
  if (
    typeof bridgePath !== 'string' ||
    !isAbsolute(bridgePath) ||
    !/^[a-zA-Z0-9_-]{1,80}$/.test(version) ||
    !Number.isSafeInteger(timeoutMs) ||
    timeoutMs < 1 ||
    timeoutMs > 300000
  )
    throw failure('CONFIGURATION');
  return { bridgePath, version, timeoutMs };
}

export async function assertReferenceSentinelReady(options: ReferenceSentinelOptions): Promise<void> {
  const { bridgePath } = configuration(options);
  try {
    await access(bridgePath, constants.R_OK);
    if (!(await stat(bridgePath)).isFile()) throw new Error();
  } catch {
    throw failure('BRIDGE_UNAVAILABLE');
  }
}

export function createReferenceSentinelAuthorizer(
  context: RuntimeContext,
  options: ReferenceSentinelOptions,
  signal?: AbortSignal,
): SentinelAuthorizer {
  const { bridgePath, version, timeoutMs } = configuration(options);
  return async (request) => {
    throwIfExecutionAborted(signal);
    request = Object.freeze({ ...request });
    const page = bound(context, request);
    const environment = context.environment;
    const ua = environment.userAgent;
    if (!validHeader(ua) || (header(context, 'user-agent') && header(context, 'user-agent') !== ua))
      throw failure('PROFILE_BINDING');
    const platform = platformFor(ua);
    const expectedPlatform = header(context, 'sec-ch-ua-platform')?.replace(/^"|"$/g, '');
    if (expectedPlatform && expectedPlatform !== platform.platformLabel) throw failure('PROFILE_BINDING');
    const language = (header(context, 'accept-language') || 'en-US').split(',')[0].split(';')[0].trim();
    if (!/^[a-zA-Z]{2,8}(?:-[a-zA-Z0-9]{1,8})*$/.test(language)) throw failure('PROFILE_BINDING');
    const proxy = environment.proxyUrl;
    if (environment.networkMode === 'proxy' && !proxy) throw failure('PROFILE_BINDING');
    let proxyUrl: URL | undefined;
    if (proxy) {
      try {
        proxyUrl = new URL(proxy);
        if (!proxyUrl.hostname || !['http:', 'https:', 'socks5:', 'socks5h:'].includes(proxyUrl.protocol))
          throw new Error();
      } catch {
        throw failure('PROFILE_BINDING');
      }
      if (proxyUrl.hostname.startsWith('[')) throw failure('PROXY_IPV6_DISABLED');
    }
    const binding = {
      environmentId: environment.id,
      deviceId: environment.deviceId,
      accountId: context.accountId,
      ua,
      proxy,
      profile: environment.profile,
      headers: JSON.stringify(environment.headers),
    };
    const cookies = cookieHeader(environment.cookies, page, request.deviceId);
    const input = {
      ua,
      deviceId: request.deviceId,
      flow: request.flow,
      pageUrl: page.href,
      proxy,
      cookieHeader: cookies,
      version,
      language,
      ...platform,
      sentinelOrigin: page.origin,
      cores: availableParallelism(),
      // The proof token embeds the browser's own clock and screen. They belong
      // to this order's environment (built from the exit country), not to the
      // host process timezone or a fixed frame: a PH exit that mints a token
      // stamped "UTC" or "1920x1080" is the identity mismatch risk models score.
      timezone: environment.timezone || Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC',
      ...(environment.screen
        ? { screenW: environment.screen.width, screenH: environment.screen.height }
        : {}),
    };
    const deadline = performance.now() + timeoutMs;
    let gatewayBridge: Awaited<ReturnType<typeof startSdkProxy>> | undefined;
    let output: any;
    try {
      if (proxyUrl && !isIP(proxyUrl.hostname)) {
        if (proxyUrl.protocol === 'https:') {
          // Keep the gateway hostname for TLS verification while restricting the socket to IPv4.
          try {
            gatewayBridge = await startSdkProxy(proxy);
          } catch {
            throwIfExecutionAborted(signal);
            throw failure('UPSTREAM_UNAVAILABLE');
          }
          const local = new URL(gatewayBridge.server);
          local.username = gatewayBridge.username;
          local.password = gatewayBridge.password;
          input.proxy = local.href;
        } else {
          input.proxy = await resolveIPv4Proxy(proxyUrl, timeoutMs, signal);
        }
      }
      throwIfExecutionAborted(signal);
      const remainingMs = Math.ceil(deadline - performance.now());
      if (remainingMs <= 0) throw failure('TIMEOUT');
      output = await runBridge(bridgePath, input, remainingMs, signal);
    } finally {
      await gatewayBridge?.close();
    }
    throwIfExecutionAborted(signal);
    bound(context, request);
    if (
      context.environment !== environment ||
      environment.id !== binding.environmentId ||
      environment.deviceId !== binding.deviceId ||
      context.accountId !== binding.accountId ||
      environment.userAgent !== binding.ua ||
      environment.proxyUrl !== binding.proxy ||
      environment.profile !== binding.profile ||
      JSON.stringify(environment.headers) !== binding.headers ||
      cookieHeader(environment.cookies, page, request.deviceId) !== cookies
    )
      throw failure('IDENTITY_CHANGED');
    if (!output || typeof output !== 'object' || Array.isArray(output)) throw failure('OUTPUT_SHAPE_INVALID');
    if (output.error) {
      // Classify known transport errors without retaining the bridge's private output.
      const upstream = upstreamFailure(output.error);
      if (upstream) throw failure(upstream);
      if (typeof output.error === 'string' && output.error.startsWith('driver 无 c'))
        throw failure('DRIVER_CHALLENGE_MISSING');
      const fault = bridgeFault(output.error);
      throw failure(fault.reason, fault.fingerprint);
    }
    const mainFailure = tokenFailure(output.main, request, 'p');
    if (mainFailure) throw failure(mainFailure);
    if (output.so !== undefined && output.so !== null && output.so !== '') {
      const observerFailure = tokenFailure(output.so, request, 'so');
      if (observerFailure) throw failure(observerFailure);
    }
    const issuedAt = Date.now();
    return {
      ...request,
      token: output.main,
      runtime: 'reference',
      sdkVersion: version,
      ...(validHeader(output.so) ? { soToken: output.so } : {}),
      issuedAt: new Date(issuedAt).toISOString(),
      expiresAt: new Date(issuedAt + 60000).toISOString(),
    };
  };
}
