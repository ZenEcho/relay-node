import test from 'node:test';
import assert from 'node:assert/strict';
import { ProtocolEngine } from '../../apps/worker/src/execution/engine.js';
import { DemoTransport } from '../../apps/worker/src/testing/demo-transport.js';
import type { HttpInput, HttpOutput, TransportRequestOptions } from '../../apps/worker/src/transport/native.js';
import type { Assignment, Control } from '../../apps/worker/src/runtime/controller.js';
import { createEnvironment } from '../../packages/runtime/src/environment.js';
import { idempotencyKey } from '../../apps/worker/src/execution/stripe-client.js';
import type { SentinelAuthorizer } from '../../packages/contracts/src/sentinel.js';
import type { ExecutionServices } from '../../apps/worker/src/execution/services.js';
import type { RuntimeContext } from '../../packages/contracts/src/execution.js';

const MINTED_DEVICE = {
  muid: '11111111-2222-4333-8444-555555555555aaaaaaaa',
  guid: '66666666-7777-4888-9999-aaaaaaaaaaaabbbbbbbb',
  sid: 'cccccccc-dddd-4eee-8fff-00000000000011111111',
};

const boundAuthorizer: SentinelAuthorizer = async (request) => ({
  ...request,
  token: 'fixture-bound-authorization',
  issuedAt: new Date().toISOString(),
  expiresAt: new Date(Date.now() + 60000).toISOString(),
});

const refreshedLoginSession = {
  access_token: 'refreshed-session-access',
  sessionToken: 'refreshed-login-session',
  account: { id: 'demo-account' },
  user: { id: 'demo-user', email: 'refreshed@example.invalid' },
};
const sessionFixtureTime = Math.floor(Date.now() / 1000);
const ordinaryLoginSession = {
  ...refreshedLoginSession,
  access_token: 'fixture.' + Buffer.from(JSON.stringify({
    iat: sessionFixtureTime,
    exp: sessionFixtureTime + 6 * 3600,
  })).toString('base64url') + '.signature',
  sessionToken: 'ordinary-login-session',
};

for (const [name, hints, expected] of [
  ['explicit non-retryable failure', { retryable: false }, false],
  ['non-retryable runtime diagnostic', { runtimeDiagnostic: { retryable: false } }, false],
  ['retryable runtime diagnostic', { runtimeDiagnostic: { retryable: true } }, true],
  ['conflicting retry hints', { retryable: true, runtimeDiagnostic: { retryable: false } }, false],
  ['unclassified failure', {}, undefined],
  ['non-boolean retry hint', { retryable: 'false' }, undefined],
] as const) {
  test(`${name}: the execution receipt preserves retryability before any payment`, async () => {
    const result = await execute({
      demo: false,
      authorizer: async () => { throw Object.assign(new Error('fixture authorization unavailable'), hints); },
    });
    assert.equal(result.finish.status, 'failed');
    assert.equal(result.finish.failureRetryable, expected);
    assert.equal(result.commands.some((command) => command.action === 'authorize' || command.action === 'card'), false);
    assert.equal(result.requests.some((request) => request.method === 'POST'), false);
  });
}

test('an authorization blip is replayed instead of abandoning the created intent', async () => {
  const result = await execute({
    demo: false,
    authorizer: boundAuthorizer,
    credentialUserEmail: 'session@example.invalid',
    authorizeFailures: 2,
  });
  assert.equal(result.finish.status, 'completed', result.finish.error);
  // Two 503s then the successful dispatch; each replay asks for the same step.
  assert.equal(result.authorizeAttempts.stripe_confirm, 3);
  assert.equal(
    result.requests.filter(
      (request) => /\/v1\/payment_intents\/[^/]+\/confirm$/.test(request.url),
    ).length,
    1,
  );
});

test('the exit probe caps its transport retry budget while payment requests keep the default', async () => {
  const result = await execute({
    demo: false,
    authorizer: boundAuthorizer,
    credentialUserEmail: 'session@example.invalid',
  });
  assert.equal(result.finish.status, 'completed', result.finish.error);
  const probe = result.optionLog.find((entry) => entry.path === '/cdn-cgi/trace');
  assert.ok(probe, 'the merchant trace is the first probe');
  assert.equal(probe.options.retryBudgetMs, 6000);
  assert.deepEqual(probe.options.retryDelaysMs, [500, 1000]);
  const checkout = result.optionLog.find((entry) => entry.path === '/backend-api/payments/checkout');
  assert.equal(checkout?.options.retryBudgetMs, undefined);
});

test('deferred receipts keep their event time instead of the upload time', async () => {
  const result = await execute({ demo: false, authorizer: boundAuthorizer,
    credentialUserEmail: 'session@example.invalid' });
  assert.equal(result.finish.status, 'completed', result.finish.error);
  const steps = result.commands
    .filter((command) => command.action === 'step')
    .map((command) => command.body.step);
  assert.ok(steps.length > 0);
  assert.ok(
    steps.every((step) => typeof step.startedAt === 'string' && !Number.isNaN(Date.parse(step.startedAt))),
    'every receipt must carry the time it was produced',
  );
  assert.ok(
    steps.filter((step) => step.status !== 'running').every((step) => typeof step.completedAt === 'string'),
    'finished receipts are stamped at creation, not at upload',
  );
});

test('Session email overrides the default in merchant taxes and Stripe form fields', async () => {
  const result = await execute({
    credentialUserEmail: 'session@example.invalid',
    defaultBillingEmail: 'default@example.invalid',
  });
  assert.equal(result.finish.status, 'completed', result.finish.error);
  const tax = result.requests.find((request) => request.url.endsWith('/checkout/taxes'))!;
  assert.equal(JSON.parse(tax.body!).checkout_email, 'session@example.invalid');
  const stripe = result.requests.find((request) => request.url.endsWith('/confirmation_tokens'))!;
  assert.equal(
    new URLSearchParams(stripe.body).get('payment_method_data[billing_details][email]'),
    'session@example.invalid',
  );
});

test('token-only credentials read the authenticated Session email before binding and direct API tokenization', async () => {
  const result = await execute({
    refreshedUserEmail: 'fresh-session@example.invalid',
    defaultBillingEmail: 'default@example.invalid',
    demo: false,
    authorizer: async (request) => ({
      ...request,
      token: 'test-official-sdk',
      issuedAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
    }),
  });
  assert.equal(result.finish.status, 'completed', result.finish.error);
  assert.ok(result.requests.some((request) => request.url.endsWith('/api/auth/session')));
  assert.ok(
    result.commands.some(
      (command) => command.action === 'checkpoint' && command.body.stage === 'billing_email_ready',
    ),
  );
  const token = result.requests.find((request) => request.url.endsWith('/confirmation_tokens'))!;
  assert.equal(
    new URLSearchParams(token.body).get('payment_method_data[billing_details][email]'),
    'fresh-session@example.invalid',
  );
  assert.equal(result.sdkRequest, undefined);
  assert.equal(result.finish.context.billingEmailBinding.source, 'session');
});

test('a resumed accepted binding survives a different newly imported Session email', async () => {
  const result = await execute({
    demo: false,
    authorizer: boundAuthorizer,
    hasLoginSession: true,
    credentialUserEmail: 'new-session@example.invalid',
    defaultBillingEmail: 'new-default@example.invalid',
    boundBillingEmail: 'accepted@example.invalid',
    refreshResponse: { status: 200, data: refreshedLoginSession },
  });
  assert.equal(result.finish.status, 'completed', result.finish.error);
  const tax = result.requests.find((request) => request.url.endsWith('/checkout/taxes'))!;
  assert.equal(JSON.parse(tax.body!).checkout_email, 'accepted@example.invalid');
  assert.equal(result.finish.context.billingEmailBinding.email, 'accepted@example.invalid');
});

test('an invalid authenticated Session email falls back after the Session read and never uses subscription-info email', async () => {
  const result = await execute({
    refreshedUserEmail: 'invalid-session-email',
    defaultBillingEmail: 'default@example.invalid',
  });
  assert.equal(result.finish.status, 'completed', result.finish.error);
  assert.ok(result.requests.some((request) => request.url.endsWith('/api/auth/session')));
  assert.equal(result.finish.context.billingEmailBinding.source, 'default');
  const tax = result.requests.find((request) => request.url.endsWith('/checkout/taxes'))!;
  assert.equal(JSON.parse(tax.body!).checkout_email, 'default@example.invalid');
});

for (const checkoutMode of ['custom', 'hosted'] as const) {
  test(`${checkoutMode} reads the Session before a needed forced refresh and uses the final response`, async () => {
    const result = await execute({
      checkoutMode,
      cdkPaymentCurrency: '-',
      demo: false,
      authorizer: boundAuthorizer,
      credentialUserEmail: 'saved@example.invalid',
      hasLoginSession: true,
      resumed: true,
      sessionResponse: { status: 200, data: ordinaryLoginSession },
      refreshResponse: { status: 200, data: refreshedLoginSession },
    });
    assert.equal(result.finish.status, 'completed', result.finish.error);
    const reads = result.requests.filter((request) => new URL(request.url).pathname === '/api/auth/session');
    assert.equal(reads.length, 2);
    const [ordinary, refresh] = reads;
    assert.equal(new URL(ordinary.url).search, '');
    assert.equal(ordinary.method, 'GET');
    assert.equal(ordinary.headers?.['cache-control'], 'no-cache');
    assert.equal(ordinary.headers?.authorization, undefined);
    assert.equal(refresh.method, 'GET');
    assert.equal(new URL(refresh.url).searchParams.get('refresh'), 'true');
    assert.equal(refresh.headers?.['cache-control'], 'no-cache');
    assert.equal(refresh.headers?.authorization, undefined);
    assert.equal(refresh.headers?.['x-openai-failed-access-token-iat'], String(sessionFixtureTime));
    for (const path of ['/accounts/check/', '/checkout_pricing_config/', '/payments/checkout']) {
      const request = result.requests.find((entry) => entry.url.includes(path))!;
      assert.ok(result.requests.indexOf(request) > result.requests.indexOf(refresh));
      assert.equal(request.headers?.authorization, 'Bearer ' + refreshedLoginSession.access_token);
    }
    assert.deepEqual(result.finish.context.session, {
      ...refreshedLoginSession,
      accessToken: refreshedLoginSession.access_token,
    });
    assert.equal(result.finish.context.billingEmailBinding.email, refreshedLoginSession.user.email);
  });
}

test('the forced pre-checkout Session refresh forwards the credential token iat', async () => {
  const iat = 1_700_000_000;
  const credentialAccessToken =
    'fixture.' +
    Buffer.from(JSON.stringify({ iat, exp: Math.floor(Date.now() / 1000) + 3600 })).toString('base64url') +
    '.signature';
  const result = await execute({
    demo: false,
    authorizer: boundAuthorizer,
    credentialAccessToken,
    credentialUserEmail: 'saved@example.invalid',
    hasLoginSession: true,
    refreshResponse: { status: 200, data: refreshedLoginSession },
  });
  assert.equal(result.finish.status, 'completed', result.finish.error);
  const refresh = result.requests.find(
    (request) => new URL(request.url).searchParams.get('refresh') === 'true',
  )!;
  assert.equal(refresh.method, 'GET');
  const query = new URL(refresh.url).searchParams;
  assert.equal(query.get('reason'), 'token_expired');
  assert.equal(query.get('method'), 'POST');
  assert.equal(query.get('path'), '/backend-api/payments/checkout');
  assert.equal(refresh.headers?.['x-openai-failed-access-token-iat'], String(iat));
  assert.equal(refresh.headers?.authorization, undefined);
  assert.equal(refresh.headers?.['x-openai-target-path'], '/api/auth/session');
  const checkout = result.requests.find((request) => request.url.endsWith('/payments/checkout'))!;
  assert.equal(checkout.headers?.authorization, 'Bearer ' + refreshedLoginSession.access_token);
});

test('a near-expiry submitted token still triggers forced refresh when the plain read is unusable', async () => {
  const iat = 1_700_000_000;
  const credentialAccessToken =
    'fixture.' +
    Buffer.from(JSON.stringify({ iat, exp: Math.floor(Date.now() / 1000) + 6 * 3600 })).toString('base64url') +
    '.signature';
  const result = await execute({
    demo: false,
    authorizer: boundAuthorizer,
    credentialAccessToken,
    credentialUserEmail: 'saved@example.invalid',
    hasLoginSession: true,
    refreshResponse: { status: 200, data: refreshedLoginSession },
  });
  assert.equal(result.finish.status, 'completed', result.finish.error);
  assert.equal(
    result.requests.filter((request) => new URL(request.url).searchParams.get('refresh') === 'true')
      .length,
    1,
    '建单前必须强制刷新一次',
  );
  const checkout = result.requests.find((request) => request.url.endsWith('/payments/checkout'))!;
  assert.equal(checkout.headers?.authorization, 'Bearer ' + refreshedLoginSession.access_token);
  assert.equal(result.finish.context.session.accessToken, refreshedLoginSession.access_token);
});

test('a plain read with more than a day left replaces the submitted token without a forced refresh', async () => {
  const iat = Math.floor(Date.now() / 1000);
  const healthyToken =
    'fixture.' +
    Buffer.from(JSON.stringify({ iat, exp: iat + 5 * 86400 })).toString('base64url') +
    '.signature';
  const result = await execute({
    demo: false,
    authorizer: boundAuthorizer,
    credentialAccessToken: 'fixture.' + Buffer.from(JSON.stringify({ iat, exp: iat - 60 })).toString('base64url') + '.signature',
    credentialUserEmail: 'saved@example.invalid',
    hasLoginSession: true,
    sessionResponse: { status: 200, data: { ...ordinaryLoginSession, access_token: healthyToken } },
    refreshResponse: { status: 200, data: refreshedLoginSession },
  });
  assert.equal(result.finish.status, 'completed', result.finish.error);
  assert.equal(
    result.requests.filter((request) => new URL(request.url).searchParams.get('refresh') === 'true')
      .length,
    0,
    '令牌仍有效时不得主动续期，否则会把别处还在用的 refresh token 换掉',
  );
  const checkout = result.requests.find((request) => request.url.endsWith('/payments/checkout'))!;
  assert.equal(checkout.headers?.authorization, 'Bearer ' + healthyToken);
  assert.equal(result.finish.context.session.accessToken, healthyToken);
  assert.equal(JSON.parse(result.finish.context.latestSession).accessToken, healthyToken);
  assert.deepEqual(
    result.requests.filter((request) => new URL(request.url).pathname === '/api/auth/session')
      .map((request) => new URL(request.url).search),
    [''],
  );
  assert.ok(
    result.commands.some(
      (c) => c.action === 'step' && c.body.step.name === '建单前跳过强制刷新 · 令牌仍有效',
    ),
  );
});

test('a successful pre-checkout rotation is stamped as the latest Session and checkpointed', async () => {
  const result = await execute({
    demo: false,
    authorizer: boundAuthorizer,
    credentialUserEmail: 'saved@example.invalid',
    hasLoginSession: true,
    refreshResponse: { status: 200, data: refreshedLoginSession },
  });
  assert.equal(result.finish.status, 'completed', result.finish.error);
  const rotation = result.commands.find(
    (command) => command.action === 'checkpoint' && command.body.stage === 'subscription_check',
  );
  assert.ok(rotation, '轮换后必须先把新一代 Session 落盘，失败时控制台才能回传');
  const latest = JSON.parse(rotation.body.context.latestSession);
  assert.equal(latest.accessToken, refreshedLoginSession.access_token);
  assert.equal(latest.sessionToken, refreshedLoginSession.sessionToken);
  assert.ok(
    latest.cookies.some((cookie: any) => cookie.name === '__Secure-next-auth.session-token'),
  );
});

for (const [name, refreshResponse] of [
  ['an upstream refusal', { status: 403, data: { detail: 'Session request refused' } }],
  ['an empty response', { status: 200, data: {} }],
  ['a foreign account', { status: 200, data: { ...refreshedLoginSession, account: { id: 'other' } } }],
  ['a foreign user', { status: 200, data: { ...refreshedLoginSession, user: { id: 'other' } } }],
  ['an unconfirmed user', { status: 200, data: { ...refreshedLoginSession, user: {} } }],
  ['an expired Session', { status: 200, data: { ...refreshedLoginSession, expires: new Date(0).toISOString() } }],
] as const) {
  test(`${name} during the forced Session refresh keeps the accepted plain Session and continues`, async () => {
    const result = await execute({
      demo: false,
      authorizer: boundAuthorizer,
      credentialUserEmail: 'saved@example.invalid',
      hasLoginSession: true,
      sessionResponse: { status: 200, data: ordinaryLoginSession },
      refreshResponse,
    });
    assert.equal(result.finish.status, 'completed', result.finish.error);
    assert.equal(result.finish.context.session.accessToken, ordinaryLoginSession.access_token);
    const sessionRequests = result.requests.filter((request) => new URL(request.url).pathname === '/api/auth/session');
    assert.equal(sessionRequests.length, 2);
    assert.equal(new URL(sessionRequests[0].url).search, '');
    assert.equal(new URL(sessionRequests[1].url).searchParams.get('refresh'), 'true');
    const checkout = result.requests.find((request) => request.url.endsWith('/payments/checkout'))!;
    assert.equal(checkout.headers?.authorization, 'Bearer ' + ordinaryLoginSession.access_token);
    assert.ok(
      result.commands.some(
        (c) => c.action === 'step' && c.body.step.name === 'Session 强制刷新未成功',
      ),
    );
  });
}

const rejectedLoginSession = {
  status: 200,
  data: { ...ordinaryLoginSession, access_token: 'rejected-session-access', error: 'RefreshAccessTokenError' },
};
const cannotParseToken = {
  error: {
    code: 'unauthorized_unknown',
    message: 'Could not parse your authentication token. Please try signing in again.',
  },
};

