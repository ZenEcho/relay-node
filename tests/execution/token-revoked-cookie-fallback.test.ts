import test from 'node:test';
import assert from 'node:assert/strict';
import { ProtocolEngine } from '../../apps/worker/src/execution/engine.js';
import { authorizeSentinel } from '../../apps/worker/src/execution/sentinel.js';
import { createEnvironment } from '../../packages/runtime/src/environment.js';

const now = () => Math.floor(Date.now() / 1000);
const jwt = (iat: number, exp: number) =>
  'fixture.' + Buffer.from(JSON.stringify({ iat, exp })).toString('base64url') + '.signature';

const revoked = {
  error: {
    message: 'Encountered invalidated oauth token for user, failing request',
    type: null,
    code: 'token_revoked',
    param: null,
  },
  status: 401,
};
const expired = {
  error: { message: 'The token has expired', code: 'token_expired' },
  status: 401,
};

// 线上实证：用户重新登录时 OpenAI 会把旧 accessToken 判 token_revoked，而登录 Cookie
// 里已经换成新的一枚。浏览器每次带的都是 Cookie 当前那枚，节点带的却是提交快照里的
// 旧值。所以 401 token_revoked 要按浏览器方式把当前令牌取回来重放，不能直接判死单。
function fixture(options: { fresh?: string | null; sessionFails?: boolean; rejection?: any } = {}) {
  const rejection = options.rejection ?? revoked;
  const freshToken =
    options.fresh === undefined ? jwt(now() - 30, now() + 10 * 86400) : options.fresh;
  const staleToken = jwt(now() - 900, now() + 10 * 86400);
  const seen: any[] = [];
  const steps: any[] = [];
  const assignment: any = {
    mode: 'execute',
    demo: false,
    run: { id: 'run', order: {}, workflow: { plan: 'gpt_pro', checkoutMode: 'custom' } },
    context: {
      session: { accessToken: staleToken, account: { id: 'acct' }, user: { id: 'user' } },
      accountId: 'acct',
      userId: 'user',
      environment: createEnvironment('PH', ''),
    },
  };
  const transport = {
    initialize: async () => {},
    close() {},
    async request(request: any) {
      seen.push(request);
      if (request.url.includes('/api/auth/session')) {
        if (options.sessionFails) return { status: 500, headers: {}, data: null, body: '' };
        const data = {
          accessToken: freshToken ?? 'stale-token',
          account: { id: 'acct' },
          user: { id: 'user' },
          expires: '2099-01-01T00:00:00Z',
        };
        return { status: 200, headers: {}, data, body: JSON.stringify(data) };
      }
      const bearer = request.headers?.authorization;
      if (bearer && bearer !== 'Bearer ' + freshToken) {
        const body = JSON.stringify(rejection);
        return { status: 401, headers: {}, data: rejection, body };
      }
      const data = { checkout_session_id: 'oaics_live' };
      return { status: 200, headers: {}, data, body: JSON.stringify(data) };
    },
  };
  const engine = new ProtocolEngine(
    assignment,
    {
      async request(action: string, body: any) {
        steps.push({ action, body });
        return {};
      },
    } as any,
    transport as any,
  );
  const headers = () => (engine as any).headers('/backend-api/payments/checkout');
  const send = (extra: Record<string, string> = {}) =>
    (engine as any).request('创建支付链接', {
      method: 'POST',
      url: 'https://chatgpt.com/backend-api/payments/checkout',
      headers: { ...headers(), ...extra },
      body: '{"entry_point":"codex_credit_purchase_modal"}',
    });
  return { engine, seen, steps, send, headers, staleToken };
}

