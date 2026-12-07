import test from 'node:test';
import assert from 'node:assert/strict';
import {
  authorizeSentinel,
  consumeSentinel,
  type SentinelAuthorization,
  type SentinelAuthorizer,
} from '../../apps/worker/src/execution/sentinel.js';
import { createEnvironment } from '../../packages/runtime/src/environment.js';
import type { RuntimeContext } from '../../packages/contracts/src/execution.js';

function fixture() {
  const context: RuntimeContext = {
    environment: createEnvironment('PH', ''),
    accountId: 'test-account',
  };
  const common = {
    c: 'test-issued-authorization',
    id: context.environment.deviceId,
    flow: 'chatgpt_checkout',
  };
  const credentials: SentinelAuthorization = {
    flow: 'chatgpt_checkout',
    observerFlow: 'chatgpt_checkout',
    pageUrl: 'https://chatgpt.com/',
    deviceId: context.environment.deviceId,
    environmentId: context.environment.id,
    accountId: 'test-account',
    token: JSON.stringify({
      p: 'test-proof',
      t: 'test-authentication',
      ...common,
    }),
    soToken: JSON.stringify({ so: 'test-observer', ...common }),
    soRequired: true,
    issuedAt: new Date(Date.now() - 1000).toISOString(),
    expiresAt: new Date(Date.now() + 60000).toISOString(),
  };
  return { context, credentials };
}

test('Sentinel adapter receives the original identity and its bound credentials are forwarded unchanged', async () => {
  const { context, credentials } = fixture();
  const authorizer: SentinelAuthorizer = async (request) => {
    assert.deepEqual(request, {
      flow: 'chatgpt_checkout',
      observerFlow: 'chatgpt_checkout',
      pageUrl: 'https://chatgpt.com/',
      deviceId: context.environment.deviceId,
      environmentId: context.environment.id,
      accountId: 'test-account',
    });
    return credentials;
  };
  await authorizeSentinel(context, 'chatgpt_checkout', 'https://chatgpt.com/', authorizer);
  assert.equal(context.sentinel, credentials.token);
  assert.equal(context.sentinelSo, credentials.soToken);
});

test('a classified bridge outage retries once in the same bound stage and reports recovery', async () => {
  const { context, credentials } = fixture();
  let attempts = 0;
  const requests: unknown[] = [];
  const result = await authorizeSentinel(
    context,
    'chatgpt_checkout',
    'https://chatgpt.com/',
    async (request) => {
      requests.push(request);
      if (++attempts === 1)
        throw Object.assign(new Error('temporary'), {
          code: 'SENTINEL_AUTH_REQUIRED',
          runtimeDiagnostic: {
            component: 'reference_bridge',
            reason: 'UPSTREAM_TIMEOUT',
            retryable: true,
          },
        });
      return credentials;
    },
  );
  assert.equal(result.attempts, 2);
  assert.equal(result.retryReason, 'UPSTREAM_TIMEOUT');
  assert.equal(result.environmentBound, true);
  assert.equal(result.runtime, 'adapter');
  assert.match(result.grantId, /^[a-f0-9-]{36}$/);
  assert.deepEqual(requests[0], requests[1]);
  assert.equal(context.sentinel, credentials.token);
});

test('a grant preserves opaque headers and permits only one dispatch in the matching phase', async () => {
  const { context, credentials } = fixture();
  await authorizeSentinel(context, 'chatgpt_checkout', 'https://chatgpt.com/', async () => credentials);
  const grant = consumeSentinel(context, 'chatgpt_checkout');
  assert.equal(grant.headers['openai-sentinel-token'], credentials.token);
  assert.equal(grant.headers['openai-sentinel-so-token'], credentials.soToken);
  assert.equal(context.sentinel, undefined);
  grant.assertValid();
  assert.throws(() => consumeSentinel(context, 'chatgpt_checkout'), { code: 'SENTINEL_AUTH_INVALID' });
  await authorizeSentinel(context, 'chatgpt_checkout', 'https://chatgpt.com/', async () => credentials);
  assert.throws(() => consumeSentinel(context, 'checkout_session_approval'), { code: 'SENTINEL_AUTH_INVALID' });
  assert.throws(() => consumeSentinel(context, 'chatgpt_checkout'), { code: 'SENTINEL_AUTH_INVALID' });
});

test('checkpoint credentials cannot restore a process-local grant', async () => {
  const { context, credentials } = fixture();
  await authorizeSentinel(context, 'chatgpt_checkout', 'https://chatgpt.com/', async () => credentials);
  const restored = structuredClone(context);
  assert.throws(() => consumeSentinel(restored, 'chatgpt_checkout'), { code: 'SENTINEL_AUTH_INVALID' });
  assert.equal(restored.sentinel, undefined);
});