for (const { name, rejection, cookieResponse } of [
  {
    name: 'the submitted Bearer cannot be parsed and Cookie authentication returns 401',
    rejection: cannotParseToken,
    cookieResponse: { status: 401, data: { detail: { message: 'Unauthorized - Access token is missing' } } },
  },
  {
    name: 'the submitted Bearer was revoked and Cookie authentication returns an anonymous account',
    rejection: { error: { code: 'token_revoked' } },
    cookieResponse: { status: 200, data: { accounts: { default: { account: { account_id: null, plan_type: 'guest' } } } } },
  },
]) {
  test(`${name}: execution stops before payment and asks the customer to renew their Session`, async () => {
    const result = await execute({
      demo: false,
      authorizer: boundAuthorizer,
      credentialUserEmail: 'saved@example.invalid',
      hasLoginSession: true,
      refreshResponse: rejectedLoginSession,
      sessionResponse: rejectedLoginSession,
      accountResponse: (request) => request.headers?.authorization
        ? { status: 401, data: rejection }
        : cookieResponse,
    });
    assert.equal(result.finish.status, 'failed');
    assert.equal(result.finish.failureRetryable, false);
    assert.match(result.finish.error, /Session 已失效/);
    const failure = result.commands.find((command) => command.body.step?.name === '执行失败 · subscription_check');
    assert.equal(failure?.body.step.errorDetail.code, 'SESSION_REVOKED');
    assert.deepEqual(result.requests.filter((request) => request.url.includes('/accounts/check/'))
      .map((request) => request.headers?.authorization), ['Bearer test-access', undefined]);
    assert.equal(result.requests.filter((request) => request.url.endsWith('/api/auth/session')).length, 2);
    assert.equal(result.requests.some((request) => request.method === 'POST'), false);
    assert.equal(result.commands.some((command) => command.action === 'card' || command.action === 'authorize'), false);
  });
}

test('an unparseable Bearer can recover a read with the current token for the same account', async () => {
  const now = Math.floor(Date.now() / 1000);
  const currentToken = 'fixture.' + Buffer.from(JSON.stringify({ iat: now, exp: now + 3600 })).toString('base64url') + '.signature';
  const result = await execute({
    demo: false,
    authorizer: boundAuthorizer,
    credentialUserEmail: 'saved@example.invalid',
    hasLoginSession: true,
    refreshResponse: rejectedLoginSession,
    sessionResponse: rejectedLoginSession,
    recoverySessionResponse: { status: 200, data: { ...ordinaryLoginSession, access_token: currentToken } },
    accountResponse: (request) => request.headers?.authorization === 'Bearer test-access'
      ? { status: 401, data: cannotParseToken }
      : undefined,
  });
  assert.equal(result.finish.status, 'completed', result.finish.error);
  assert.deepEqual(result.requests.filter((request) => request.url.includes('/accounts/check/'))
    .map((request) => request.headers?.authorization), ['Bearer test-access', 'Bearer ' + currentToken]);
});

test('a foreign account in a successful account check keeps the original account mismatch', async () => {
  const result = await execute({
    demo: false,
    authorizer: boundAuthorizer,
    credentialUserEmail: 'saved@example.invalid',
    hasLoginSession: true,
    refreshResponse: rejectedLoginSession,
    accountResponse: () => ({ status: 200, data: { accounts: { default: { account: { account_id: 'other' } } } } }),
  });
  assert.equal(result.finish.status, 'failed');
  assert.equal(result.finish.error, '订阅查询未返回原账号');
  assert.equal(result.finish.failureRetryable, undefined);
  assert.equal(result.requests.some((request) => request.method === 'POST'), false);
});

test('a checkout write with an unparseable Bearer stops without replaying the POST', async () => {
  const result = await execute({
    demo: false,
    authorizer: boundAuthorizer,
    credentialUserEmail: 'saved@example.invalid',
    checkoutResponse: { status: 401, headers: {}, data: cannotParseToken, body: JSON.stringify(cannotParseToken) },
  });
  assert.equal(result.finish.status, 'failed');
  assert.equal(result.finish.failureRetryable, false);
  assert.match(result.finish.error, /Session 已失效/);
  assert.equal(result.requests.filter((request) => request.url.endsWith('/payments/checkout')).length, 1);
  assert.equal(result.requests.some((request) => request.url.endsWith('/api/auth/session')), false);
  assert.equal(result.commands.some((command) => command.action === 'card'), false);
});

async function execute(
  options: {
    plan?: string;
    creditQuantity?: number;
    merchantCreditCurrency?: string;
    omitCreditTaxCurrency?: boolean;
    omitCreditMerchantCurrency?: boolean;
    changedCreditCurrency?: string;
    changedCreditQuote?: number;
    changedHostedQuote?: number;
    cleanup?: Assignment['run']['workflow']['cleanup'];
    checkoutMode?: 'custom' | 'hosted';
    checkoutModeFallbackFrom?: 'custom' | 'hosted';
    cleanupChat?: ExecutionServices['cleanupChat'];
    returnedCheckoutId?: string;
    apiStatus?: number;
    accountResponse?: (input: HttpInput) => Pick<HttpOutput, 'status' | 'data'> | undefined;
    active?: boolean;
    delinquentSubscription?: { willRenew?: boolean; cancellationUnconfirmed?: boolean };
    paymentEnabled?: boolean;
    resumed?: boolean;
    demo?: boolean;
    authorizer?: SentinelAuthorizer;
    elementsShape?: 'current' | 'conflicting';
    elements?: Record<string, unknown>;
    customerSession?: string;
    snapshotCustomerSession?: string;
    checkoutConfigurationOnly?: boolean;
    checkoutStripe?: Record<string, unknown>;
    taxStripe?: Record<string, unknown>;
    snapshotConfirmReturnUrl?: string;
    omitMerchantReturnUrl?: boolean;
    stripeAccount?: string;
    stripeProvider?: boolean;
    sdkWrongCard?: boolean;
    tokenResponse?: (input: HttpInput, cancellation: AbortController) => Promise<HttpOutput>;
    tokenData?: any;
    intentResponse?: (input: HttpInput) => HttpOutput;
    merchantDisconnect?: boolean;
    merchantData?: any;
    merchantStatus?: number;
    checkoutCustomer?: string;
    card?: { number: string; expiry: string; cvc: string; lastFour?: string };
    nestedTaxQuote?: boolean;
    hostedUrlConfig?: boolean;
    hostedKeyMissing?: boolean;
    hostedPageStatus?: number;
    hostedPageAmount?: number;
    hostedSubmissionError?: string;
    hostedAddressStatus?: number;
    hostedNoPaymentPage?: boolean;
    billingCountry?: string;
    credentialAccessToken?: string;
    credentialUserEmail?: string;
    hasLoginSession?: boolean;
    sessionResponse?: Pick<HttpOutput, 'status' | 'data'>;
    recoverySessionResponse?: Pick<HttpOutput, 'status' | 'data'>;
    refreshResponse?: Pick<HttpOutput, 'status' | 'data'>;
    refreshedUserEmail?: string;
    defaultBillingEmail?: string;
    billingPhone?: string;
    boundBillingEmail?: string;
    proxyUrl?: string;
    beforeCommand?: (action: string, body: any, context: RuntimeContext) => void;
    checkoutResponse?: HttpOutput | ((input: HttpInput) => HttpOutput | undefined);
    transportAttemptAudit?: boolean;
    transportRetryAudit?: boolean;
    initialContext?: RuntimeContext;
    clientMetadata?: Record<string, string>;
    checkoutReadResponse?: HttpOutput;
    authorizeFailures?: number;
    cdkPaymentCurrency?: string | null;
  } = {},
) {
  const environment = createEnvironment('PH', options.proxyUrl || '');
  const cancellation = new AbortController();
  const assignment = {
    run: {
      id: 'custom-order',
      order: {
        cdkRedeemType: options.plan ?? 'gpt_plus',
        cdkPaymentCurrency: options.cdkPaymentCurrency === null ? undefined : options.cdkPaymentCurrency ?? 'PHP',
      },
      workflow: {
        plan: options.plan ?? 'gpt_plus',
        creditQuantity: options.creditQuantity,
        cleanup: options.cleanup ?? {},
        checkoutMode: options.checkoutMode,
        checkoutModeFallbackFrom: options.checkoutModeFallbackFrom,
        billingCountry: options.billingCountry,
      },
      paymentSubmitted: false,
      dispatches: {},
    },
    context: {
      environment,
      credential: JSON.stringify({
        accessToken: options.credentialAccessToken ?? 'test-access',
        account: { id: 'demo-account' },
        ...(options.hasLoginSession ? { sessionToken: 'fixture-login-session' } : {}),
        ...(options.credentialUserEmail
          ? { user: { id: 'demo-user', email: options.credentialUserEmail } }
          : {}),
      }),
      customerSessionClientSecret: options.customerSession,
      ...(options.clientMetadata ? { metadata: options.clientMetadata } : {}),
      ...(options.billingCountry
        ? { billingAddress: { state: 'WY', source: 'generated' } }
        : {}),
      ...(options.boundBillingEmail
        ? {
            billingEmailBinding: {
              provider: 'chatgpt',
              source: 'session',
              email: options.boundBillingEmail,
            },
            email: options.boundBillingEmail,
          }
        : {}),
      ...(options.resumed
        ? {
            originalSubscription: { has_active_subscription: !!options.active },
          }
        : {}),
    },
    mode: 'execute',
    paymentEnabled: options.paymentEnabled ?? true,
    demo: options.demo ?? true,
    billing: {
      name: 'Test',
      line1: options.billingCountry === 'US' ? '232 West Yellowstone Avenue' : '123 Test St',
      city: options.billingCountry === 'US' ? 'Cody' : 'Manila',
      ...(options.billingCountry === 'US' ? { state: 'WY' } : {}),
      postalCode: options.billingCountry === 'US' ? '82414' : '1000',
      country: options.billingCountry || 'PH',
      email: options.defaultBillingEmail,
      phone: options.billingPhone,
    },
  } as Assignment;
  if (options.initialContext) {
    assignment.context = structuredClone(options.initialContext);
    assignment.billing = assignment.context.billing || undefined;
  }
  const requests: HttpInput[] = [],
    commands: { action: string; body: any }[] = [],
    optionLog: { path: string; options?: any }[] = [];
  const card = options.card || {
    number: '4242424242424242',
    expiry: '12/30',
    cvc: '123',
  };
  let sdkRequest: any, activeChecks = 0;
  let willRenew = options.delinquentSubscription?.willRenew;
  class Transport extends DemoTransport {
    constructor() {
      super(0, options.merchantCreditCurrency);
    }
    override async request(input: HttpInput, requestOptions?: TransportRequestOptions) {
      const url = new URL(input.url);
      if (url.pathname === '/backend-api/payments/checkout' && options.transportAttemptAudit)
        await requestOptions?.onAttempt?.({
          requestId: '11111111-1111-4111-8111-111111111111',
          attemptId: '22222222-2222-4222-8222-222222222222',
          attempt: 1, method: input.method, targetHost: url.hostname, outcome: 'running',
          startedAt: new Date().toISOString(), elapsedMs: 0, totalElapsedMs: 0,
        });
      if (url.pathname === '/backend-api/payments/checkout' && options.transportRetryAudit)
        await requestOptions?.onAttempt?.({
          requestId: '11111111-1111-4111-8111-111111111111',
          attemptId: '33333333-3333-4333-8333-333333333333',
          attempt: 2, method: input.method, targetHost: url.hostname, outcome: 'running',
          startedAt: new Date().toISOString(), elapsedMs: 0, totalElapsedMs: 0,
        });
      requests.push(input);
      optionLog.push({ path: url.pathname, options: requestOptions });
      if (url.pathname.endsWith('/checkout/taxes') &&
          (options.changedCreditQuote || options.changedCreditCurrency || options.omitCreditTaxCurrency)) {
        const response = await super.request(input);
        const snapshot = response.data.checkout_session;
        const recheck = requests.filter((request) => request.url.endsWith('/checkout/taxes')).length > 1;
        if (!recheck && options.omitCreditTaxCurrency) delete snapshot.currency;
        if (recheck && options.changedCreditQuote) snapshot.amount_total = options.changedCreditQuote;
        if (recheck && options.changedCreditCurrency) snapshot.currency = options.changedCreditCurrency;
        return response;
      }
      if (url.pathname.includes('/checkout/openai_llc/') && options.omitCreditMerchantCurrency) {
        const response = await super.request(input);
        delete response.data.checkout_session.currency;
        return response;
      }
      if (
        url.pathname.startsWith('/v1/payment_pages/') && input.method === 'GET' &&
        options.changedHostedQuote && commands.some((command) => command.action === 'card')
      ) {
        const response = await super.request(input);
        response.data.total_summary.due = options.changedHostedQuote;
        return response;
      }
      // m.stripe.com issues the device identity the payment method must name.
      if (url.hostname === 'm.stripe.com' && url.pathname === '/6')
        return { status: 200, headers: {}, body: JSON.stringify(MINTED_DEVICE), data: MINTED_DEVICE };
      if (url.pathname.includes('/checkout/openai_llc/') && options.checkoutReadResponse)
        return options.checkoutReadResponse;
      if (url.pathname === '/backend-api/payments/checkout' && options.checkoutResponse) {
        const response = typeof options.checkoutResponse === 'function'
          ? options.checkoutResponse(input)
          : options.checkoutResponse;
        if (response) return response;
      }
      if (url.pathname.endsWith('/payments/checkout') && options.checkoutStripe) {
        const response = await super.request(input);
        Object.assign(response.data, options.checkoutStripe);
        return response;
      }
      if (url.pathname.endsWith('/checkout/taxes') && options.taxStripe) {
        const response = await super.request(input);
        Object.assign(response.data.checkout_session, options.taxStripe);
        return response;
      }
      if (url.pathname.endsWith('/payments/checkout') && options.checkoutConfigurationOnly) {
        const response = await super.request(input);
        Object.assign(response.data, { publishable_key: 'pk_test_original', customer_session_client_secret: 'cuss_original', confirm_return_url: 'https://chatgpt.com/checkout/verify?stripe_session_id=' + response.data.internal_checkout_session_id });
        return response;
      }
      if (url.pathname.endsWith('/checkout/taxes') && options.checkoutConfigurationOnly) {
        const response = await super.request(input);
        delete response.data.checkout_session.publishable_key;
        return response;
      }
      if (url.pathname.includes('/checkout/openai_llc/') && options.merchantData?.status === 'subscription_limit' && !options.merchantData.client_secret && !options.merchantData.payment_intent) {
        return { status: 200, headers: {}, body: '', data: { checkout_session: { id: JSON.parse(requests.find(request => request.url.endsWith('/checkout/confirm'))!.body!).checkout_session_id, status: 'open', payment_status: 'unpaid' } } };
      }
      if (
        url.pathname === '/api/auth/session' &&
        url.searchParams.get('refresh') === 'true' &&
        options.refreshResponse
      ) {
        const { status, data } = options.refreshResponse;
        return { status, headers: {}, body: JSON.stringify(data), data };
      }
      if (url.pathname === '/api/auth/session' && !url.search && options.sessionResponse) {
        const recovery = requests.some((request) => request.url.includes('/accounts/check/'));
        const { status, data } = (recovery && options.recoverySessionResponse) || options.sessionResponse;
        return { status, headers: {}, body: JSON.stringify(data), data };
      }
      if (url.pathname === '/api/auth/session' && options.refreshedUserEmail) {
        const response = await super.request(input);
        response.data.user = { email: options.refreshedUserEmail };
        return response;
      }
      assert.notEqual(url.pathname, '/', 'Sentinel authorization must not depend on a homepage navigation');
      if (url.pathname.includes('/accounts/check/')) {
        const accountResponse = options.accountResponse?.(input);
        if (accountResponse)
          return { ...accountResponse, headers: {}, body: JSON.stringify(accountResponse.data) };
        if (options.apiStatus)
          return {
            status: options.apiStatus,
            headers: {},
            body: '',
            data: { message: 'account denied' },
          };
        const response = await super.request(input);
        const account = response.data.accounts.default;
        const active = Boolean(options.active || options.delinquentSubscription);
        account.entitlement.has_active_subscription = active;
        account.account.plan_type = active ? 'plus' : 'free';
        if (options.delinquentSubscription) {
          Object.assign(account.entitlement, {
            is_delinquent: true,
            subscription_id: 'sub_old',
            subscription_plan: 'chatgptplusplan',
          });
          account.last_active_subscription = { subscription_id: 'sub_old', will_renew: willRenew };
        }
        return response;
      }
      if (options.delinquentSubscription && url.pathname === '/backend-api/subscriptions') {
        assert.equal(url.searchParams.get('account_id'), 'demo-account');
        assert.equal(input.headers?.['chatgpt-account-id'], 'demo-account');
        return { status: 200, headers: {}, body: '', data: { subscription: { will_renew: willRenew } } };
      }
      if (options.delinquentSubscription && url.pathname === '/backend-api/subscriptions/cancel') {
        assert.deepEqual(JSON.parse(input.body!), { account_id: 'demo-account' });
        assert.equal(input.headers?.['chatgpt-account-id'], 'demo-account');
        if (!options.delinquentSubscription.cancellationUnconfirmed) willRenew = false;
        return { status: 200, headers: {}, body: '', data: { success: true } };
      }
      if (url.pathname.endsWith('/elements/sessions') && (options.elementsShape || options.elements)) {
        const response = await super.request(input);
        if (options.elementsShape) {
          response.data.session_id = response.data.id;
          if (options.elementsShape === 'current') delete response.data.id;
          else response.data.id = 'another-elements-session';
        }
        Object.assign(response.data, options.elements);
        return response;
      }
      if (url.pathname.endsWith('/checkout/taxes') && options.snapshotConfirmReturnUrl) {
        const response = await super.request(input);
        response.data.checkout_session.confirm_return_url = options.snapshotConfirmReturnUrl;
        delete response.data.checkout_session.return_url;
        return response;
      }
      if (url.pathname.endsWith('/checkout/confirm') && options.omitMerchantReturnUrl) {
        const response = await super.request(input);
        delete response.data.confirm_return_url;
        return response;
      }
      if (
        url.pathname.endsWith('/checkout/taxes') &&
        (options.snapshotCustomerSession || options.stripeAccount)
      ) {
        const response = await super.request(input);
        response.data.checkout_session.customer_session_client_secret = options.snapshotCustomerSession;
        response.data.checkout_session.stripe_account = options.stripeAccount;
        return response;
      }
      if (url.pathname.endsWith('/checkout/taxes') && (options.hostedUrlConfig || options.hostedKeyMissing)) {
        const response = await super.request(input);
        const c = response.data.checkout_session;
        const bytes = Buffer.from(JSON.stringify({ apiKey: c.publishable_key }));
        for (let i = 0; i < bytes.length; i++) bytes[i] ^= 5;
        c.url = options.hostedUrlConfig
          ? 'https://checkout.stripe.com/c/pay/' + c.id + '#' + bytes.toString('base64')
          : undefined;
        delete c.publishable_key;
        return response;
      }
      if (url.pathname.endsWith('/checkout/taxes') && options.nestedTaxQuote) {
        const response = await super.request(input);
        const snapshot = response.data.checkout_session;
        snapshot.checkout_state = {
          currency: 'php',
          total: { total: { minorUnitsAmount: 32100 } },
        };
        delete snapshot.amount_total;
        delete snapshot.currency;
        return response;
      }
      if (url.pathname.endsWith('/checkout/taxes') && options.checkoutCustomer) {
        const response = await super.request(input);
        response.data.checkout_session.customer = options.checkoutCustomer;
        return response;
      }
      if (url.pathname.endsWith('/confirmation_tokens')) {
        if (options.tokenResponse) return options.tokenResponse(input, cancellation);
        if (options.tokenData)
          return {
            status: 200,
            headers: {},
            body: JSON.stringify(options.tokenData),
            data: options.tokenData,
          };
      }
      if (url.pathname.startsWith('/v1/payment_pages/') && input.method === 'GET' && options.hostedPageStatus)
        return {
          status: options.hostedPageStatus,
          headers: {},
          body: '',
          data: { error: { message: 'original page key rejected' } },
        };
      if (
        url.pathname.startsWith('/v1/payment_pages/') &&
        input.method === 'POST' &&
        !url.pathname.endsWith('/confirm') &&
        options.hostedAddressStatus
      )
        return {
          status: options.hostedAddressStatus,
          headers: {},
          body: '',
          data: { error: { message: 'invalid tax region' } },
        };
      // 0 元单在 Stripe 里是 complete + no_payment_required。
      if (url.pathname.startsWith('/v1/payment_pages/') && input.method === 'GET' && options.hostedNoPaymentPage) {
        const response = await super.request(input);
        response.data.status = 'complete';
        response.data.payment_status = 'no_payment_required';
        if (options.hostedPageAmount !== undefined)
          response.data.total_summary = { due: options.hostedPageAmount, total: options.hostedPageAmount };
        return response;
      }
      // 线上 hosted 页面：改账单地区后应付金额会变，submission_attempt 承载审批后的失败。
      if (
        url.pathname.startsWith('/v1/payment_pages/') &&
        input.method === 'GET' &&
        (options.hostedPageAmount !== undefined || options.hostedSubmissionError)
      ) {
        const response = await super.request(input);
        if (options.hostedPageAmount !== undefined)
          response.data.total_summary = {
            due: options.hostedPageAmount,
            total: options.hostedPageAmount,
          };
        if (options.hostedSubmissionError)
          response.data.submission_attempt = {
            state: 'failed',
            error: { code: options.hostedSubmissionError },
          };
        return response;
      }
      if (url.pathname.endsWith('/checkout') && options.returnedCheckoutId)
        return {
          status: 200,
          headers: {},
          body: '',
          data: { internal_checkout_session_id: options.returnedCheckoutId },
        };
      if (url.pathname.endsWith('/checkout/confirm') && options.merchantData)
        return {
          status: options.merchantStatus || 200,
          headers: {},
          body: JSON.stringify(options.merchantData),
          data: options.merchantData,
        };
      if (url.pathname.endsWith('/checkout/confirm') && options.merchantDisconnect)
        throw new Error('merchant response connection lost');
      if (url.pathname.startsWith('/v1/payment_intents/') && options.intentResponse)
        return options.intentResponse(input);
      return super.request(input);
    }
  }
  const activeStages = new Set<string>();
  const authorizeAttempts = new Map<string, number>();
  const control: Control = {
    signal: cancellation.signal,
    async assertActive(stage) {
      activeChecks++;
      if (stage) activeStages.add(stage);
    },
    async request(action, body = {}) {
      options.beforeCommand?.(action, body, assignment.context);
      if (action === 'authorize') {
        const kind = String((body as any).action),
          attempt = (authorizeAttempts.get(kind) || 0) + 1;
        authorizeAttempts.set(kind, attempt);
        if (attempt <= (options.authorizeFailures || 0))
          throw Object.assign(new Error('CDK 暂时不可达'), { status: 503, code: 'CDK_UNAVAILABLE' });
      }
      commands.push({ action, body: structuredClone(body) });
      if (action === 'authorize') assignment.run.dispatches[(body as any).action] = new Date().toISOString();
      if (action === 'card') return card;
      if (action === 'verification' && body.action === 'start')
        return { challengeId: 'customer-challenge', kind: 'stripe', state: 'waiting', expiresAt: Date.now() + 300000 };
      return {};
    },
  };
  const transport = new Transport();
  await new ProtocolEngine(
    assignment,
    control,
    transport,
    options.authorizer,
    options.stripeProvider
      ? async (request) => {
          sdkRequest = request;
          return {
            id: 'ctoken_sdkfixture',
            lastFour: options.sdkWrongCard ? '9999' : request.cardLastFour,
          };
        }
      : undefined,
    options.cleanupChat,
  ).execute();
  return {
    assignment,
    requests,
    commands,
    sdkRequest,
    activeChecks,
    activeStages,
    card,
    control,
    transport,
    optionLog,
    authorizeAttempts: Object.fromEntries(authorizeAttempts),
    finish: commands.filter((c) => c.action === 'finish').at(-1)?.body,
  };
}