test('a revoked Bearer is replaced with the token the login Cookie currently carries', async () => {
  const f = fixture();
  const output = await f.send();
  assert.equal(output.status, 200);
  assert.deepEqual(
    f.seen.map((request: any) => request.url.replace('https://chatgpt.com', '')),
    ['/backend-api/payments/checkout', '/api/auth/session', '/backend-api/payments/checkout'],
  );
  assert.equal(f.seen[0].headers.authorization, 'Bearer ' + f.staleToken);
  assert.equal(f.seen[1].headers.authorization, undefined, 'Session 端点不能带 Bearer');
  assert.notEqual(f.seen[2].headers.authorization, 'Bearer ' + f.staleToken);
  assert.match(f.seen[2].headers.authorization, /^Bearer fixture\./);
  assert.equal(f.seen[2].body, f.seen[0].body);
  assert.equal(f.engine.context.session.accessToken, f.seen[2].headers.authorization.slice(7));
  const event = f.steps.find(
    (step: any) => step.body?.step?.name === 'accessToken 已吊销 · 改用 Session 当前令牌重试',
  );
  assert.ok(event, '换令牌重试必须留下审计事件');
  assert.equal(event.body.step.response.code, 'token_revoked');
  assert.equal(event.body.step.response.auth, 'bearer');
  // 两枚令牌的签发时间都要留在审计事件里，才看得出"提交的比 Cookie 的旧"。
  assert.equal(typeof event.body.step.response.submittedIat, 'number');
  assert.equal(typeof event.body.step.response.currentIat, 'number');
  assert.ok(
    event.body.step.response.currentIat > event.body.step.response.submittedIat,
    '替换上去的令牌必须比被吊销的更新',
  );
});

test('when the Session carries nothing new the request falls back to Cookie only', async () => {
  const f = fixture({ fresh: null });
  const output = await f.send();
  assert.equal(output.status, 200);
  assert.deepEqual(
    f.seen.map((request: any) => request.url.replace('https://chatgpt.com', '')),
    ['/backend-api/payments/checkout', '/api/auth/session', '/backend-api/payments/checkout'],
  );
  assert.equal(f.seen[2].headers.authorization, undefined);
  assert.equal(f.seen[2].headers['chatgpt-account-id'], 'acct');
  const event = f.steps.find(
    (step: any) => step.body?.step?.name === 'accessToken 已吊销 · 改用纯 Cookie 重试',
  );
  assert.ok(event, '退到 Cookie 必须留下审计事件');
  assert.equal(event.body.step.response.auth, 'cookie');
});

test('a failing Session read still lets the request fall back to Cookie only', async () => {
  const f = fixture({ sessionFails: true });
  const output = await f.send();
  assert.equal(output.status, 200);
  assert.equal(f.seen.at(-1).headers.authorization, undefined);
});

test('the run stays Cookie-only after a Cookie-only replay succeeds', async () => {
  const f = fixture({ fresh: null });
  await f.send();
  const count = f.seen.length;
  assert.equal(f.headers().authorization, undefined);
  assert.equal(f.headers()['chatgpt-account-id'], 'acct');
  const second = await f.send();
  assert.equal(second.status, 200);
  // 不再先撞一次 401：整次只发一次传输。
  assert.equal(f.seen.length, count + 1);
});

test('the login Session read never carries the Bearer', async () => {
  const f = fixture();
  assert.equal(f.headers().authorization, 'Bearer ' + f.staleToken);
  const sessionHeaders = (f.engine as any).headers('/api/auth/session?refresh=true');
  assert.equal(sessionHeaders.authorization, undefined);
});

test('an expired Bearer is not replayed', async () => {
  const f = fixture({ rejection: expired });
  await assert.rejects(() => f.send(), /HTTP 401/);
  assert.equal(f.seen.length, 1);
});