const changes: [string, (context: RuntimeContext) => void][] = [
  ['account', (c) => { c.accountId = 'other'; }],
  ['user', (c) => { c.userId = 'other'; }],
  ['device', (c) => { c.environment.deviceId = 'other'; }],
  ['proxy', (c) => { c.environment.proxyUrl = 'http://other.invalid:8080'; }],
  ['profile', (c) => { c.environment.profile = 'other'; }],
  ['headers', (c) => { c.environment.headers['accept-language'] = 'fr-FR'; }],
  ['environment instance', (c) => { c.environment = structuredClone(c.environment); }],
];
for (const [name, change] of changes) {
  test(`a ${name} change during signing rejects the returned credentials`, async () => {
    const { context, credentials } = fixture();
    await assert.rejects(authorizeSentinel(context, 'chatgpt_checkout', 'https://chatgpt.com/', async () => {
      change(context);
      return credentials;
    }), { code: 'SENTINEL_AUTH_INVALID' });
    assert.equal(context.sentinel, undefined);
  });
  test(`a ${name} change after signing blocks the dispatch`, async () => {
    const { context, credentials } = fixture();
    await authorizeSentinel(context, 'chatgpt_checkout', 'https://chatgpt.com/', async () => credentials);
    const grant = consumeSentinel(context, 'chatgpt_checkout');
    change(context);
    assert.throws(grant.assertValid, { code: 'SENTINEL_AUTH_INVALID' });
  });
}

// 线上事故（RE-A00CA33644D8B1AF / RE-B96FFEF36C445507）：建单前强制刷新与
// token_revoked 重放都会在签发之后换掉登录 Cookie 和 Bearer，而授权绑定的是原始
// 凭证字节，于是一枚上游仍然认可的 Sentinel 被本地判成"凭证或环境发生变化"，
// 整个付款阶段直接失败。
const loginCookie = (value: string) => ({
  name: '__Secure-next-auth.session-token',
  value,
  domain: 'chatgpt.com',
  path: '/',
  secure: true,
  httpOnly: true,
});
const accessToken = (account: string, subject = 'user-1') =>
  'header.' +
  Buffer.from(
    JSON.stringify({
      sub: subject,
      'https://api.openai.com/auth': { chatgpt_account_id: account, chatgpt_user_id: subject },
    }),
  ).toString('base64url') +
  '.signature';

function rotatingFixture() {
  const { context, credentials } = fixture();
  context.session = { accessToken: accessToken('test-account') };
  context.environment.cookies.push(loginCookie('session-generation-1'));
  return { context, credentials };
}

test('rotating the login Cookie and re-issuing the same account Bearer keeps the grant usable', async () => {
  const { context, credentials } = rotatingFixture();
  await authorizeSentinel(context, 'chatgpt_checkout', 'https://chatgpt.com/', async () => {
    // A Session refresh rotates the Cookie set and hands back a new token for
    // the same login while the bridge is signing.
    context.environment.cookies = [loginCookie('session-generation-2')];
    context.session = { accessToken: accessToken('test-account') };
    return credentials;
  });
  const grant = consumeSentinel(context, 'chatgpt_checkout');
  // 触发 token_revoked 重放后，Cookie 与 Bearer 都换成了新一代。
  context.environment.cookies = [loginCookie('session-generation-3')];
  context.session = { accessToken: accessToken('test-account') };
  grant.assertValid();
  assert.equal(grant.headers['openai-sentinel-token'], credentials.token);
});

test('losing the login Cookie after signing still blocks the dispatch', async () => {
  const { context, credentials } = rotatingFixture();
  await authorizeSentinel(context, 'chatgpt_checkout', 'https://chatgpt.com/', async () => credentials);
  const grant = consumeSentinel(context, 'chatgpt_checkout');
  context.environment.cookies = [];
  assert.throws(grant.assertValid, { code: 'SENTINEL_AUTH_INVALID' });
});

test('a Bearer re-issued for another account is still rejected', async () => {
  const { context, credentials } = rotatingFixture();
  await assert.rejects(
    authorizeSentinel(context, 'chatgpt_checkout', 'https://chatgpt.com/', async () => {
      context.session = { accessToken: accessToken('other-account') };
      return credentials;
    }),
    { code: 'SENTINEL_AUTH_INVALID' },
  );
  // 换回本单账号后重新签发，再把 Bearer 换成别的账号同样必须拒绝。
  context.session = { accessToken: accessToken('test-account') };
  await authorizeSentinel(context, 'chatgpt_checkout', 'https://chatgpt.com/', async () => credentials);
  const grant = consumeSentinel(context, 'chatgpt_checkout');
  context.session = { accessToken: accessToken('other-account') };
  assert.throws(grant.assertValid, { code: 'SENTINEL_AUTH_INVALID' });
});

test('a consumed grant is checked for expiration again before transport dispatch', async (t) => {
  const { context, credentials } = fixture();
  await authorizeSentinel(context, 'chatgpt_checkout', 'https://chatgpt.com/', async () => credentials);
  const grant = consumeSentinel(context, 'chatgpt_checkout');
  t.mock.method(Date, 'now', () => Date.parse(credentials.expiresAt));
  assert.throws(grant.assertValid, { code: 'SENTINEL_AUTH_INVALID' });
});