const creditWorkflow = {
  plan: 'gpt_credits_custom',
  creditQuantity: 28,
  merchantCreditCurrency: 'php',
  demo: false,
  authorizer: boundAuthorizer,
  credentialUserEmail: 'session@example.invalid',
  credentialAccessToken: 'fixture.' +
    Buffer.from(JSON.stringify({ 'https://api.openai.com/auth': { chatgpt_account_id: 'demo-account' } })).toString('base64url') +
    '.signature',
} as const;

for (const checkoutMode of ['custom', 'hosted'] as const) {
  test(`${checkoutMode} credit checkout uses the original quote and only returns bound payment evidence`, async () => {
    const result = await execute({
      ...creditWorkflow, checkoutMode, active: true, merchantCreditCurrency: 'clp',
      cdkPaymentCurrency: checkoutMode === 'custom' ? 'JPY' : null,
      billingCountry: 'US',
      cleanup: { cancel: true, refresh: false, invoices: false },
    });
    assert.equal(result.finish.status, 'completed', result.finish.error);
    assert.deepEqual(result.finish.context.creditPaymentReceipt, {
      checkoutId: result.finish.context.checkout.id,
      ...(checkoutMode === 'custom' ? { paymentIntentId: result.finish.context.intent.id } : {}),
    });
    const create = result.requests.find((request) => request.url.endsWith('/payments/checkout'))!;
    // Replayed from the credit modal capture (chatgpt.com.har, 2026-12-03).
    const created = JSON.parse(create.body!);
    assert.deepEqual(Object.keys(created).sort(), [
      'cancel_url', 'checkout_appearance', 'checkout_source', 'checkout_ui_mode',
      'credit_purchase_data', 'entry_point', 'prefetch', 'purchase_attempt_id', 'supports_oaics_credit_modal',
      'supports_saved_payment_link',
    ]);
    assert.equal(created.entry_point, 'codex_credit_purchase_modal');
    assert.deepEqual(created.credit_purchase_data, {
      quantity: 28, unit: 'credit', account_id: 'demo-account', discount_offer_id: 'credit-volume-v1',
    });
    // 额度单在建单前拿不到币种（币种由建单回包的会话给出），而 billing_details
    // 是带必填字段的对象：发空对象会被上游按缺字段拒绝（HTTP 422）。没有币种就整键不发。
    assert.equal(created.billing_details, undefined);
    assert.equal(created.cancel_url, 'https://chatgpt.com/settings/usage?tab=overview');
    assert.equal(created.checkout_ui_mode, checkoutMode);
    assert.equal(created.checkout_source, 'chatgpt_web_merged');
    assert.equal(create.headers?.['x-openai-checkout-source'], 'chatgpt_web_merged');
    assert.equal(create.headers?.['chatgpt-account-id'], 'demo-account');
    assert.equal(created.checkout_appearance, 'light');
    assert.equal(created.supports_saved_payment_link, true);
    assert.equal(created.prefetch, false);
    assert.equal(created.supports_oaics_credit_modal, false);
    assert.match(created.purchase_attempt_id, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    // The create call never carries the checkout-view marker; the capture puts
    // it on the session read instead.
    assert.equal(create.headers?.['x-openai-codex-checkout-view'], undefined);
    assert.ok(!result.requests.some((request) => request.url.includes('/checkout_pricing_config/')));
    const taxes = result.requests.filter((request) => request.url.endsWith('/checkout/taxes'))
      .map((request) => JSON.parse(request.body!));
    assert.equal(taxes[0].currency, undefined);
    for (const body of taxes) {
      assert.equal(body.billing_country, 'US');
      assert.equal(body.billing_address.country, 'US');
      assert.equal(body.billing_address.postal_code, '82414');
    }
    if (checkoutMode === 'custom') assert.equal(taxes[1].currency, 'clp');
    const card = result.commands.findIndex((command) => command.action === 'card');
    const quote = result.commands.findIndex((command) => command.body.stage === 'credit_quote_ready');
    assert.ok(quote >= 0 && quote < card);
    const context = result.commands[quote].body.context;
    assert.equal(context.snapshot.currency, 'clp');
    assert.equal(context.snapshot.id, context.checkout.id);
    // 充值不走订阅查询，但建单前必须先做一次受保护的账号读取：死会话要死在
    // Sentinel 授权之前，而不是死在付款路径上。
    const sessionProof = result.requests.findIndex((request) => request.url.includes('/accounts/check/'));
    assert.ok(sessionProof >= 0);
    assert.ok(sessionProof < result.requests.findIndex((request) => request.url.endsWith('/payments/checkout')));
    assert.ok(!result.requests.some((request) => /\/subscriptions|\/checkout_session$/.test(request.url)));
    assert.ok(!result.commands.some((c) => c.action === 'authorize' && c.body.action === 'registration'));
    assert.equal(result.finish.context.cleanup.cancel.status, 'skipped');

    const elements = new URL(result.requests.find((request) => request.url.includes('/elements/sessions?'))!.url);
    assert.equal(elements.searchParams.get('deferred_intent[mode]'), 'payment');
    assert.equal(elements.searchParams.get('deferred_intent[currency]'), 'clp');
    const token = new URLSearchParams(result.requests.find((request) => request.url.endsWith('/confirmation_tokens'))!.body!);
    assert.equal(token.get('setup_future_usage'), null);
    assert.equal(token.get('client_context[mode]'), 'payment');
    assert.equal(token.get('client_context[currency]'), 'clp');
    if (checkoutMode === 'hosted') {
      assert.equal(context.hostedAmount, 2000);
      const approval = result.requests.find((request) => request.url.endsWith('/checkout/approve'))!;
      assert.deepEqual(JSON.parse(approval.body!), {
        checkout_session_id: context.checkout.id, processor_entity: 'openai_llc',
      });
    } else {
      const confirm = result.requests.find((request) => request.url.endsWith('/checkout/confirm'))!;
      assert.equal(JSON.parse(confirm.body!).confirmed_credit_amount_due_minor_units, 2000);
      assert.equal(JSON.parse(confirm.body!).confirmed_credit_invoice_total_minor_units, 2000);
      assert.equal(JSON.parse(confirm.body!).confirmed_credit_currency, 'clp');
    }
  });
}

test('a missing initial credit tax currency can come from the original merchant checkout or Hosted page', async () => {
  for (const checkoutMode of ['custom', 'hosted'] as const) {
    const result = await execute({
      ...creditWorkflow,
      checkoutMode,
      omitCreditTaxCurrency: true,
      omitCreditMerchantCurrency: checkoutMode === 'hosted',
      cdkPaymentCurrency: 'USD',
    });
    assert.equal(result.finish.status, 'completed', result.finish.error);
    assert.equal(result.finish.context.checkout.currency, 'PHP');
    const sessionRead = result.requests.find((request) =>
      new URL(request.url).pathname.endsWith('/openai_llc/' + result.finish.context.checkout.id),
    );
    assert.ok(sessionRead, 'the credit flow reads the created session back');
    // The session read is a "view" call whatever the mode is: markers on, the
    // two cache headers off, and the checkout-view marker the captures show.
    assert.equal(sessionRead!.headers?.['x-openai-codex-checkout-view'], '1');
    assert.equal(sessionRead!.headers?.['originator'], 'Codex Browser');
    assert.equal(sessionRead!.headers?.accept, '*/*');
    assert.equal(sessionRead!.headers?.['cache-control'], undefined);
  }
});

test('a credit pricing currency is preferred to separate billing metadata', async () => {
  const result = await execute({
    ...creditWorkflow,
    merchantCreditCurrency: 'clp',
    checkoutStripe: { currency: 'CLP', billing_details: { currency: 'JPY' } },
    taxStripe: { billing_details: { currency: 'JPY' } },
  });
  assert.equal(result.finish.status, 'completed', result.finish.error);
  const firstTaxes = result.requests.find((request) => request.url.endsWith('/checkout/taxes'))!;
  assert.equal(JSON.parse(firstTaxes.body!).currency, 'clp');
  assert.equal(result.finish.context.checkout.currency, 'CLP');
});

test('missing or changed credit currency blocks payment without using CDK currency', async () => {
  const missing = await execute({
    ...creditWorkflow, omitCreditTaxCurrency: true, omitCreditMerchantCurrency: true, cdkPaymentCurrency: 'PHP',
  });
  assert.equal(missing.finish.status, 'failed');
  assert.match(missing.finish.error, /结账币种缺失/);
  assert.ok(!missing.commands.some((command) => command.action === 'card'));
  const changed = await execute({
    ...creditWorkflow, changedCreditCurrency: 'jpy', cdkPaymentCurrency: 'JPY',
  });
  assert.equal(changed.finish.status, 'failed');
  assert.match(changed.finish.error, /结账币种.*已变化/);
  assert.ok(!changed.commands.some((command) => command.action === 'authorize'));
});

test('a changed credit quote stops before all payment dispatches', async () => {
  for (const options of [
    { checkoutMode: 'custom', changedCreditQuote: 2100 },
    { checkoutMode: 'hosted', changedHostedQuote: 2100 },
  ] as const) {
    const result = await execute({ ...creditWorkflow, ...options });
    assert.equal(result.finish.status, 'failed');
    assert.match(result.finish.error, /应付金额已变化/);
    assert.ok(result.commands.some((command) => command.action === 'card'));
    assert.ok(!result.commands.some((command) => command.action === 'authorize'));
  }
});

test('bad credit quantity, conflicting identity and subscription checkout fail before card allocation', async () => {
  for (const [options, error] of [
    [{ creditQuantity: 0 }, /充值额度无效/],
    [{ plan: 'gpt_credits_2500', creditQuantity: 5000 }, /充值额度无效/],
    [{ credentialAccessToken: 'no-account-token' }, /无法核对原充值账号/],
    [{ checkoutStripe: { checkout_kind: 'subscription' } }, /不匹配/],
  ] as const) {
    const result = await execute({ ...creditWorkflow, ...options });
    assert.equal(result.finish.status, 'failed');
    assert.match(result.finish.error, error);
    assert.ok(!result.commands.some((command) => ['card', 'authorize'].includes(command.action)));
  }
});

test('a revoked credit Session fails at the pre-checkout proof before Sentinel or card allocation', async () => {
  const result = await execute({
    ...creditWorkflow,
    accountResponse: () => ({ status: 401, data: { error: { code: 'token_revoked' } } }),
  });
  assert.equal(result.finish.status, 'failed');
  assert.match(result.finish.error, /Session 已失效/);
  assert.equal(result.finish.failureRetryable, false);
  assert.ok(
    result.commands.some((c) => c.action === 'step' && c.body.step.name === '建单前核验本单账号'),
    '充值建单前必须先做一次受保护的账号读取',
  );
  assert.ok(!result.requests.some((request) => request.url.endsWith('/payments/checkout')));
  assert.ok(!result.commands.some((command) => ['card', 'authorize'].includes(command.action)));
});

test('a setup-only credit response remains uncertain without confirming another payment', async () => {
  const result = await execute({
    ...creditWorkflow,
    merchantData: { status: 'success', client_secret: 'seti_fixture_secret_fixture' },
  });
  assert.equal(result.finish.status, 'pending_confirmation');
  assert.equal(result.finish.context.creditPaymentReceipt, undefined);
  assert.equal(result.finish.context.creditPaymentDecline, undefined);
  assert.deepEqual(result.commands.filter((c) => c.action === 'authorize').map((c) => c.body.action), ['merchant_confirm']);
});

test('a credit Intent with the wrong amount never proceeds to Stripe confirmation', async () => {
  const result = await execute({
    ...creditWorkflow,
    merchantData: {
      status: 'success',
      payment_intent: {
        id: 'pi_original', client_secret: 'pi_original_secret_fixture',
        status: 'requires_confirmation', amount: 4000, currency: 'php',
      },
    },
  });
  assert.equal(result.finish.status, 'pending_confirmation');
  assert.match(result.finish.error, /金额或币种不符/);
  assert.equal(result.finish.context.creditPaymentReceipt, undefined);
  assert.ok(!result.commands.some((c) => c.action === 'authorize' && c.body.action === 'stripe_confirm'));
});

for (const status of [200, 402]) {
  test(`credit card insufficient funds (${status}) carries the bound decline and never runs cleanup`, async () => {
    const result = await execute({
      ...creditWorkflow,
      intentResponse(input) {
        const id = new URL(input.url).pathname.split('/')[3];
        const lastError = {
          type: 'card_error', code: 'card_declined', decline_code: 'insufficient_funds',
          message: 'Your card has insufficient funds.',
        };
        const intent = {
          id, status: 'requires_payment_method', amount: 2000, currency: 'php',
          last_payment_error: lastError,
        };
        const data = status === 402 ? { error: { ...lastError, payment_intent: intent } } : intent;
        return { status, headers: {}, data, body: JSON.stringify(data) };
      },
    });
    assert.equal(result.finish.status, 'failed');
    assert.equal(result.finish.paymentOutcome, 'failed');
    assert.deepEqual(result.finish.context.creditPaymentDecline, {
      checkoutId: result.finish.context.checkout.id, paymentIntentId: result.finish.context.intent.id,
    });
    assert.equal(result.finish.context.creditPaymentReceipt, undefined);
    assert.ok(!result.requests.some((request) => /\/subscriptions\/|\/checkout_session$|\/invoices/.test(request.url)));
    assert.equal(result.requests.filter((request) => request.url.endsWith('/checkout/confirm')).length, 1);
  });
}

test('custom execution persists recovery boundaries without redundant phase or authorization checkpoints', async () => {
  const result = await execute({ demo: false, authorizer: boundAuthorizer,
    credentialUserEmail: 'session@example.invalid' });
  assert.equal(result.finish.status, 'completed', result.finish.error);
  const stages = result.commands.filter((c) => c.action === 'checkpoint').map((c) => c.body.stage);
  assert.deepEqual(stages, ['billing_email_ready', 'subscription_ready', 'checkout_created',
    'taxes_ready', 'elements_ready', 'confirmation_token_ready', 'intent_ready']);
  assert.equal(result.activeStages.size, 0);
  const loggedStages = result.commands.filter((c) => c.action === 'step').map((c) => c.body.step.request?.stage);
  for (const stage of ['proxy_check', 'subscription_check', 'checkout'])
    assert.ok(loggedStages.includes(stage), stage);
  assert.ok(!result.commands.some((c) => c.action === 'step' && c.body.step.name === '保存执行进度'));
  assert.equal(result.commands.filter((c) => c.action === 'card').length, 1);
  assert.deepEqual(result.commands.filter((c) => c.action === 'authorize').map((c) => c.body.action),
    ['merchant_confirm', 'stripe_confirm', 'registration']);
});

test('Stripe requests retain the connected account when the tax response omits it', async () => {
  const result = await execute({
    demo: false,
    authorizer: boundAuthorizer,
    checkoutStripe: { publishable_key: 'pk_test_demo', stripe_account: 'acct_original' },
  });
  assert.equal(result.finish.status, 'completed', result.finish.error);
  const stripe = result.requests.filter((request) => new URL(request.url).hostname === 'api.stripe.com');
  assert.ok(stripe.length > 0);
  assert.ok(stripe.every((request) => request.headers?.['Stripe-Account'] === 'acct_original'));
});

test('conflicting or invalid Stripe configuration stops before Stripe calls and card selection', async () => {
  for (const options of [
    { checkoutStripe: { publishable_key: 'pk_test_original' }, error: /publishable key 前后不一致/ },
    {
      checkoutStripe: { stripe_account: 'acct_original' },
      taxStripe: { stripe_account: 'acct_other' },
      error: /Stripe-Account 前后不一致/,
    },
    { taxStripe: { livemode: true }, error: /Stripe 环境与 publishable key 不一致/ },
    { checkoutStripe: { publishable_key: 'sk_test_misrouted' }, error: /publishable key 格式无效/ },
  ]) {
    const result = await execute({ demo: false, authorizer: boundAuthorizer, ...options });
    assert.equal(result.finish.status, 'failed');
    assert.equal(result.finish.failureRetryable, false);
    assert.match(result.finish.error, options.error);
    assert.doesNotMatch(result.finish.error, /sk_test_misrouted|acct_other/);
    assert.equal(result.requests.some((request) => new URL(request.url).hostname === 'api.stripe.com'), false);
    assert.equal(result.commands.some(({ action }) => action === 'card' || action === 'authorize'), false);
  }
});

test('native first-attempt audits share the dispatch guard while retries get a fresh guard', async () => {
  const options = { demo: false, authorizer: boundAuthorizer };
  const plain = await execute(options);
  const first = await execute({ ...options, transportAttemptAudit: true });
  const retry = await execute({ ...options, transportAttemptAudit: true, transportRetryAudit: true });
  for (const result of [plain, first, retry]) assert.equal(result.finish.status, 'completed', result.finish.error);
  assert.equal(first.activeChecks, plain.activeChecks);
  assert.equal(retry.activeChecks, first.activeChecks + 1);
});

test('a supplied order currency skips the pricing lookup and is used for checkout', async () => {
  const result = await execute({ cdkPaymentCurrency: 'php' });
  assert.equal(result.finish.status, 'completed', result.finish.error);
  assert.ok(!result.requests.some((request) => request.url.includes('/checkout_pricing_config/')));
  const checkout = result.requests.find((request) => new URL(request.url).pathname === '/backend-api/payments/checkout')!;
  assert.equal(JSON.parse(checkout.body!).billing_details.currency, 'PHP');
});

test('custom oaics flow requires Sentinel and forwards both token headers without depending on the homepage', async () => {
  const result = await execute({ cdkPaymentCurrency: '-' });
  assert.equal(result.finish.status, 'completed', result.finish.error);
  const account = result.requests.find((r) => r.url.includes('/accounts/check/'))!;
  const pricing = result.requests.find((r) => r.url.includes('/checkout_pricing_config/'))!;
  // The capture's pre-checkout reads carry the web client's constant markers and
  // no x-openai-target-* pair; those two belong to /api/auth/session only.
  for (const read of [account, pricing]) {
    assert.equal(read.headers?.['x-openai-target-route'], undefined);
    assert.equal(read.headers?.['x-openai-target-path'], undefined);
    assert.equal(read.headers?.['originator'], 'Codex Browser');
    assert.equal(read.headers?.['x-openai-web-frontend'], 'codex_webview');
    assert.equal(read.headers?.['oai-did'], result.assignment.context.environment.deviceId);
    assert.equal(read.headers?.['oai-session-id'], undefined);
  }
  assert.equal(pricing.headers?.['sec-fetch-mode'], 'cors');
  assert.equal(pricing.headers?.['openai-sentinel-token'], undefined);
  assert.equal(pricing.headers?.['openai-sentinel-so-token'], undefined);
  const checkout = result.requests.find((r) => r.url.endsWith('/payments/checkout'))!;
  // The web-client checkout contract from
  // docs/captures/chatgpt-20261204-pricing-modal-plus.har (a real 200 create).
  const created = JSON.parse(checkout.body!);
  // The reference create: eight keys, and no mode asked for — the merchant
  // answers with one (docs/captures/create-reference-20261205.json).
  assert.deepEqual(Object.keys(created).sort(), [
    'billing_details', 'cancel_url', 'checkout_appearance', 'checkout_source',
    'entry_point', 'plan_name', 'purchase_attempt_id', 'supports_saved_payment_link',
  ]);
  assert.equal(created.checkout_source, 'chatgpt_web_merged');
  assert.equal(created.entry_point, 'all_plans_pricing_modal');
  assert.equal(created.supports_saved_payment_link, true);
  assert.equal(created.checkout_appearance, 'light');
  assert.match(created.cancel_url, /codex_upgrade_location=sidebar\+profile&promo_campaign=plus-1-month-free#pricing$/);
  assert.match(created.purchase_attempt_id, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  assert.equal(created.checkout_ui_mode, undefined);
  // The reference create carries the Codex web-view identity, both device
  // headers and the account header, and none of the cache headers.
  assert.equal(checkout.headers?.accept, '*/*');
  for (const [name, value] of [
    ['originator', 'Codex Browser'],
    ['x-openai-web-frontend', 'codex_webview'],
    ['x-openai-codex-window-type', 'browser'],
    ['x-openai-rate-limit-join-workspace', '1'],
    ['x-openai-rejoin-pro-cta', '1'],
    ['x-openai-checkout-source', 'chatgpt_web_merged'],
    ['oai-telemetry', '[1,null]'],
  ] as const)
    assert.equal(checkout.headers?.[name], value, name);
  for (const name of ['cache-control', 'pragma', 'dnt', 'x-openai-codex-checkout-view'] as const)
    assert.equal(checkout.headers?.[name], undefined, name);
  // The device headers ride the create too; the reads repeat them.
  assert.equal(checkout.headers?.['oai-did'], result.assignment.context.environment.deviceId);
  // The reference create's referer is the pricing CTA it came from.
  assert.match(checkout.headers?.referer!, /^https:\/\/chatgpt\.com\/\?cta_tab=personal&highlight_plan=plus&promo_campaign=plus-1-month-free$/);
  assert.equal(checkout.headers?.['oai-session-id'], undefined);
  assert.equal(checkout.headers?.['x-openai-target-path'], undefined);
  assert.ok(!checkout.headers?.['oai-web-deployment-attestation']);
  const main = JSON.parse(checkout.headers!['openai-sentinel-token']);
  assert.equal(main.flow, 'chatgpt_checkout');
  assert.equal(main.id, result.assignment.context.environment.deviceId);
  // The capture's create call carries the main proof only.
  assert.equal(checkout.headers?.['openai-sentinel-so-token'], undefined);
  const confirm = result.requests.find((r) => r.url.endsWith('/payments/checkout/confirm'))!;
  assert.equal(JSON.parse(confirm.headers!['openai-sentinel-token']).flow, 'checkout_session_approval');
  assert.equal(JSON.parse(confirm.headers!['openai-sentinel-so-token']).flow, 'chatgpt_checkout');
  // The token mints the card with allow_redisplay 'limited', and the merchant
  // rejects a confirm that asks to keep such a token:
  // 400 "Card save choice does not match confirmation token".
  assert.equal('save_payment_method_for_reuse' in JSON.parse(confirm.body!), false);
  assert.equal(confirm.headers?.['x-oaics-server-confirm-card'], 'true');
  assert.equal(confirm.headers?.['x-openai-codex-checkout-view'], '1');
  const authIndex = result.requests.findIndex((r) => r.url.includes('/sentinel/req'));
  assert.ok(authIndex >= 0 && authIndex < result.requests.indexOf(checkout));
  assert.ok(result.requests.indexOf(pricing) < authIndex);
  assert.equal(
    result.commands.filter((c) => c.action === 'authorize' && c.body.action === 'merchant_confirm').length,
    1,
  );
});

test('the checkout write and the checkout read are two different contracts', async () => {
  const plain = await execute({ cdkPaymentCurrency: '-' });
  assert.equal(plain.finish.status, 'completed', plain.finish.error);
  const write = plain.requests.find((r) => r.url.endsWith('/payments/checkout'))!;
  // The create carries the web-view identity and the telemetry stub, and no
  // cache headers; the account header rides it too.
  assert.equal(write.headers?.accept, '*/*');
  assert.equal(write.headers?.['originator'], 'Codex Browser');
  assert.equal(write.headers?.['oai-device-id'], plain.assignment.context.environment.deviceId);
  assert.equal(write.headers?.['chatgpt-account-id'], 'demo-account');
  assert.equal(write.headers?.['oai-telemetry'], '[1,null]');
  for (const name of ['cache-control', 'pragma', 'dnt'] as const)
    assert.equal(write.headers?.[name], undefined, name);
  // The create names no processor: the response owns it from then on.
  assert.equal(JSON.parse(write.body!).processor_entity, undefined);

  const client = await execute({
    cdkPaymentCurrency: '-',
    clientMetadata: { build: '20260810913b', attestation: 'attestation-fixture' },
  });
  assert.equal(client.finish.status, 'completed', client.finish.error);
  const withClient = client.requests.find((r) => r.url.endsWith('/payments/checkout'))!;
  // A real Codex client identity is additive: it does not change the write shape.
  assert.equal(withClient.headers?.['oai-client-build-number'], '20260810913b');
  assert.equal(withClient.headers?.['oai-web-deployment-attestation'], 'attestation-fixture');
  assert.equal(withClient.headers?.['originator'], 'Codex Browser');

  // The reads around the same run are "view" calls: markers on, cache headers off.
  const read = plain.requests.find((r) => r.url.includes('/backend-api/accounts/check/'))!;
  assert.equal(read.headers?.accept, '*/*');
  assert.equal(read.headers?.['originator'], 'Codex Browser');
  assert.equal(read.headers?.['x-openai-web-frontend'], 'codex_webview');
  assert.equal(read.headers?.['oai-did'], plain.assignment.context.environment.deviceId);
  assert.equal(read.headers?.['cache-control'], undefined);
});

test('each Sentinel grant is sent only to its matching write and never to reads or Stripe', async () => {
  const result = await execute({
    beforeCommand(action, body, context) {
      if (action === 'checkpoint' && body.stage === 'subscription_ready') {
        context.sentinel = 'stale-checkpoint-main';
        context.sentinelSo = 'stale-checkpoint-observer';
      }
    },
  });
  assert.equal(result.finish.status, 'completed', result.finish.error);
  const protectedWrites = result.requests.filter((r) => r.headers?.['openai-sentinel-token']);
  assert.deepEqual(protectedWrites.map((r) => [r.method, new URL(r.url).pathname]), [
    ['POST', '/backend-api/payments/checkout'],
    ['POST', '/backend-api/payments/checkout/taxes'],
    ['POST', '/backend-api/payments/checkout/confirm'],
  ]);
  const steps = result.commands.filter((c) => c.action === 'step' && c.body.step.status === 'succeeded').map((c) => c.body.step);
  const grants = steps.filter((s) => s.name === '取得本单 Sentinel 授权').map((s) => s.response.grantId);
  const writes = steps.filter((s) => s.request?.grantId).map((s) => s.request.grantId);
  assert.equal(new Set(grants).size, 3);
  assert.deepEqual(writes, grants);
  assert.ok(!JSON.stringify(result.requests).includes('stale-checkpoint'));
});

test('an environment change during the checkout audit round trip blocks the actual POST', async () => {
  const result = await execute({
    beforeCommand(action, body, context) {
      if (action === 'step' && body.step.name === '创建支付链接' && body.step.status === 'running')
        context.environment.proxyUrl = 'http://other.invalid:8080';
    },
  });
  assert.equal(result.finish.status, 'failed');
  assert.match(result.finish.error, /签发后本单凭证或环境发生变化/);
  assert.ok(!result.requests.some((r) => r.url.endsWith('/payments/checkout')));
  assert.ok(!result.commands.some((c) => ['card', 'authorize'].includes(c.action)));
});

test('an expired checkout grant stops before the POST without acquiring cards or replaying it', async (t) => {
  const afterExpiry = Date.now() + 120000;
  const result = await execute({
    beforeCommand(action, body) {
      if (action === 'step' && body.step.name === '创建支付链接' && body.step.status === 'running')
        t.mock.method(Date, 'now', () => afterExpiry);
    },
  });
  assert.equal(result.finish.status, 'failed');
  assert.match(result.finish.error, /本地新鲜度期限/);
  assert.ok(!result.requests.some((r) => r.url.endsWith('/payments/checkout')));
  assert.ok(!result.commands.some((c) => ['card', 'authorize'].includes(c.action)));
});

test('an environment change inside the native attempt audit blocks the wire request', async () => {
  const result = await execute({
    transportAttemptAudit: true,
    beforeCommand(action, body, context) {
      if (action === 'step' && body.step.name === '原生 HTTP 传输尝试' && body.step.status === 'running')
        context.environment.deviceId = 'other-device';
    },
  });
  assert.equal(result.finish.status, 'failed');
  assert.match(result.finish.error, /签发后本单凭证或环境发生变化/);
  assert.ok(!result.requests.some((r) => r.url.endsWith('/payments/checkout')));
  assert.ok(!result.commands.some((c) => ['card', 'authorize'].includes(c.action)));
});

test('an unusual-activity checkout refusal retains the upstream diagnostic without replay or card access', async () => {
  const detail = 'Our systems have detected unusual activity. Please try again later.';
  const result = await execute({
    demo: false,
    authorizer: boundAuthorizer,
    hasLoginSession: true,
    refreshResponse: { status: 200, data: refreshedLoginSession },
    checkoutResponse: { status: 400, headers: {}, body: JSON.stringify({ detail }), data: { detail } },
  });
  assert.equal(result.finish.status, 'failed');
  assert.equal(result.finish.error, 'HTTP 400：' + detail);
  assert.equal(result.requests.filter((r) => r.url.endsWith('/payments/checkout')).length, 1);
  assert.equal(result.requests.filter((r) => new URL(r.url).pathname === '/api/auth/session').length, 2);
  assert.ok(!result.commands.some((c) => ['card', 'authorize'].includes(c.action)));
  assert.ok(!result.requests.some((r) => new URL(r.url).hostname === 'api.stripe.com'));
});

test('Sentinel and merchant audits identify the same frozen proxy without exposing its credentials', async () => {
  const result = await execute({
    demo: false,
    authorizer: boundAuthorizer,
    proxyUrl: 'http://private-proxy-user:private-proxy-password@proxy.invalid:8080/',
  });
  assert.equal(result.finish.status, 'completed', result.finish.error);
  const logs = result.commands.filter((c) => c.action === 'step').map((c) => c.body.step);
  const merchant = logs.find((entry) => entry.name === '商户付款确认');
  const sentinel = logs.filter((entry) => entry.name === '取得本单 Sentinel 授权');
  assert.ok(sentinel.length >= 2);
  for (const entry of sentinel) {
    assert.equal(entry.request.environmentId, merchant.request.environmentId);
    assert.equal(entry.request.profile, merchant.request.profile);
    assert.equal(entry.request.proxyUrl, merchant.request.proxyUrl);
    assert.equal(entry.request.networkMode, 'proxy');
    assert.equal(entry.request.observerFlow, 'chatgpt_checkout');
    assert.equal(entry.request.deviceId, result.assignment.context.environment.deviceId);
    assert.equal(entry.request.accountId, result.assignment.context.accountId);
    assert.match(entry.request.stage, /sentinel_authorization$/);
  }
  assert.equal(merchant.request.stage, 'merchant_confirm');
  assert.equal(JSON.stringify(logs).includes('private-proxy-user'), false);
  assert.equal(JSON.stringify(logs).includes('private-proxy-password'), false);
});

test('the current Stripe session_id response and original customer session are forwarded to card attribution', async () => {
  const result = await execute({
    elementsShape: 'current',
    customerSession: 'cuss_original_fixture',
  });
  assert.equal(result.finish.status, 'completed', result.finish.error);
  const initialized = new URL(result.requests.find((r) => r.url.includes('/elements/sessions'))!.url);
  assert.equal(initialized.searchParams.get('customer_session_client_secret'), 'cuss_original_fixture');
  const token = result.requests.find((r) => r.url.endsWith('/confirmation_tokens'))!;
  const fields = new URLSearchParams(token.body);
  assert.equal(
    fields.get('client_attribution_metadata[elements_session_id]'),
    result.assignment.context.elements.session_id,
  );
});

test('conflicting Elements identifiers stop before card access or payment dispatch', async () => {
  const result = await execute({ elementsShape: 'conflicting' });
  assert.match(result.finish.error, /冲突的会话标识/);
  assert.ok(!result.commands.some((c) => ['card', 'authorize'].includes(c.action)));
});

for (const apiStatus of [401, 403, 429]) {
  test(`authenticated account HTTP ${apiStatus} stops before checkout or card requests`, async () => {
    const result = await execute({ apiStatus });
    assert.equal(result.finish.status, 'failed');
    assert.match(result.finish.error, new RegExp(`HTTP ${apiStatus}`));
    assert.ok(!result.requests.some((r) => r.url.includes('/payments/checkout')));
    assert.ok(!result.commands.some((c) => ['card', 'authorize'].includes(c.action)));
  });
}

test('resuming a free-account checkpoint still obtains a fresh Sentinel authorization', async () => {
  const result = await execute({ resumed: true });
  assert.equal(result.finish.status, 'completed', result.finish.error);
  assert.ok(!result.requests.some((r) => r.url.includes('/accounts/check/')));
  assert.ok(result.requests.some((r) => r.url.includes('/sentinel/req')));
});

for (const resumed of [false, true]) {
  test(`active subscription blocks a new payment on ${resumed ? 'resumed' : 'fresh'} execution`, async () => {
    const result = await execute({ active: true, resumed });
    assert.match(result.finish.error, /已有有效订阅/);
    assert.ok(!result.commands.some((c) => ['card', 'authorize'].includes(c.action)));
    assert.ok(!result.requests.some((r) => r.url.includes('/payments/checkout')));
    assert.ok(!result.requests.some((r) => r.url.includes('/subscriptions')));
  });
}

const subscriptionPath = '/backend-api/subscriptions';
const cancelSubscriptionPath = subscriptionPath + '/cancel';
const createCheckoutPath = '/backend-api/payments/checkout';

for (const willRenew of [true, false]) {
  test(`a delinquent subscription with will_renew=${willRenew} is checked before creating a checkout`, async () => {
    const result = await execute({
      demo: false,
      authorizer: boundAuthorizer,
      hasLoginSession: true,
      credentialUserEmail: 'session@example.invalid',
      refreshResponse: { status: 200, data: refreshedLoginSession },
      delinquentSubscription: { willRenew },
    });
    assert.equal(result.finish.status, 'completed', result.finish.error);
    const paths = result.requests.map((request) => new URL(request.url).pathname);
    assert.deepEqual(paths.filter((path) => [subscriptionPath, cancelSubscriptionPath, createCheckoutPath].includes(path)), [
      subscriptionPath, ...(willRenew ? [cancelSubscriptionPath] : []), subscriptionPath, createCheckoutPath,
    ]);
    const ready = result.commands.find((command) => command.action === 'checkpoint' && command.body.stage === 'subscription_ready');
    assert.equal(ready?.body.context.preCheckoutRenewalCancelled, true);
    assert.equal(ready?.body.context.originalSubscription.has_active_subscription, true);
    assert.equal(result.finish.context.renewalStatus, undefined);
  });
}

for (const [options, count, message] of [
  [{}, 0, /无法确认原订阅的续费状态/],
  [{ willRenew: true, cancellationUnconfirmed: true }, 1, /未取得已关闭续费的确认/],
] as const) {
  test(`delinquent subscription recovery stops before checkout when ${message.source}`, async () => {
    const result = await execute({ delinquentSubscription: options });
    assert.equal(result.finish.status, 'failed');
    assert.equal(result.finish.failureRetryable, false);
    assert.match(result.finish.error, message);
    const paths = result.requests.map((request) => new URL(request.url).pathname);
    assert.equal(paths.filter((path) => path === cancelSubscriptionPath).length, count);
    assert.ok(!paths.includes(createCheckoutPath));
    assert.ok(!result.commands.some((command) => ['card', 'authorize'].includes(command.action)));
  });
}

test('disabled payments do not change an existing delinquent subscription', async () => {
  const result = await execute({
    demo: false,
    paymentEnabled: false,
    delinquentSubscription: { willRenew: true },
  });
  assert.equal(result.finish.status, 'failed');
  assert.ok(!result.requests.some((request) => request.url.includes('/subscriptions')));
});

test('a checkout created after cancellation can resume without changing the old subscription', async () => {
  const first = await execute({ delinquentSubscription: { willRenew: true } });
  const created = first.commands.find((command) => command.action === 'checkpoint' && command.body.stage === 'elements_ready')!;
  const initialContext: RuntimeContext = created.body.context;
  initialContext.checkoutResume = {
    sourceRunId: 'first-run', checkoutId: initialContext.checkout!.id, kind: 'prepayment_retry',
  };
  const second = await execute({
    initialContext,
    checkoutReadResponse: {
      status: 200, headers: {}, body: '', data: { checkout_session: {
        id: initialContext.checkout!.id, account_id: 'demo-account', status: 'open', payment_status: 'unpaid',
      } },
    },
  });
  assert.equal(second.finish.status, 'completed', second.finish.error);
  const paths = second.requests.map((request) => new URL(request.url).pathname);
  assert.ok(!paths.includes(cancelSubscriptionPath));
  assert.ok(!paths.includes(createCheckoutPath));
});

test('production execution without a real Sentinel adapter stops before checkout or card access', async () => {
  const result = await execute({ demo: false });
  assert.equal(result.finish.status, 'failed');
  assert.match(result.finish.error, /缺少本单真实 Sentinel 授权/);
  assert.ok(
    !result.requests.some((r) => r.url.includes('/sentinel/req') || r.url.includes('/payments/checkout')),
  );
  assert.ok(!result.commands.some((c) => ['card', 'authorize'].includes(c.action)));
});

test('an authenticated-runtime adapter supplies fresh bound credentials before the payment stages', async () => {
  let authorizations = 0;
  const authorizer: SentinelAuthorizer = async (request) => {
    authorizations++;
    const common = {
      c: 'test-auth-' + authorizations,
      id: request.deviceId,
      flow: request.flow,
    };
    return {
      ...request,
      token: JSON.stringify({
        p: 'test-proof',
        t: 'test-authentication',
        ...common,
      }),
      soToken: JSON.stringify({
        so: 'test-session-observer',
        ...common,
        flow: request.observerFlow,
      }),
      soRequired: true,
      issuedAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 60000).toISOString(),
    };
  };
  const result = await execute({ demo: false, authorizer });
  assert.equal(result.finish.status, 'completed', result.finish.error);
  assert.equal(authorizations, 3);
  assert.ok(!result.requests.some((r) => r.url.includes('/sentinel/req')));
  assert.equal(result.requests.filter((r) => r.url.endsWith('/confirmation_tokens')).length, 1);
  const checkout = result.requests.find((r) => r.url.endsWith('/payments/checkout'))!;
  const confirm = result.requests.find((r) => r.url.endsWith('/payments/checkout/confirm'))!;
  assert.equal(JSON.parse(checkout.headers!['openai-sentinel-token']).c, 'test-auth-1');
  assert.equal(JSON.parse(confirm.headers!['openai-sentinel-token']).c, 'test-auth-3');
  const stages = result.commands.filter((c) => c.action === 'checkpoint').map((c) => c.body.stage);
  assert.ok(!stages.some((stage) => /sentinel_(authorization|ready)$/.test(stage)));
  const authorizationStages = result.commands.filter((c) => c.action === 'step'
    && c.body.step.name === '取得本单 Sentinel 授权').map((c) => c.body.step.request.stage);
  assert.ok(authorizationStages.includes('checkout_sentinel_authorization'));
  assert.ok(authorizationStages.includes('payment_sentinel_authorization'));
  assert.ok(stages.indexOf('confirmation_token_ready') < stages.indexOf('intent_ready'));
  const logs = JSON.stringify(result.commands.filter((c) => c.action === 'step'));
  assert.ok(!logs.includes('test-authentication') && !logs.includes('test-session-observer'));
});

test('production without a Stripe provider creates one API token before the authorized merchant and Intent confirms', async () => {
  const result = await execute({
    demo: false,
    checkoutCustomer: 'cus_originalfixture',
    credentialUserEmail: 'session@example.invalid',
    authorizer: async (request) => ({
      ...request,
      token: 'opaque-from-official-sdk',
      issuedAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 60000).toISOString(),
    }),
  });
  assert.equal(result.finish.status, 'completed', result.finish.error);
  assert.equal(result.sdkRequest, undefined);
  const tokens = result.requests.filter((r) => r.url.endsWith('/confirmation_tokens'));
  assert.equal(tokens.length, 1);
  assert.equal(tokens[0].method, 'POST');
  assert.equal(tokens[0].headers!['content-type'], 'application/x-www-form-urlencoded');
  assert.equal(tokens[0].headers!.origin, 'https://js.stripe.com');
  assert.equal(tokens[0].headers!.referer, 'https://js.stripe.com/');
  const stripeHeaders = {
    'sec-fetch-site': 'same-site',
    'sec-fetch-mode': 'cors',
    'sec-fetch-dest': 'empty',
    'cache-control': 'no-cache',
    pragma: 'no-cache',
    dnt: '1',
  };
  const elementsRequest = result.requests.find((request) => request.url.includes('/elements/sessions'))!;
  assert.equal(elementsRequest.method, 'GET');
  assert.equal(elementsRequest.headers!['content-type'], undefined);
  for (const [name, value] of Object.entries(stripeHeaders)) {
    assert.equal(tokens[0].headers![name], value);
    assert.equal(elementsRequest.headers![name], value);
  }
  const checkoutRequest = result.requests.find((request) => request.url.endsWith('/payments/checkout'))!;
  assert.equal(checkoutRequest.method, 'POST');
  assert.equal(checkoutRequest.headers!['content-type'], 'application/json');
  assert.equal(checkoutRequest.headers!.origin, 'https://chatgpt.com');
  assert.equal(checkoutRequest.headers!['sec-fetch-site'], 'same-origin');
  // The create carries the web-view markers and no cache headers.
  assert.equal(checkoutRequest.headers!['cache-control'], undefined);
  assert.equal(checkoutRequest.headers!.pragma, undefined);
  assert.equal(checkoutRequest.headers!.dnt, undefined);
  assert.equal(checkoutRequest.headers!.originator, 'Codex Browser');
  const fields = new URLSearchParams(tokens[0].body);
  assert.equal(fields.get('payment_method_data[card][number]'), '4242424242424242');
  assert.equal(fields.get('payment_method_data[card][cvc]'), '123');
  assert.equal(fields.get('payment_method_data[card][exp_month]'), '12');
  assert.equal(fields.get('payment_method_data[card][exp_year]'), '2030');
  assert.equal(fields.get('client_context[currency]'), 'php');
  assert.equal(fields.get('client_context[mode]'), 'subscription');
  assert.equal(fields.get('client_context[customer]'), 'cus_originalfixture');
  assert.equal(fields.get('client_context[payment_method_types][0]'), 'card');
  assert.equal(fields.get('client_context[payment_method_types][1]'), null);
  assert.equal(fields.get('payment_method_data[billing_details][phone]'), null);
  assert.match(
    fields.get('payment_method_data[payment_user_agent]')!,
    /^stripe\.js\/a085eabb77; stripe-js-v3\/a085eabb77; payment-element; deferred-intent$/,
  );
  // The token endpoint validates parameter names literally: Stripe answered
  // parameter_unknown for a top-level payment_user_agent on 2026-12-03. Every
  // top-level key below is either in Stripe.js's own request or proven by a
  // production capture; adding one is a deliberate, tested decision.
  assert.deepEqual(
    [...fields.keys()]
      .filter(
        (key) =>
          !key.startsWith('payment_method_data[') &&
          !key.startsWith('client_attribution_metadata[') &&
          !key.startsWith('client_context['),
      )
      .sort(),
    ['_stripe_version', 'key', 'set_as_default_payment_method', 'setup_future_usage'].sort(),
  );
  assert.equal(
    fields.get('_stripe_version'),
    '2025-03-31.basil; checkout_server_update_beta=v1; checkout_manual_approval_preview=v1',
  );
  assert.equal(fields.get('payment_method_data[referrer]'), 'https://chatgpt.com');
  const timeOnPage = Number(fields.get('payment_method_data[time_on_page]'));
  assert.ok(Number.isInteger(timeOnPage) && timeOnPage >= 8000 && timeOnPage <= 30000);
  assert.equal(fields.get('payment_method_data[pasted_fields]'), 'number');
  const merchant = result.requests.filter((r) => r.url.endsWith('/checkout/confirm'));
  const intent = result.requests.filter((r) => /\/payment_intents\/[^/]+\/confirm$/.test(r.url));
  assert.equal(merchant.length, 1);
  assert.equal(intent.length, 1);
  assert.ok(result.requests.indexOf(tokens[0]) < result.requests.indexOf(merchant[0]));
  assert.ok(result.requests.indexOf(merchant[0]) < result.requests.indexOf(intent[0]));
  // The charge-creating call may only name parameters the Stripe API accepts.
  // It answers parameter_unknown for anything else (payment_user_agent was
  // rejected on 2026-12-03), and the browser identity already travels in the
  // confirmation token, so this body stays on the proven set.
  const confirmFields = new URLSearchParams(intent[0].body);
  assert.deepEqual(
    [...confirmFields.keys()].sort(),
    [
      '_stripe_version',
      'client_attribution_metadata[client_session_id]',
      'client_attribution_metadata[merchant_integration_source]',
      'client_secret',
      'confirmation_token',
      'key',
      'return_url',
    ].sort(),
  );
  assert.equal(confirmFields.get('confirmation_token'), result.assignment.context.confirmationToken);
  assert.equal(confirmFields.get('client_attribution_metadata[merchant_integration_source]'), 'elements');
  const minted = result.assignment.context.stripeDevice!;
  assert.equal(fields.get('payment_method_data[guid]'), minted.guid);
  assert.equal(fields.get('payment_method_data[muid]'), minted.muid);
  assert.equal(fields.get('payment_method_data[sid]'), minted.sid);
  assert.deepEqual(
    result.commands
      .filter(
        (c) => c.action === 'authorize' && ['merchant_confirm', 'stripe_confirm'].includes(c.body.action),
      )
      .map((c) => c.body.action),
    ['merchant_confirm', 'stripe_confirm'],
  );
  const logs = JSON.stringify(result.commands.filter((c) => c.action === 'step'));
  assert.ok(!logs.includes('4242424242424242'));
  assert.ok(!logs.includes('"payment_method_data[card][cvc]":"123"'));
  assert.ok(!logs.includes(result.assignment.context.confirmationToken));
  assert.ok(!JSON.stringify(result.assignment.context).includes('4242424242424242'));
});

test('direct tokenization forwards only the provided billing phone', async () => {
  const result = await execute({
    demo: false,
    authorizer: boundAuthorizer,
    billingPhone: '  +1 202 555 0148  ',
  });
  assert.equal(result.finish.status, 'completed', result.finish.error);
  const token = result.requests.find((request) => request.url.endsWith('/confirmation_tokens'))!;
  const fields = new URLSearchParams(token.body);
  assert.equal(fields.get('payment_method_data[billing_details][phone]'), '+1 202 555 0148');
});

test('direct tokenization omits a blank billing phone instead of manufacturing one', async () => {
  const result = await execute({
    demo: false,
    authorizer: boundAuthorizer,
    billingPhone: '   ',
  });
  assert.equal(result.finish.status, 'completed', result.finish.error);
  const token = result.requests.find((request) => request.url.endsWith('/confirmation_tokens'))!;
  assert.equal(new URLSearchParams(token.body).has('payment_method_data[billing_details][phone]'), false);
});

for (const methods of [
  {
    name: 'original Elements response enables Link',
    elements: { payment_method_types: ['card', 'link', 'link', 'ideal'] },
    expected: ['card', 'link'],
  },
  {
    name: 'original Elements response omits Link',
    elements: { payment_method_types: ['card', 'ideal'] },
    expected: ['card'],
  },
  {
    name: 'original Elements method list is malformed',
    elements: { payment_method_types: 'link' },
    expected: ['card'],
  },
  {
    name: 'original nested Elements preference enables Link',
    elements: {
      payment_method_preference: {
        ordered_payment_method_types: ['card', 'link', 'ideal'],
      },
    },
    expected: ['card', 'link'],
  },
  {
    name: 'nested Elements preference enables only card and wallets',
    elements: {
      payment_method_preference: {
        ordered_payment_method_types: ['card'],
        ordered_payment_method_types_and_wallets: ['card', 'apple_pay', 'google_pay'],
      },
      payment_method_specs: [{ type: 'card' }],
    },
    expected: ['card'],
  },
  {
    name: 'nested Elements preference takes precedence over a conflicting top-level list',
    elements: {
      payment_method_preference: { ordered_payment_method_types: ['card'] },
      payment_method_types: ['card', 'link'],
    },
    expected: ['card'],
  },
]) {
  test(`direct tokenization advertises only card and enabled Link when ${methods.name}`, async () => {
    const result = await execute({
      demo: false,
      authorizer: boundAuthorizer,
      elements: methods.elements,
    });
    assert.equal(result.finish.status, 'completed', result.finish.error);
    const token = result.requests.find((request) => request.url.endsWith('/confirmation_tokens'))!;
    const fields = new URLSearchParams(token.body);
    const types = [...fields]
      .filter(([key]) => /^client_context\[payment_method_types\]\[\d+\]$/.test(key))
      .map(([, value]) => value);
    assert.deepEqual(types, methods.expected);
  });
}

test('direct tokenization preserves the returned Elements session without inventing a config ID', async () => {
  const result = await execute({
    demo: false,
    authorizer: boundAuthorizer,
    elements: { id: 'elements_session_original', config_id: undefined },
  });
  assert.equal(result.finish.status, 'completed', result.finish.error);
  const token = result.requests.find((request) => request.url.endsWith('/confirmation_tokens'))!;
  const fields = new URLSearchParams(token.body);
  for (const prefix of ['client_attribution_metadata', 'payment_method_data[client_attribution_metadata]']) {
    assert.equal(fields.get(prefix + '[elements_session_id]'), 'elements_session_original');
    assert.equal(fields.has(prefix + '[elements_session_config_id]'), false);
  }
});

test('a missing original Elements session stops before obtaining or sending card data', async () => {
  const result = await execute({
    demo: false,
    authorizer: boundAuthorizer,
    elements: { id: undefined, session_id: undefined },
  });
  assert.equal(result.finish.status, 'failed');
  assert.match(result.finish.error, /缺少会话标识/);
  assert.ok(!result.commands.some((command) => command.action === 'card'));
  assert.ok(!result.requests.some((request) => request.url.endsWith('/confirmation_tokens')));
});

test('the official SDK gets the real checkout quote and accepted email without creating another Elements session', async () => {
  const result = await execute({
    demo: false,
    stripeProvider: true,
    nestedTaxQuote: true,
    credentialUserEmail: 'accepted@example.invalid',
    defaultBillingEmail: 'default@example.invalid',
    authorizer: async (request) => ({
      ...request,
      token: 'opaque-from-official-sdk',
      issuedAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 60000).toISOString(),
    }),
  });
  assert.equal(result.sdkRequest.amountMinor, 32100);
  assert.equal(result.sdkRequest.currency, 'PHP');
  assert.equal(result.finish.status, 'completed', result.finish.error);
  assert.equal(result.sdkRequest.billing.email, 'accepted@example.invalid');
  assert.ok(!result.requests.some((r) => r.url.includes('/elements/sessions')));
  assert.ok(!result.requests.some((r) => r.url.endsWith('/confirmation_tokens')));
});