// 线上事故（RE-A00CA33644D8B1AF / RE-B96FFEF36C445507）：带 Sentinel 的建单请求
// 撞上 token_revoked 后，v0.1.52 会把 Bearer 换成登录 Cookie 当前那枚再重放，但
// 授权绑定哈希了旧的 accessToken，重放前的本地复核直接把已签发的授权判为无效，
// 整个付款阶段以"Sentinel 授权无效：签发后本单凭证或环境发生变化"失败。
// 线上实证（2026-12-03 19:44 的两单）：Bearer 被吊销、刷新被拒、Cookie 当前也没有
// 可用令牌时，带 Sentinel 的建单请求仍被换成纯 Cookie 重放，上游回
// 「Unauthorized - Access token is missing」，日志里只剩 HTTP 401：[object Object]。
test('a granted write without a renewable Bearer fails as a revoked Session', async () => {
  const f = fixture({ fresh: null });
  const context = f.engine.context;
  await authorizeSentinel(context, 'chatgpt_checkout', 'https://chatgpt.com/', async () => ({
    flow: 'chatgpt_checkout' as const,
    observerFlow: 'chatgpt_checkout' as const,
    pageUrl: 'https://chatgpt.com/',
    deviceId: context.environment.deviceId,
    environmentId: context.environment.id,
    accountId: context.accountId!,
    token: 'sentinel-main-token',
    issuedAt: new Date(Date.now() - 1000).toISOString(),
    expiresAt: new Date(Date.now() + 60000).toISOString(),
  }));
  await assert.rejects(
    (f.engine as any).rawChat('创建支付链接', '/backend-api/payments/checkout', { entry_point: 'x' }),
    { code: 'SESSION_REVOKED' },
  );
  assert.deepEqual(
    f.seen.map((request: any) => request.url.replace('https://chatgpt.com', '')),
    ['/backend-api/payments/checkout', '/api/auth/session'],
    '没有可用令牌时不再发一次注定失败的纯 Cookie 写请求',
  );
});

test('an upstream error object is reported by its message instead of [object Object]', async () => {
  const f = fixture({ rejection: { detail: { message: 'Unauthorized - Access token is missing' } } });
  await assert.rejects(
    () => f.send(),
    (error: any) => error.status === 401 && /Unauthorized - Access token is missing/.test(error.message),
  );
});

test('a revoked Bearer replay keeps the Sentinel grant issued for the same order', async () => {
  const f = fixture();
  const context = f.engine.context;
  await authorizeSentinel(context, 'chatgpt_checkout', 'https://chatgpt.com/', async () => ({
    flow: 'chatgpt_checkout' as const,
    observerFlow: 'chatgpt_checkout' as const,
    pageUrl: 'https://chatgpt.com/',
    deviceId: context.environment.deviceId,
    environmentId: context.environment.id,
    accountId: context.accountId!,
    token: 'sentinel-main-token',
    issuedAt: new Date(Date.now() - 1000).toISOString(),
    expiresAt: new Date(Date.now() + 60000).toISOString(),
  }));
  const data = await (f.engine as any).rawChat(
    '创建支付链接',
    '/backend-api/payments/checkout',
    { entry_point: 'codex_credit_purchase_modal' },
  );
  assert.equal(data.checkout_session_id, 'oaics_live');
  assert.deepEqual(
    f.seen.map((request: any) => request.url.replace('https://chatgpt.com', '')),
    ['/backend-api/payments/checkout', '/api/auth/session', '/backend-api/payments/checkout'],
  );
  // 两次派发都带同一枚 Sentinel；被拒的那次没有进入上游 handler，重放不会重复扣款。
  // 参考请求的建单带账号头与设备头，两处都必须与读请求一致。
  for (const request of [f.seen[0], f.seen[2]]) {
    assert.equal(request.headers['openai-sentinel-token'], 'sentinel-main-token');
    assert.equal(request.headers['chatgpt-account-id'], 'acct');
  }
  assert.notEqual(f.seen[2].headers.authorization, f.seen[0].headers.authorization);
  const event = f.steps.find(
    (step: any) => step.body?.step?.name === 'accessToken 已吊销 · 改用 Session 当前令牌重试',
  );
  assert.ok(event, '换令牌重放必须留下审计事件');
});