test('repeated bridge outages are bounded and unknown or identity failures never retry', async () => {
  for (const reason of ['UPSTREAM_UNAVAILABLE', 'MAIN_IDENTITY_MISMATCH', 'BRIDGE_RUNTIME_ERROR']) {
    const { context } = fixture();
    let attempts = 0;
    await assert.rejects(
      authorizeSentinel(context, 'chatgpt_checkout', 'https://chatgpt.com/', async () => {
        attempts++;
        throw Object.assign(new Error(reason), {
          code: 'SENTINEL_AUTH_REQUIRED',
          runtimeDiagnostic: {
            component: 'reference_bridge',
            reason,
            retryable: true,
          },
        });
      }),
      new RegExp(reason),
    );
    // 主机级故障（上游不可达、未知桥故障）当场重签一次；身份类错误一次都不重试。
    assert.equal(attempts, reason === 'MAIN_IDENTITY_MISMATCH' ? 1 : 2);
    assert.equal(context.sentinel, undefined);
  }
});

test('cancelling during retry backoff prevents another authorization attempt', async () => {
  const { context } = fixture();
  const cancellation = new AbortController();
  let attempts = 0;
  await assert.rejects(
    authorizeSentinel(
      context,
      'chatgpt_checkout',
      'https://chatgpt.com/',
      async () => {
        attempts++;
        setTimeout(() => cancellation.abort(), 10);
        throw Object.assign(new Error('temporary'), {
          code: 'SENTINEL_AUTH_REQUIRED',
          runtimeDiagnostic: {
            component: 'reference_bridge',
            reason: 'UPSTREAM_TIMEOUT',
            retryable: true,
          },
        });
      },
      cancellation.signal,
    ),
    { code: 'EXECUTION_ABORTED' },
  );
  assert.equal(attempts, 1);
});

const cases: [string, (credentials: SentinelAuthorization) => void][] = [
  [
    'empty main token',
    (c) => {
      c.token = '';
    },
  ],
  [
    'multiline main header',
    (c) => {
      c.token = 'invalid\r\nheader';
    },
  ],
  ['NUL main header', (c) => { c.token = 'invalid\0header'; }],
  [
    'wrong device',
    (c) => {
      c.deviceId = 'other-device';
    },
  ],
  [
    'wrong flow',
    (c) => {
      c.flow = 'checkout_session_approval';
    },
  ],
  [
    'wrong account',
    (c) => {
      c.accountId = 'other-account';
    },
  ],
  [
    'blank main header',
    (c) => {
      c.token = '  ';
    },
  ],
  [
    'oversized main header',
    (c) => {
      c.token = 'x'.repeat(100001);
    },
  ],
  [
    'expired token',
    (c) => {
      c.expiresAt = new Date(0).toISOString();
    },
  ],
  [
    'invalid expiration',
    (c) => {
      c.expiresAt = 'invalid';
    },
  ],
  [
    'future issuance',
    (c) => {
      c.issuedAt = new Date(Date.now() + 120000).toISOString();
    },
  ],
  [
    'missing required SO',
    (c) => {
      delete c.soToken;
    },
  ],
  [
    'multiline SO header',
    (c) => {
      c.soToken = 'invalid\nheader';
    },
  ],
  [
    'wrong observer flow binding',
    (c) => {
      (c as any).observerFlow = 'other-flow';
    },
  ],
];
for (const [name, change] of cases) {
  test(`Sentinel rejects ${name} and clears any stale credentials`, async () => {
    const { context, credentials } = fixture();
    context.sentinel = 'old-token';
    context.sentinelSo = 'old-observer';
    change(credentials);
    await assert.rejects(
      authorizeSentinel(context, 'chatgpt_checkout', 'https://chatgpt.com/', async () => credentials),
      (error: any) => error.code === 'SENTINEL_AUTH_INVALID',
    );
    assert.equal(context.sentinel, undefined);
    assert.equal(context.sentinelSo, undefined);
  });
}

test('official main and observer headers are opaque and may have independent flows and challenges', async () => {
  const { context, credentials } = fixture();
  credentials.flow = 'checkout_session_approval';
  credentials.token = JSON.stringify({
    c: 'main-challenge',
    flow: 'checkout_session_approval',
  });
  credentials.soToken = JSON.stringify({
    c: 'observer-challenge',
    flow: 'chatgpt_checkout',
    so: 'opaque-observer',
  });
  await authorizeSentinel(
    context,
    'checkout_session_approval',
    'https://chatgpt.com/',
    async () => credentials,
  );
  assert.equal(context.sentinel, credentials.token);
  assert.equal(context.sentinelSo, credentials.soToken);
});

test('SDK headers need not expose JSON internals to the controller', async () => {
  const { context, credentials } = fixture();
  credentials.token = 'opaque-sdk-main';
  credentials.soToken = 'opaque-sdk-observer';
  await authorizeSentinel(context, 'chatgpt_checkout', 'https://chatgpt.com/', async () => credentials);
  assert.equal(context.sentinel, 'opaque-sdk-main');
});