for (const customerSession of [undefined, 'cuss_context']) {
  test(`Stripe.js receives the original connected account and customer session: ${customerSession || 'snapshot'}`, async () => {
    const result = await execute({
      demo: false,
      stripeProvider: true,
      authorizer: boundAuthorizer,
      customerSession,
      snapshotCustomerSession: 'cuss_snapshot',
      stripeAccount: 'acct_original',
    });
    assert.equal(result.finish.status, 'completed', result.finish.error);
    assert.equal(result.sdkRequest.stripeAccount, 'acct_original');
    assert.equal(result.sdkRequest.customerSessionClientSecret, customerSession || 'cuss_snapshot');
  });
}

test('the live custom snapshot confirm_return_url reaches SDK preparation and the original Intent confirmation', async () => {
  const returnUrl = 'https://chatgpt.com/checkout/verify?stripe_session_id=oaics_original&processor_entity=openai_llc&plan_type=plus';
  for (const stripeProvider of [false, true]) {
    const result = await execute({
      demo: false, authorizer: boundAuthorizer, stripeProvider,
      snapshotConfirmReturnUrl: returnUrl, omitMerchantReturnUrl: true,
    });
    assert.equal(result.finish.status, 'completed', result.finish.error);
    if (stripeProvider) assert.equal(result.sdkRequest.returnUrl, returnUrl);
    const confirm = result.requests.find(request => request.url.includes('/payment_intents/') && request.url.endsWith('/confirm'))!;
    assert.equal(new URLSearchParams(confirm.body).get('return_url'), returnUrl);
  }
});

test('production direct tokenization normalizes the assigned card and validates the matching API preview', async () => {
  const result = await execute({
    demo: false,
    authorizer: boundAuthorizer,
    card: {
      number: '4242 4242 4242 4242',
      expiry: '1 / 2030',
      cvc: '123',
      lastFour: '4242',
    },
    tokenData: {
      id: 'ctoken_originalcard',
      payment_method_preview: { type: 'card', card: { last4: '4242' } },
    },
  });
  assert.equal(result.finish.status, 'completed', result.finish.error);
  const token = result.requests.find((r) => r.url.endsWith('/confirmation_tokens'))!;
  const fields = new URLSearchParams(token.body);
  assert.equal(fields.get('payment_method_data[card][number]'), '4242424242424242');
  assert.equal(fields.get('payment_method_data[card][exp_month]'), '01');
  assert.equal(fields.get('payment_method_data[card][exp_year]'), '2030');
  assert.equal(result.assignment.context.confirmationToken, 'ctoken_originalcard');
});

for (const invalid of [
  { name: 'card number', card: { number: '4242' } },
  { name: 'security code', card: { cvc: 'x23' } },
  { name: 'expiry month', card: { expiry: '13/30' } },
  { name: 'assigned last four', card: { lastFour: '9999' } },
]) {
  test(`production rejects an invalid ${invalid.name} before sending card data to Stripe`, async () => {
    const result = await execute({
      demo: false,
      authorizer: boundAuthorizer,
      card: {
        number: '4242424242424242',
        cvc: '123',
        expiry: '12/30',
        ...invalid.card,
      },
    });
    assert.equal(result.finish.status, 'failed');
    assert.match(result.finish.error, /卡片资料不完整或卡片尾号不匹配/);
    assert.equal(result.assignment.run.paymentSubmitted, false);
    assert.ok(!result.requests.some((r) => r.url.endsWith('/confirmation_tokens')));
    assert.ok(!result.commands.some((c) => c.action === 'authorize'));
    assert.equal(result.card.number, '');
    assert.equal(result.card.cvc, '');
    assert.equal(result.card.expiry, '');
  });
}

for (const failure of [
  {
    name: 'the Stripe SDK requirement',
    status: 400,
    data: {
      error: {
        type: 'invalid_request_error',
        message: 'This publishable key tokenization request is required to use the Stripe SDK.',
      },
    },
    message: /HTTP 400.*官方 Stripe SDK/,
    code: 'STRIPE_SDK_REQUIRED',
  },
  {
    name: 'Stripe authentication failure',
    status: 401,
    data: { error: { type: 'invalid_request_error', message: 'upstream-sensitive-diagnostic' } },
    message: /HTTP 401.*无法认证/,
    code: 'STRIPE_AUTHENTICATION_FAILED',
  },
  {
    name: 'Stripe permission failure',
    status: 403,
    data: { error: { type: 'invalid_request_error', message: 'upstream-sensitive-diagnostic' } },
    message: /HTTP 403.*拒绝.*权限/,
    code: 'STRIPE_PERMISSION_DENIED',
  },
  {
    name: 'an unclassified gateway denial',
    status: 403,
    data: { error: { type: 'invalid_request_error', message: 'gateway refused the request' } },
    message: /HTTP 403.*gateway refused/,
  },
  {
    name: 'an API rejection',
    status: 400,
    data: { error: { message: 'tokenization rejected by upstream' } },
    message: /HTTP 400.*tokenization rejected/,
  },
  {
    name: 'an invalid token ID',
    status: 200,
    data: { id: 'ctoken_invalid!' },
    message: /未取得 confirmation token/,
  },
  {
    name: 'a preview for another card',
    status: 200,
    data: {
      id: 'ctoken_anothercard',
      payment_method_preview: { type: 'card', card: { last4: '9999' } },
    },
    message: /卡片尾号不匹配/,
  },
]) {
  test(`production direct tokenization stops on ${failure.name} before authorizing a payment`, async () => {
    const result = await execute({
      demo: false,
      authorizer: boundAuthorizer,
      tokenResponse: async () => {
        const headers: HttpOutput['headers'] = failure.code
          ? { 'Request-Id': ['req_StripeFailure1'], 'X-Debug': ['upstream-sensitive-diagnostic'] }
          : {};
        return { status: failure.status, headers, data: failure.data, body: JSON.stringify(failure.data) };
      },
    });
    assert.equal(result.finish.status, 'failed');
    assert.match(result.finish.error, failure.message);
    assert.equal(result.finish.failureRetryable, failure.code ? false : undefined);
    if (failure.code) {
      const step = result.commands.find(({ action, body }) =>
        action === 'step' && body.step.name === '创建原卡确认令牌' && body.step.status === 'failed',
      )!.body.step;
      assert.deepEqual(step.response.stripe, {
        code: failure.code,
        type: 'invalid_request_error',
        requestId: 'req_StripeFailure1',
      });
      assert.equal(step.httpStatus, failure.status);
      assert.equal(step.errorDetail.code, failure.code);
      assert.ok(!JSON.stringify(result.commands).includes('upstream-sensitive-diagnostic'));
    }
    assert.equal(result.assignment.run.paymentSubmitted, false);
    assert.equal(result.assignment.context.confirmationToken, undefined);
    assert.equal(result.requests.filter((r) => r.url.endsWith('/confirmation_tokens')).length, 1);
    assert.ok(!result.commands.some((c) => c.action === 'authorize'));
    assert.ok(!result.requests.some((r) => /\/checkout\/confirm$|\/payment_intents\//.test(r.url)));
    assert.deepEqual(result.card, { number: '', cvc: '', expiry: '' });
  });
}

test('Stripe permission failure on confirmation leaves the original payment in read-only reconciliation', async () => {
  const result = await execute({
    demo: false,
    authorizer: boundAuthorizer,
    intentResponse(input) {
      const url = new URL(input.url);
      const data = {
        error: {
          type: 'invalid_request_error',
          message: 'missing permission',
          payment_intent: {
            id: url.pathname.split('/')[3],
            client_secret: new URLSearchParams(input.body ?? url.search).get('client_secret'),
            status: 'requires_payment_method',
            last_payment_error: { type: 'card_error', code: 'card_declined' },
          },
        },
      };
      return { status: 403, headers: { 'request-id': ['req_StripePermission1'] }, data, body: JSON.stringify(data) };
    },
  });
  assert.equal(result.finish.status, 'pending_confirmation');
  assert.equal(result.finish.paymentOutcome, undefined);
  assert.equal(result.finish.failureRetryable, false);
  assert.equal(result.assignment.run.paymentSubmitted, true);
  const intent = result.assignment.context.intent!;
  assert.notEqual(intent.status, 'requires_payment_method');

  const requestCount = result.requests.length;
  const commandCount = result.commands.length;
  await new ProtocolEngine(result.assignment, result.control, result.transport, boundAuthorizer).execute();
  assert.deepEqual(
    result.requests.slice(requestCount).map(({ method, url }) => [method, new URL(url).pathname]),
    [['GET', '/cdn-cgi/trace'], ['GET', '/v1/payment_intents/' + intent.id]],
  );
  assert.ok(!result.commands.slice(commandCount).some((c) => ['card', 'authorize'].includes(c.action)));
  const recovered = result.commands.filter((c) => c.action === 'finish').at(-1)!.body;
  assert.equal(recovered.status, 'pending_confirmation');
  assert.equal(recovered.paymentOutcome, undefined);
});

for (const status of [200, 402]) {
  test(`an insufficient-funds Intent response (${status}) fails and recovery never repeats payment writes`, async () => {
    const result = await execute({
      demo: false,
      authorizer: boundAuthorizer,
      intentResponse(input) {
        const url = new URL(input.url);
        const lastError = {
          type: 'card_error',
          code: 'card_declined',
          decline_code: 'insufficient_funds',
          message: 'Your card has insufficient funds.',
        };
        const intent = {
          id: url.pathname.split('/')[3],
          client_secret: new URLSearchParams(input.body ?? url.search).get('client_secret'),
          status: 'requires_payment_method',
          last_payment_error: lastError,
        };
        const responseStatus = input.method === 'POST' ? status : 200;
        const data = responseStatus === 402 ? { error: { ...lastError, payment_intent: intent } } : intent;
        return {
          status: responseStatus,
          headers: {},
          data,
          body: JSON.stringify(data),
        };
      },
    });
    assert.equal(result.finish.status, 'failed');
    assert.equal(result.finish.paymentOutcome, 'failed');
    assert.match(result.finish.error, /insufficient funds/);
    assert.equal(result.assignment.run.paymentSubmitted, true);
    assert.equal(result.assignment.context.intent?.status, 'requires_payment_method');
    assert.equal(result.assignment.context.intent?.last_payment_error.decline_code, 'insufficient_funds');
    assert.equal(result.requests.filter((r) => r.url.endsWith('/confirmation_tokens')).length, 1);
    assert.equal(result.requests.filter((r) => r.url.endsWith('/checkout/confirm')).length, 1);
    assert.equal(result.requests.filter((r) => /\/payment_intents\/[^/]+\/confirm$/.test(r.url)).length, 1);
    assert.deepEqual(
      result.commands.filter((c) => c.action === 'authorize').map((c) => c.body.action),
      ['merchant_confirm', 'stripe_confirm'],
    );
    assert.ok(!result.commands.some((c) => c.action === 'verification'));
    assert.ok(!result.requests.some((r) => /\/subscriptions\/cancel$|\/invoices$/.test(r.url)));
    assert.deepEqual(result.card, { number: '', cvc: '', expiry: '' });

    const requestCount = result.requests.length;
    const commandCount = result.commands.length;
    const originalIntentId = result.assignment.context.intent!.id;
    await new ProtocolEngine(result.assignment, result.control, result.transport, boundAuthorizer).execute();
    const recoveryRequests = result.requests.slice(requestCount);
    assert.deepEqual(
      recoveryRequests.map(({ method, url }) => [method, new URL(url).pathname]),
      [['GET', '/cdn-cgi/trace'], ['GET', '/v1/payment_intents/' + originalIntentId]],
    );
    assert.ok(!result.commands.slice(commandCount).some((c) => ['card', 'authorize'].includes(c.action)));
    const recovered = result.commands.filter((c) => c.action === 'finish').at(-1)!.body;
    assert.equal(recovered.status, 'failed');
    assert.equal(recovered.paymentOutcome, 'failed');
    assert.match(recovered.error, /insufficient funds/);
  });
}

test('Stripe-Should-Retry decides whether the console may retry the order', async () => {
  const decline = (replay: string) => async (input: HttpInput): Promise<HttpOutput> => {
    const url = new URL(input.url);
    const lastError = { type: 'card_error', code: 'card_declined', decline_code: 'do_not_honor' };
    const intent = {
      id: url.pathname.split('/')[3],
      client_secret: new URLSearchParams(input.body ?? url.search).get('client_secret'),
      status: 'requires_payment_method',
      last_payment_error: lastError,
    };
    const data = { error: { ...lastError, message: 'Your card was declined.', payment_intent: intent } };
    return {
      status: 402,
      headers: { 'request-id': ['req_ShouldRetry1'], 'stripe-should-retry': [replay] },
      data,
      body: JSON.stringify(data),
    };
  };
  const forbidden = await execute({ demo: false, authorizer: boundAuthorizer, intentResponse: decline('false') });
  assert.equal(forbidden.finish.status, 'failed');
  assert.equal(forbidden.finish.failureRetryable, false);

  const permitted = await execute({ demo: false, authorizer: boundAuthorizer, intentResponse: decline('true') });
  assert.equal(permitted.finish.failureRetryable, true);
});

test('Stripe writes carry deterministic idempotency keys that follow the card and the token', async () => {
  const first = await execute({ demo: false, authorizer: boundAuthorizer });
  assert.equal(first.finish.status, 'completed', first.finish.error);
  const tokenRequest = first.requests.find((request) => request.url.endsWith('/confirmation_tokens'))!;
  const confirmRequest = first.requests.find((request) => /\/payment_intents\/[^/]+\/confirm$/.test(request.url))!;
  const tokenKey = tokenRequest.headers!['Idempotency-Key'];
  const confirmKey = confirmRequest.headers!['Idempotency-Key'];
  assert.match(tokenKey || '', /^relay-[a-f0-9]{32}$/);
  assert.match(confirmKey || '', /^relay-[a-f0-9]{32}$/);
  assert.notEqual(tokenKey, confirmKey);

  // Same execution, same card, same intent ⇒ the same key, so a replay after a
  // node restart returns Stripe's first result instead of charging again.
  assert.equal(
    idempotencyKey('run-1', 'oaics_1', '4444', '12/2030'),
    idempotencyKey('run-1', 'oaics_1', '4444', '12/2030'),
  );
  assert.notEqual(
    idempotencyKey('run-1', 'oaics_1', '4444', '12/2030'),
    idempotencyKey('run-2', 'oaics_1', '4444', '12/2030'),
  );

  // A different card is a different charge attempt, so its key must differ.
  const otherCard = await execute({
    demo: false,
    authorizer: boundAuthorizer,
    card: { number: '5555555555554444', expiry: '11/29', cvc: '321', lastFour: '4444' },
  });
  const otherToken = otherCard.requests.find((request) => request.url.endsWith('/confirmation_tokens'))!;
  assert.notEqual(otherToken.headers!['Idempotency-Key'], tokenKey);
});

test('cancelling a production token API request discards its late result and never authorizes payment', async () => {
  let complete!: (value: HttpOutput) => void;
  const result = await execute({
    demo: false,
    authorizer: boundAuthorizer,
    tokenResponse: async (_input, cancellation) => {
      const pending = new Promise<HttpOutput>((resolve) => {
        complete = resolve;
      });
      cancellation.abort();
      return pending;
    },
  });
  complete({
    status: 200,
    headers: {},
    body: '{}',
    data: { id: 'ctoken_late' },
  });
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(result.finish, undefined);
  assert.equal(result.assignment.run.paymentSubmitted, false);
  assert.equal(result.assignment.context.confirmationToken, undefined);
  assert.equal(result.requests.filter((r) => r.url.endsWith('/confirmation_tokens')).length, 1);
  assert.ok(!result.commands.some((c) => c.action === 'authorize'));
  assert.ok(!result.requests.some((r) => /\/checkout\/confirm$|\/payment_intents\//.test(r.url)));
  assert.deepEqual(result.card, { number: '', cvc: '', expiry: '' });
});

test('a lost merchant response preserves the submitted boundary and resuming does not tokenize or confirm again', async () => {
  const result = await execute({
    demo: false,
    authorizer: boundAuthorizer,
    merchantDisconnect: true,
  });
  assert.equal(result.finish.status, 'pending_confirmation');
  assert.equal(result.assignment.run.paymentSubmitted, true);
  assert.equal(result.requests.filter((r) => r.url.endsWith('/checkout/confirm')).length, 1);
  assert.ok(!result.requests.some((r) => /\/payment_intents\/[^/]+\/confirm$/.test(r.url)));
  await new ProtocolEngine(result.assignment, result.control, result.transport, boundAuthorizer).execute();
  assert.equal(result.requests.filter((r) => r.url.endsWith('/confirmation_tokens')).length, 1);
  assert.equal(result.requests.filter((r) => r.url.endsWith('/checkout/confirm')).length, 1);
  assert.ok(!result.requests.some((r) => /\/payment_intents\/[^/]+\/confirm$/.test(r.url)));
});

test('an SDK token for another card cannot be used for merchant confirmation', async () => {
  const result = await execute({
    demo: false,
    stripeProvider: true,
    sdkWrongCard: true,
    authorizer: async (request) => ({
      ...request,
      token: 'opaque-from-official-sdk',
      issuedAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 60000).toISOString(),
    }),
  });
  assert.match(result.finish.error, /卡片尾号不匹配/);
  assert.ok(!result.commands.some((c) => c.action === 'authorize'));
  assert.ok(!result.requests.some((r) => r.url.endsWith('/payments/checkout/confirm')));
});

test('Sentinel adapter rejection stops before checkout and does not continue with cached credentials', async () => {
  const result = await execute({
    demo: false,
    resumed: true,
    authorizer: async () => {
      throw new Error('Sentinel requires verification in the authenticated session');
    },
  });
  assert.equal(result.finish.status, 'failed');
  assert.match(result.finish.error, /requires verification/);
  assert.ok(!result.requests.some((r) => r.url.includes('/payments/checkout')));
  assert.ok(!result.commands.some((c) => ['card', 'authorize'].includes(c.action)));
});

test('an official SDK login rejection pauses an unsubmitted order before checkout or card access', async () => {
  const result = await execute({
    demo: false,
    authorizer: async () => {
      throw Object.assign(new Error('official account authorization required'), {
        code: 'OFFICIAL_SDK_AUTH_REQUIRED',
      });
    },
  });
  assert.equal(result.finish.status, 'paused');
  assert.equal(result.assignment.context.officialAuthorizationRequired, true);
  assert.ok(!result.commands.some((c) => ['card', 'authorize'].includes(c.action)));
  assert.ok(!result.requests.some((r) => r.url.includes('/payments/checkout')));
});

test('an explicit subscription limit checks the original unpaid checkout and free account without another payment', async () => {
  const result = await execute({
    demo: false,
    authorizer: boundAuthorizer,
    merchantData: { status: 'subscription_limit' },
  });
  assert.equal(result.finish.status, 'failed');
  assert.equal(result.finish.paymentOutcome, 'failed');
  assert.match(result.finish.error, /subscription_limit；原结账未付款，原账号无有效订阅/);
  assert.equal(result.requests.filter((r) => r.url.endsWith('/checkout/confirm')).length, 1);
  assert.ok(!result.requests.some((r) => /\/v1\/payment_intents\//.test(r.url)));
  assert.equal(result.assignment.run.paymentSubmitted, true);
  const merchantIndex = result.requests.findIndex(request => request.url.endsWith('/checkout/confirm'));
  assert.ok(result.requests.slice(merchantIndex + 1).some(request => request.url.includes('/checkout/openai_llc/')));
  assert.ok(result.requests.slice(merchantIndex + 1).every(request => request.method === 'GET'));
});

test('initial checkout configuration remains available when a tax snapshot omits it', async () => {
  for (const stripeProvider of [false, true]) {
    const result = await execute({ demo: false, authorizer: boundAuthorizer, stripeProvider, checkoutConfigurationOnly: true });
    assert.equal(result.finish.status, 'completed', result.finish.error);
    assert.ok(!result.requests.some(request => request.url.endsWith('/stripe_client_bootstrap')));
    if (stripeProvider) {
      assert.equal(result.sdkRequest.publishableKey, 'pk_test_original');
      assert.equal(result.sdkRequest.customerSessionClientSecret, 'cuss_original');
      assert.match(result.sdkRequest.returnUrl, /checkout\/verify/);
    } else assert.equal(new URL(result.requests.find(request => request.url.includes('/elements/sessions'))!.url).searchParams.get('customer_session_client_secret'), 'cuss_original');
  }
});

test('browser cleanup audit retains actual headers, status and a non-JSON failure response', async () => {
  const result = await execute({ hasLoginSession: true, cleanupChat: async (_name, path, body, _headers, observe) => {
    if (path.startsWith('/api/auth/session'))
      return { accessToken: 'fixture-fresh', account: { id: 'demo-account' } };
    if (path.startsWith('/backend-api/accounts/check/'))
      return { accounts: { default: { account: { account_id: 'demo-account' } } } };
    assert.equal(path, '/backend-api/payments/checkout_session');
    observe?.({ request: { method: 'POST', url: 'https://chatgpt.com' + path, headers: { authorization: 'Bearer browser-private', 'content-type': 'application/json' }, body: JSON.stringify(body) }, status: 503, headers: { 'x-request-id': ['browser-response-fixture'] }, body: '<html>upstream unavailable</html>' });
    throw new Error('browser cleanup failed');
  } });
  const step = result.commands.filter(command => command.action === 'step').map(command => command.body.step).find(step => step.name === '原订阅完成登记' && step.status === 'failed');
  assert.equal(step.httpStatus, 503);
  assert.equal(step.request.stage, 'cleanup_registration');
  assert.equal(step.request.headers.authorization, '[REDACTED]');
  assert.equal(step.response.headers['x-request-id'][0], 'browser-response-fixture');
  assert.equal(step.response.body, '<html>upstream unavailable</html>');
  assert.ok(!JSON.stringify(step).includes('browser-private'));
});

for (const status of [200, 402]) {
  test(`Stripe confirmation HTTP ${status} publishes its original action for the customer`, async () => {
    const result = await execute({
      stripeAccount: 'acct_original',
      intentResponse(input) {
        const url = new URL(input.url);
        const intent = { id: url.pathname.split('/')[3],
          client_secret: new URLSearchParams(input.body ?? url.search).get('client_secret'),
          status: 'requires_action', next_action: { type: 'use_stripe_sdk' } };
        const responseStatus = input.method === 'POST' ? status : 200;
        const data = responseStatus === 402 ? { error: { payment_intent: intent } } : intent;
        return { status: responseStatus, headers: {}, data, body: JSON.stringify(data) };
      },
    });
    assert.equal(result.finish.status, 'awaiting_captcha', result.finish.error);
    const start = result.commands.find((c) => c.action === 'verification' && c.body.action === 'start')!.body.body;
    assert.equal(start.params.paymentIntentId, result.assignment.context.intent!.id);
    assert.equal(start.params.stripeAccount, 'acct_original');
    assert.ok(result.requests.filter((r) => new URL(r.url).hostname === 'api.stripe.com')
      .every((r) => r.headers?.['Stripe-Account'] === 'acct_original'));
    assert.equal(result.requests.filter((r) => /\/payment_intents\/[^/]+\/confirm$/.test(r.url)).length, 1);
    assert.ok(!result.requests.some((r) => /verify_challenge|createTask/.test(r.url)));
  });
}

for (const shape of ['nested', 'checkout_session', 'error']) {
  test(`merchant ${shape} action is read back and handed to CDK without another confirmation`, async () => {
    const intent = { id: 'pi_original', client_secret: 'pi_original_secret_original',
      status: 'requires_action', next_action: { type: 'use_stripe_sdk' } };
    const result = await execute({
      merchantStatus: shape === 'error' ? 402 : 200,
      merchantData: shape === 'checkout_session' ? { status: 'success', checkout_session: { payment_intent: intent } }
        : shape === 'error' ? { error: { payment_intent: intent } }
        : { status: 'success', payment_intent: intent },
      intentResponse(input) {
        assert.equal(input.method, 'GET');
        return { status: 200, headers: {}, data: intent, body: JSON.stringify(intent) };
      },
    });
    assert.equal(result.finish.status, 'awaiting_captcha', result.finish.error);
    assert.equal(result.assignment.context.challenge!.id, 'customer-challenge');
    assert.equal(result.requests.filter((r) => /\/checkout\/confirm$/.test(r.url)).length, 1);
    assert.ok(!result.commands.some((c) => c.action === 'authorize' && c.body.action === 'stripe_confirm'));
    assert.ok(!result.requests.some((r) => /\/payment_intents\/[^/]+\/confirm$/.test(r.url)));
  });
}

test('an error response carrying a foreign Intent cannot replace the original or publish its challenge', async () => {
  const result = await execute({
    intentResponse() {
      const data = { error: { payment_intent: { id: 'pi_foreign', client_secret: 'pi_foreign_secret_foreign',
        status: 'requires_action' } } };
      return { status: 402, headers: {}, data, body: JSON.stringify(data) };
    },
  });
  assert.equal(result.finish.status, 'pending_confirmation');
  assert.notEqual(result.assignment.context.intent!.id, 'pi_foreign');
  assert.ok(!result.commands.some((c) => c.action === 'verification'));
});

test('a subscription limit carrying an Intent remains pending for original-payment reconciliation', async () => {
  for (const data of [
    {
      status: 'subscription_limit',
      client_secret: 'pi_original_secret_fixture',
    },
    { status: 'subscription_limit', payment_intent: { id: 'pi_original' } },
  ]) {
    const result = await execute({
      demo: false,
      authorizer: boundAuthorizer,
      merchantData: data,
    });
    assert.equal(result.finish.status, 'pending_confirmation');
    assert.notEqual(result.finish.paymentOutcome, 'failed');
  }
});

test('an explicit region refusal finishes failed after one merchant confirmation without another payment', async () => {
  const result = await execute({
    demo: false,
    authorizer: boundAuthorizer,
    merchantStatus: 403,
    merchantData: { detail: 'Checkout is not available in your region.' },
  });
  assert.equal(result.finish.status, 'failed');
  assert.equal(result.finish.paymentOutcome, 'failed');
  assert.equal(result.finish.error, 'HTTP 403：Checkout is not available in your region.');
  assert.equal(result.finish.context.merchantConfirmation.status, 'checkout_region_unavailable');
  assert.equal(result.assignment.run.paymentSubmitted, true);
  assert.equal(result.requests.filter((r) => r.url.endsWith('/checkout/confirm')).length, 1);
  assert.ok(!result.requests.some((r) => /\/v1\/payment_intents\//.test(r.url)));
});

test('other HTTP refusals and region responses carrying an Intent preserve the submitted boundary', async () => {
  for (const [status, data] of [
    [403, { detail: 'Forbidden' }],
    [500, { detail: 'Checkout is not available in your region.' }],
    [
      403,
      {
        detail: 'Checkout is not available in your region.',
        payment_intent: { id: 'pi_original' },
      },
    ],
    [
      403,
      {
        detail: 'Checkout is not available in your region.',
        client_secret: 'pi_original_secret_fixture',
      },
    ],
    [
      403,
      {
        detail: 'Checkout is not available in your region.',
        error: { payment_intent: { id: 'pi_original' } },
      },
    ],
  ] as const) {
    const result = await execute({
      demo: false,
      authorizer: boundAuthorizer,
      merchantStatus: status,
      merchantData: data,
    });
    assert.equal(result.finish.status, 'pending_confirmation', JSON.stringify({ status, data }));
    assert.notEqual(result.finish.paymentOutcome, 'failed');
    assert.equal(result.requests.filter((r) => r.url.endsWith('/checkout/confirm')).length, 1);
  }
});

function assertHostedCreate(checkout: HttpInput) {
  // docs/captures/chatgpt-20261204-hosted-vs-custom.har and chatgpt-20261205-web-create-hosted.har
  assert.equal(checkout.method, 'POST');
  assert.deepEqual(JSON.parse(checkout.body!), {
    cancel_url: 'https://chatgpt.com/#pricing',
    plan_name: 'chatgptplusplan',
    billing_details: { country: 'PH', currency: 'PHP' },
    checkout_ui_mode: 'hosted',
  });
  const headers = checkout.headers!;
  assert.equal(headers.accept, 'application/json');
  assert.equal(headers['content-type'], 'application/json');
  assert.equal(headers.referer, 'https://chatgpt.com/');
  assert.equal(headers['cache-control'], 'no-cache');
  assert.equal(headers.pragma, 'no-cache');
  assert.equal(headers.authorization, 'Bearer demo-refreshed-session');
  assert.ok(headers['openai-sentinel-token']);
  assert.equal(headers['openai-sentinel-so-token'], undefined);
  assert.ok(!Object.keys(headers).some((name) => name.startsWith('x-openai-')));
  for (const name of ['originator', 'oai-device-id', 'oai-did', 'oai-language', 'chatgpt-account-id'])
    assert.equal(headers[name], undefined, name);
}

test('hosted uses Stripe payment pages and merchant approval, records its type, and never calls custom confirmation', async () => {
  const result = await execute({
    demo: false,
    authorizer: boundAuthorizer,
    checkoutMode: 'hosted',
  });
  assert.equal(result.finish.status, 'completed', result.finish.error);
  const checkout = result.requests.find((r) => r.url.endsWith('/payments/checkout'))!;
  assertHostedCreate(checkout);
  const taxes = result.requests.find((r) => r.url.endsWith('/checkout/taxes'))!;
  assert.equal(taxes.headers?.['x-openai-codex-checkout-view'], '1');
  assert.equal(taxes.headers?.['chatgpt-account-id'], 'demo-account');
  assert.equal(taxes.headers?.['cache-control'], undefined);
  assert.ok(!result.requests.some((r) => r.url.endsWith('/checkout/confirm')));
  assert.ok(!result.requests.some((r) => r.url.endsWith('/stripe_client_bootstrap')));
  const confirmed = result.requests.filter((r) => /\/payment_pages\/cs_live_[^/]+\/confirm$/.test(r.url));
  assert.equal(confirmed.length, 1);
  assert.equal(new URLSearchParams(confirmed[0].body).get('expected_amount'), '2000');
  assert.equal(result.requests.filter((r) => r.url.endsWith('/checkout/approve')).length, 1);
  assert.equal(result.assignment.context.checkoutMode, 'hosted');
  assert.ok(result.commands.some((c) => c.action === 'step' && c.body.step.name === '支付链接类型 · hosted'));
});

const unsupportedMode: HttpOutput = {
  status: 422, headers: {}, body: '', data: { detail: 'checkout_ui_mode is not supported' },
};

test('a mode rejection gets exactly one newly authorized hosted create', async () => {
  let grants = 0;
  const result = await execute({
    demo: false,
    authorizer: async (request) => ({ ...await boundAuthorizer(request), token: 'grant-' + ++grants }),
    checkoutMode: 'custom',
    checkoutResponse: (input) => JSON.parse(input.body!).checkout_ui_mode ? undefined : unsupportedMode,
  });
  assert.equal(result.finish.status, 'completed', result.finish.error);
  const creates = result.requests.filter((r) => r.url.endsWith('/payments/checkout'));
  assert.equal(creates.length, 2);
  assert.equal(creates[0].headers?.['openai-sentinel-token'], 'grant-1');
  assert.equal(creates[1].headers?.['openai-sentinel-token'], 'grant-2');
  assertHostedCreate(creates[1]);
  assert.deepEqual(
    result.commands.filter((c) => c.action === 'step' && c.body.step.name === '创建支付链接' && c.body.step.status !== 'running')
      .map((c) => c.body.step.request.checkoutMode),
    ['custom', 'hosted'],
  );
  assert.equal(result.finish.context.checkoutMode, 'hosted');
});

test('two explicit mode rejections end the attempt without a third create or a card', async () => {
  const result = await execute({
    demo: false, authorizer: boundAuthorizer, checkoutMode: 'hosted', checkoutResponse: unsupportedMode,
  });
  const creates = result.requests.filter((r) => r.url.endsWith('/payments/checkout'));
  assert.equal(creates.length, 2);
  assertHostedCreate(creates[0]);
  assert.equal(JSON.parse(creates[1].body!).entry_point, 'all_plans_pricing_modal');
  assert.equal(creates[1].headers?.['x-openai-checkout-source'], 'chatgpt_web_merged');
  assert.equal(result.finish.status, 'failed');
  assert.equal(result.finish.failureRetryable, false);
  assert.ok(!result.commands.some((c) => c.action === 'card' || c.action === 'authorize'));
});

test('hosted fallback stops before card access if it is unavailable or returns the declined custom mode', async () => {
  for (const checkoutResponse of [
    unsupportedMode,
    { status: 200, headers: {}, body: '', data: {
      checkout_session_id: 'oaics_other', checkout_ui_mode: 'custom', url: null,
    } },
  ]) {
    const result = await execute({
      demo: false, authorizer: boundAuthorizer, checkoutMode: 'hosted',
      checkoutModeFallbackFrom: 'custom', checkoutResponse,
    });
    const creates = result.requests.filter((r) => r.url.endsWith('/payments/checkout'));
    assert.equal(creates.length, 1);
    assertHostedCreate(creates[0]);
    assert.equal(result.finish.status, 'failed');
    assert.equal(result.finish.failureRetryable, false);
    assert.match(result.finish.error, /hosted.*custom.*拒付/);
    assert.equal(result.assignment.run.paymentSubmitted, false);
    assert.ok(!result.commands.some((c) => c.action === 'card' || c.action === 'authorize'));
    assert.ok(!result.requests.some((r) => r.url.endsWith('/checkout/taxes')));
  }
});

test('a checkout of another selected type stops before card access and never switches routes', async () => {
  for (const [checkoutMode, returnedCheckoutId] of [
    ['hosted', 'oaics_other'],
    ['custom', 'cs_live_other'],
  ] as const) {
    const result = await execute({
      demo: false,
      authorizer: boundAuthorizer,
      checkoutMode,
      returnedCheckoutId,
    });
    assert.equal(result.finish.status, 'failed');
    assert.equal(result.assignment.run.paymentSubmitted, false);
    assert.ok(!result.commands.some((c) => c.action === 'card' || c.action === 'authorize'));
    assert.equal(result.requests.filter((r) => r.url.endsWith('/payments/checkout')).length, 1);
  }
});

test('the official create response decides the mode even when the workflow prefers the other one', async () => {
  // 工作流要 custom，官方却建了 hosted：以官方为准，不按我们偏好的前缀判类型不匹配。
  const result = await execute({
    demo: false,
    authorizer: boundAuthorizer,
    checkoutMode: 'custom',
    checkoutResponse: {
      status: 200,
      headers: {},
      body: '',
      data: {
        internal_checkout_session_id: 'cs_live_official',
        checkout_ui_mode: 'hosted',
        processor_entity: 'openai_llc',
        url: 'https://checkout.stripe.com/c/pay/cs_live_official',
      },
    },
  });
  assert.equal(result.assignment.context.checkout!.id, 'cs_live_official');
  assert.equal(result.assignment.context.checkoutMode, 'hosted');
  assert.equal(result.assignment.context.officialCheckoutMode, 'hosted');
  assert.ok(
    result.commands.some(
      (c) => c.action === 'step' && c.body.step.name === '支付链接类型 · hosted（官方指定）',
    ),
  );
  assert.ok(!/类型不匹配/.test(result.finish.error || ''));
  assert.equal(
    result.requests.filter((r) => r.url.endsWith('/payments/checkout')).length,
    1,
    '不应当因为模式不同就重建结账',
  );
});

test('hosted create response whose labels still say custom is adopted by its session prefix', async () => {
  // 线上真实回包（PH / plus）：请求 hosted，返回 cs_live_ 会话，但 checkout_ui_mode
  // 和 tag 仍是 custom。按标签判就会误报"与官方结账模式 custom 不匹配"，这里要求
  // 以前缀采纳 hosted，并走 Stripe payment_pages 那条链。
  const checkoutId = 'cs_live_a0mGUqkQFb3QR6IuHWCGUjasnHJjQOABh4amSyetDan1oevoy5xucjKptI';
  const result = await execute({
    demo: false,
    authorizer: boundAuthorizer,
    checkoutMode: 'hosted',
    checkoutModeFallbackFrom: 'custom',
    checkoutResponse: {
      status: 200,
      headers: {},
      body: '',
      data: {
        tag: 'custom_checkout_session',
        checkout_session_id: checkoutId,
        checkout_ui_mode: 'custom',
        checkout_provider: 'stripe',
        processor_entity: 'openai_llc',
        url: null,
      },
    },
    taxStripe: { id: checkoutId },
  });
  assert.equal(result.assignment.context.checkout!.id, checkoutId);
  assertHostedCreate(result.requests.find((r) => r.url.endsWith('/payments/checkout'))!);
  assert.equal(result.assignment.context.checkoutMode, 'hosted');
  assert.equal(result.assignment.context.officialCheckoutMode, undefined);
  assert.ok(!/类型不匹配|结账模式/.test(result.finish.error || ''), result.finish.error);
  assert.equal(result.requests.filter((r) => r.url.endsWith('/payments/checkout')).length, 1);
  assert.ok(result.requests.some((r) => r.url.startsWith('https://api.stripe.com/v1/payment_pages/' + checkoutId)));
  assert.ok(!result.requests.some((r) => r.url.endsWith('/checkout/confirm')));
  assert.ok(
    result.commands.some(
      (c) => c.action === 'step' && c.body.step.name === '支付链接类型 · hosted',
    ),
  );
});

test('hosted confirmation always sends the amount the official page reports', async () => {
  // 金额完全取官方页面：页面按本单账单地区算出 98214 / 110000 / 3575 都行，
  // expected_amount 跟着它走，代码里没有地区或税率假设。
  for (const pageAmount of [98214, 110000, 3575]) {
    const result = await execute({
      demo: false,
      authorizer: boundAuthorizer,
      checkoutMode: 'hosted',
      hostedPageAmount: pageAmount,
    });
    assert.equal(result.finish.status, 'completed', result.finish.error);
    const confirm = result.requests.find(
      (r) => r.url.endsWith('/payment_pages/' + result.assignment.context.checkout!.id + '/confirm'),
    )!;
    assert.equal(new URLSearchParams(confirm.body!).get('expected_amount'), String(pageAmount));
    assert.equal(result.assignment.context.hostedAmount, pageAmount);
  }
});

test('tax and the hosted page use the billing address Stripe will invoice against', async () => {
  // 建单地区 PH、卡片账单地址 US：Stripe 在提交时会按支付方式的 US 地址重算发票，
  // 所以计税和页面 tax_region 都必须跟账单地址走，否则页面金额和发票金额会分叉。
  for (const billingCountry of ['US', 'PH']) {
    const result = await execute({
      demo: false,
      authorizer: boundAuthorizer,
      checkoutMode: 'hosted',
      billingCountry,
    });
    assert.equal(result.finish.status, 'completed', result.finish.error);
    const taxes = JSON.parse(result.requests.find((r) => r.url.endsWith('/checkout/taxes'))!.body!);
    assert.equal(taxes.billing_country, billingCountry);
    assert.equal(taxes.billing_address.country, billingCountry);
    const page = result.requests.find(
      (r) => r.method === 'POST' && r.url.endsWith('/payment_pages/' + result.assignment.context.checkout!.id),
    )!;
    assert.equal(new URLSearchParams(page.body!).get('tax_region[country]'), billingCountry);
  }
});

test('a rejected hosted address write keeps the official page amount and continues', async () => {
  const result = await execute({
    demo: false,
    authorizer: boundAuthorizer,
    checkoutMode: 'hosted',
    hostedAddressStatus: 422,
  });
  assert.equal(result.finish.status, 'completed', result.finish.error);
  assert.equal(result.assignment.context.hostedAmount, 2000);
  assert.ok(
    result.commands.some(
      (c) => c.action === 'step' && c.body.step.name === 'Hosted 账单地址未写入 · 沿用官方页面金额',
    ),
  );
});

test('zero-amount hosted checkout continues instead of demanding a custom page', async () => {
  // 官方在 hosted 建单时自动套 plus-1-month-free，计税 amount_total = 0；
  // 旧守卫要求 0 元必须 custom，会把这单终结。现在按官方金额继续走 hosted。
  const result = await execute({
    demo: false,
    authorizer: boundAuthorizer,
    checkoutMode: 'hosted',
    taxStripe: { amount_total: 0 },
    hostedPageAmount: 0,
    hostedNoPaymentPage: true,
  });
  assert.equal(result.finish.status, 'completed', result.finish.error);
  assert.equal(result.assignment.context.snapshot!.amount_total, 0);
  const confirm = result.requests.find(
    (r) => r.url.endsWith('/payment_pages/' + result.assignment.context.checkout!.id + '/confirm'),
  )!;
  assert.equal(new URLSearchParams(confirm.body!).get('expected_amount'), '0');
});

test('hosted submission rejected after approval fails once with the Stripe code', async () => {
  const result = await execute({
    demo: false,
    authorizer: boundAuthorizer,
    checkoutMode: 'hosted',
    hostedSubmissionError: 'checkout_upcoming_invoice_mismatch',
  });
  assert.equal(result.finish.status, 'failed');
  assert.equal(result.finish.failureRetryable, false);
  assert.match(result.finish.error || '', /checkout_upcoming_invoice_mismatch/);
  assert.equal(result.finish.paymentOutcome, undefined);
});

test('hosted recovery reads the original page and never replays confirmation or approval', async () => {
  const result = await execute({
    demo: false,
    authorizer: boundAuthorizer,
    checkoutMode: 'hosted',
  });
  const before = result.requests.length;
  const beforeCommands = result.commands.length;
  result.assignment.mode = 'reconcile';
  await new ProtocolEngine(result.assignment, result.control, result.transport, boundAuthorizer).execute();
  const replay = result.requests.slice(before);
  assert.ok(replay.length > 0);
  assert.ok(replay.every((r) => r.method === 'GET'));
  assert.ok(replay.some((r) => r.url.includes('/payment_pages/' + result.assignment.context.checkout!.id)));
  const readLogs = result.commands.slice(beforeCommands).filter(c => c.action === 'step' && c.body.step.category === 'http');
  assert.ok(readLogs.length > 0);
  assert.ok(readLogs.every(c => c.body.step.request.stage === 'stripe_result'));
});

test('hosted takes the public Stripe key from its own returned URL without a bootstrap request', async () => {
  const result = await execute({
    demo: false,
    authorizer: boundAuthorizer,
    checkoutMode: 'hosted',
    hostedUrlConfig: true,
  });
  assert.equal(result.finish.status, 'completed', result.finish.error);
  assert.equal(result.assignment.context.key, 'pk_test_demo');
  assert.ok(!result.requests.some((r) => r.url.endsWith('/stripe_client_bootstrap')));
});

test('hosted without returned public configuration validates the reference key on the original page before card access', async () => {
  const result = await execute({
    demo: false,
    authorizer: boundAuthorizer,
    checkoutMode: 'hosted',
    hostedKeyMissing: true,
  });
  assert.equal(result.finish.status, 'completed', result.finish.error);
  assert.match(result.assignment.context.key!, /^pk_live_/);
  assert.ok(!result.requests.some((r) => r.url.endsWith('/stripe_client_bootstrap')));
  const page = result.requests.findIndex((r) => r.url.includes('/v1/payment_pages/') && r.method === 'GET');
  const token = result.requests.findIndex((r) => r.url.endsWith('/confirmation_tokens'));
  assert.ok(page >= 0 && token > page);
});

test('Stripe rejecting the reference hosted key stops before card assignment or payment authorization', async () => {
  const result = await execute({
    demo: false,
    authorizer: boundAuthorizer,
    checkoutMode: 'hosted',
    hostedKeyMissing: true,
    hostedPageStatus: 404,
  });
  assert.equal(result.finish.status, 'failed');
  assert.equal(result.assignment.run.paymentSubmitted, false);
  assert.ok(!result.commands.some((c) => c.action === 'card' || c.action === 'authorize'));
});

async function replacementContext() {
  const initial = await execute();
  assert.equal(initial.finish.status, 'completed');
  const context = structuredClone(initial.assignment.context);
  context.intent = {
    ...context.intent,
    status: 'requires_payment_method',
    amount: context.snapshot.amount_total,
    currency: context.snapshot.currency,
    last_payment_error: { code: 'card_declined', decline_code: 'generic_decline' },
  };
  context.checkoutResume = {
    sourceRunId: 'previous-execution',
    checkoutId: context.checkout!.id,
    kind: 'card_replacement',
    intentId: context.intent.id,
  };
  delete context.confirmationToken;
  delete context.cleanup;
  return context;
}

test('a declined card continues with the original checkout, Elements and Intent without replaying merchant setup', async () => {
  const context = await replacementContext();
  const result = await execute({
    initialContext: context,
    card: { number: '4000000000000077', expiry: '12/30', cvc: '123' },
    authorizer: async () => { throw new Error('Stripe replacement must not request merchant Sentinel authorization'); },
    intentResponse: (input) => ({
      status: 200, headers: {}, body: '',
      data: { ...context.intent, status: input.method === 'GET' ? 'requires_payment_method' : 'succeeded' },
    }),
  });
  assert.equal(result.finish.status, 'completed', result.finish.error);
  assert.equal(result.requests[0].method, 'GET');
  assert.equal(new URL(result.requests[0].url).hostname, 'chatgpt.com');
  assert.ok(result.requests[1].url.includes('/payment_intents/' + context.intent!.id + '?'));
  const logs = result.commands.filter((c) => c.action === 'step').map((c) => c.body.step);
  const probe = logs.find((step) => step.name === '记录本单网络出口');
  const confirm = logs.find((step) => step.name === 'Stripe 原 Intent 确认');
  assert.equal(probe.response.source, 'chatgpt.com');
  assert.equal(confirm.request.exitFingerprint, probe.response.exitFingerprint);
  assert.equal(confirm.request.exitProbe.observedAt, probe.response.observedAt);
  assert.equal(JSON.stringify(logs).includes(result.assignment.context.exitIp!), false);
  assert.equal(result.commands.filter((c) => c.action === 'card').length, 1);
  assert.deepEqual(result.commands.filter((c) => c.action === 'authorize' && c.body.action !== 'registration').map((c) => c.body.action), ['stripe_confirm']);
  const preparation = result.requests.slice(0, result.requests.findIndex((r) => r.method === 'POST' && r.url.includes('/payment_intents/')));
  assert.equal(preparation.some((r) => /checkout_pricing|accounts\/check|elements\/sessions|payments\/checkout/.test(r.url)), false);
  const confirmation = result.requests.filter((r) => r.url.endsWith('/' + context.intent!.id + '/confirm'));
  assert.equal(confirmation.length, 1);
  assert.equal(new URLSearchParams(confirmation[0].body).get('confirmation_token'), result.assignment.context.confirmationToken);
  const token = result.requests.find((r) => r.url.endsWith('/confirmation_tokens'))!;
  assert.equal(new URLSearchParams(token.body).get('payment_method_data[card][number]'), '4000000000000077');
  assert.deepEqual(result.assignment.context.checkout, context.checkout);
  assert.deepEqual(result.assignment.context.elements, context.elements);
  assert.deepEqual(result.assignment.context.environment, context.environment);
  assert.equal(result.commands.some((c) => c.action === 'checkpoint' && /subscription|checkout_created|taxes_ready|elements_ready/.test(c.body.stage)), false);
});

for (const changed of ['succeeded', 'processing', 'requires_action', 'canceled', 'different_amount', 'different_intent'])
  test(`replacement does not allocate a card or dispatch when the original payment changed: ${changed}`, async () => {
    const context = await replacementContext();
    const result = await execute({
      initialContext: context,
      intentResponse: () => ({
        status: 200, headers: {}, body: '',
        data: {
          ...context.intent,
          ...(changed === 'different_intent' ? { id: 'pi_foreign', client_secret: 'pi_foreign_secret_private' } : {}),
          status: changed.startsWith('different_') ? 'requires_payment_method' : changed,
          ...(changed === 'different_amount' ? { amount: context.snapshot.amount_total + 1 } : {}),
        },
      }),
    });
    assert.equal(result.commands.some((c) => c.action === 'card' || c.action === 'authorize'), false);
    assert.equal(result.requests.some((r) => r.method === 'POST'), false);
    assert.equal(result.finish.status, changed === 'different_intent' ? 'failed' : 'paused');
  });

test('a pre-dispatch failure resumes the accepted checkout without another quote, tax or Elements request', async () => {
  const context = await replacementContext();
  delete context.intent;
  context.checkoutResume!.kind = 'prepayment_retry';
  delete context.checkoutResume!.intentId;
  delete context.merchantConfirmation;
  const result = await execute({
    initialContext: context,
    checkoutReadResponse: { status: 200, headers: {}, body: '', data: { checkout_session: {
      id: context.checkout!.id, status: 'open', payment_status: 'unpaid', account_id: context.accountId,
    } } },
  });
  assert.equal(result.finish.status, 'completed', result.finish.error);
  assert.equal(result.requests.filter((r) => r.url.endsWith('/checkout/confirm')).length, 1);
  const preparation = result.requests.slice(0, result.requests.findIndex((r) => r.method === 'POST' && r.url.includes('/payment_intents/')));
  assert.equal(preparation.some((r) => /checkout_pricing|accounts\/check|elements\/sessions|checkout\/taxes/.test(r.url)), false);
  assert.equal(result.requests.some((r) => r.method === 'POST' && r.url.endsWith('/payments/checkout')), false);
});

test('the confirmation token names the device m.stripe.com issued, not the environment placeholder', async () => {
  const result = await execute({ demo: false, authorizer: boundAuthorizer });
  assert.equal(result.finish.status, 'completed', result.finish.error);
  const token = result.requests.find((request) => request.url.endsWith('/confirmation_tokens'))!;
  const form = new URLSearchParams(token.body);
  assert.equal(form.get('payment_method_data[muid]'), MINTED_DEVICE.muid);
  assert.equal(form.get('payment_method_data[guid]'), MINTED_DEVICE.guid);
  assert.equal(form.get('payment_method_data[sid]'), MINTED_DEVICE.sid);
  assert.equal(result.requests.filter((request) => request.url === 'https://m.stripe.com/6').length, 1);
  // The console forbids changing environment.stripeIds, so the mint lands on the
  // context instead of overwriting the placeholders.
  assert.notEqual(result.finish.context.environment.stripeIds.muid, MINTED_DEVICE.muid);
  assert.equal(result.finish.context.stripeDevice.muid, MINTED_DEVICE.muid);
});
