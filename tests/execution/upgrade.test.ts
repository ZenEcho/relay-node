import test from 'node:test';
import assert from 'node:assert/strict';
import { ProtocolEngine } from '../../apps/worker/src/execution/engine.js';
import { DemoTransport } from '../../apps/worker/src/testing/demo-transport.js';
import type { HttpInput, HttpOutput, TransportRequestOptions } from '../../apps/worker/src/transport/native.js';
import type { Assignment, Control } from '../../apps/worker/src/runtime/controller.js';
import type { ExecutionServices } from '../../apps/worker/src/execution/services.js';
import type { RuntimeContext } from '../../packages/contracts/src/execution.js';
import { createEnvironment } from '../../packages/runtime/src/environment.js';
import {
  pollUpgradeSubscription,
  upgradeQuote,
  upgradeSubscriptionConfirmed,
} from '../../apps/worker/src/execution/upgrade.js';
import {
  isUpgradePlan,
  subscriptionPlanType,
  upgradeSourceProblem,
  upgradeTarget,
} from '../../packages/rules/src/plans.js';

const MINTED_DEVICE = {
  muid: '11111111-2222-4333-8444-555555555555aaaaaaaa',
  guid: '66666666-7777-4888-9999-aaaaaaaaaaaabbbbbbbb',
  sid: 'cccccccc-dddd-4eee-8fff-00000000000011111111',
};
const future = (days = 30) => new Date(Date.now() + days * 86400000).toISOString();

test('upgrade targets map to official plan name and plan_type', () => {
  assert.deepEqual(upgradeTarget('gpt_pro_5x'), {
    plan: 'gpt_pro_5x',
    planName: 'chatgptprolite',
    planType: 'prolite',
  });
  assert.deepEqual(upgradeTarget('gpt_pro_20x'), {
    plan: 'gpt_pro_20x',
    planName: 'chatgptpro',
    planType: 'pro',
  });
  assert.deepEqual(upgradeTarget('gpt_pro_max'), {
    plan: 'gpt_pro_max',
    planName: 'chatgptpromax',
    planType: 'promax',
  });
  // 新购套餐不是升级目标：Go/Plus 只能当来源。
  assert.equal(upgradeTarget('gpt_plus'), undefined);
  assert.equal(upgradeTarget('gpt_go'), undefined);
  assert.equal(upgradeTarget('gpt_credits_custom'), undefined);
  assert.equal(isUpgradePlan('gpt_pro_20x'), true);
  assert.equal(isUpgradePlan('gpt_plus'), false);
  // 老拼写仍然归一化到同一档位。
  assert.deepEqual(upgradeTarget('gpt_rro_5x'), upgradeTarget('gpt_pro_5x'));
});

test('upgrade source must be a paid tier and strictly below the target', () => {
  assert.equal(upgradeSourceProblem('plus', 'pro'), undefined);
  assert.equal(upgradeSourceProblem('chatgptplusplan', 'pro'), undefined);
  assert.equal(upgradeSourceProblem('plus', 'prolite'), undefined);
  assert.equal(upgradeSourceProblem('prolite', 'pro'), undefined);
  assert.equal(upgradeSourceProblem('plus', 'promax'), undefined);
  assert.equal(upgradeSourceProblem('pro', 'pro'), '当前已是目标套餐，禁止重复付款');
  assert.equal(upgradeSourceProblem('prolite', 'prolite'), '当前已是目标套餐，禁止重复付款');
  assert.equal(upgradeSourceProblem('pro', 'prolite'), '当前套餐不符合所选升级方向');
  assert.equal(upgradeSourceProblem('promax', 'pro'), '当前套餐不支持升级，请核对账号订阅');
  assert.equal(upgradeSourceProblem('free', 'pro'), '当前套餐无法识别，请核对账号订阅后再试');
  assert.equal(upgradeSourceProblem('plus', 'gpt_plus'), '升级目标套餐不受支持');
  assert.equal(subscriptionPlanType('chatgptpro'), 'pro');
  assert.equal(subscriptionPlanType('chatgptproplan'), undefined);
});

test('upgrade quote only accepts a safe minor-unit amount and a currency', () => {
  assert.deepEqual(upgradeQuote({ amount_due: { amount: 0 }, currency: 'php' }), {
    amountMinor: 0,
    currency: 'PHP',
  });
  assert.deepEqual(upgradeQuote({ amount_due: { amount: 793756 }, currency: 'PHP' }), {
    amountMinor: 793756,
    currency: 'PHP',
  });
  for (const preview of [
    { amount_due: { amount: -1 }, currency: 'PHP' },
    { amount_due: { amount: 1.5 }, currency: 'PHP' },
    { amount_due: { amount: '100' }, currency: 'PHP' },
    { amount_due: { amount: 100 }, currency: 'PHPX' },
    { amount_due: { amount: 100 } },
    {},
  ]) {
    assert.throws(() => upgradeQuote(preview), /升级报价/);
  }
});

test('a subscription only counts as upgraded when every signal agrees', () => {
  const baseline = { id: 'sub_upgrade_1', planType: 'plus' };
  const subscription = {
    id: 'sub_upgrade_1',
    plan_type: 'pro',
    active_until: future(),
    pending_update: false,
    is_delinquent: false,
  };
  assert.equal(upgradeSubscriptionConfirmed(subscription, baseline, 'pro'), true);
  // 新订阅不算：升级必须发生在同一份订阅上。
  assert.equal(
    upgradeSubscriptionConfirmed({ ...subscription, id: 'sub_other' }, baseline, 'pro'),
    false,
  );
  assert.equal(
    upgradeSubscriptionConfirmed({ ...subscription, pending_update: true }, baseline, 'pro'),
    false,
  );
  assert.equal(
    upgradeSubscriptionConfirmed({ ...subscription, is_delinquent: true }, baseline, 'pro'),
    false,
  );
  assert.equal(
    upgradeSubscriptionConfirmed({ ...subscription, active_until: past() }, baseline, 'pro'),
    false,
  );
  assert.equal(
    upgradeSubscriptionConfirmed({ ...subscription, active_until: undefined }, baseline, 'pro'),
    false,
  );
  assert.equal(
    upgradeSubscriptionConfirmed({ ...subscription, plan_type: 'prolite' }, baseline, 'pro'),
    false,
  );
  // 基线已经是目标套餐时禁止把它当成一次成功升级。
  assert.equal(
    upgradeSubscriptionConfirmed(subscription, { id: 'sub_upgrade_1', planType: 'pro' }, 'pro'),
    false,
  );
});

test('polling gives up after the bounded number of subscription reads', async () => {
  let reads = 0;
  const services = {
    chat: async () => {
      reads++;
      return {
        subscription: {
          id: 'sub_upgrade_1',
          plan_type: 'plus',
          active_until: future(),
          pending_update: false,
          is_delinquent: false,
        },
      };
    },
  } as unknown as ExecutionServices;
  const result = await pollUpgradeSubscription(services, {
    accountId: 'demo-account',
    baseline: { id: 'sub_upgrade_1', planType: 'plus' },
    targetPlanType: 'pro',
    attempts: 3,
    intervalMs: 1,
  });
  assert.equal(result, undefined);
  assert.equal(reads, 3);
});

type Scenario = {
  plan?: string;
  operation?: 'purchase' | 'upgrade';
  allowUpgrade?: boolean;
  selectUpgradeResult?: { ok: boolean | string };
  upgradeBaseline?: RuntimeContext['upgradeBaseline'];
  omitOperation?: boolean;
  accountId?: string;
  entitlement?: Record<string, any>;
  subscription?: Record<string, any>;
  afterUpdate?: Record<string, any>;
  targetPlanType?: string;
  preview?: any;
  updateResponses?: any[];
  updateThrows?: boolean;
  declineCheckpointThrows?: boolean;
  applied?: boolean;
  setupSecret?: string;
  setupConfirm?: (input: HttpInput) => HttpOutput;
  intentConfirm?: (input: HttpInput) => HttpOutput;
  confirmationToken?: any;
  confirmationTokenRejected?: boolean;
  initialContext?: RuntimeContext;
  demo?: boolean;
  mode?: 'execute' | 'reconcile' | 'cleanup';
  paymentSubmitted?: boolean;
  dispatches?: Assignment['run']['dispatches'];
  /** 后台是否已经有 /payments/payment_method/confirm 这条绑卡契约。 */
  confirmTokenPath?: boolean;
  confirmTokenStatus?: 'succeeded' | 'failed';
  renewThrows?: boolean;
};

class UpgradeTransport extends DemoTransport {
  requests: HttpInput[] = [];
  updateBodies: any[] = [];
  confirmBodies: any[] = [];
  renewBodies: any[] = [];
  applied: boolean;
  subscription: Record<string, any>;
  constructor(private scenario: Scenario) {
    super(0);
    this.applied = scenario.applied === true;
    this.subscription = {
      id: 'sub_upgrade_1',
      plan_type: 'plus',
      active_until: future(),
      will_renew: true,
      pending_update: false,
      is_delinquent: false,
      ...scenario.subscription,
    };
  }
  override async request(input: HttpInput, options?: TransportRequestOptions): Promise<HttpOutput> {
    this.requests.push(input);
    const url = new URL(input.url);
    const path = url.pathname;
    const json = (data: any, status = 200): HttpOutput => ({
      status,
      headers: {},
      body: JSON.stringify(data),
      data,
    });
    if (url.hostname === 'm.stripe.com' && path === '/6') return json(MINTED_DEVICE);
    if (path.startsWith('/backend-api/accounts/check/'))
      return json({
        accounts: {
          default: {
            account: { account_id: this.scenario.accountId ?? 'demo-account', plan_type: 'plus' },
            entitlement: this.scenario.entitlement ?? {
              has_active_subscription: true,
              subscription_plan: 'chatgptplusplan',
            },
          },
        },
        user: { email: 'test@example.invalid' },
      });
    if (path === '/backend-api/subscriptions/update/preview')
      return json(this.scenario.preview ?? { amount_due: { amount: 793756 }, currency: 'PHP' });
    if (path === '/backend-api/subscriptions/update' && input.method === 'POST') {
      this.updateBodies.push(JSON.parse(input.body || '{}'));
      if (this.scenario.updateThrows) {
        // 商户可能已经生效，只是响应丢失。
        this.applied = true;
        throw Object.assign(new Error('上游连接提前关闭'), { code: 'UPSTREAM_CONNECTION_CLOSED' });
      }
      const response = this.scenario.updateResponses?.length
        ? this.scenario.updateResponses.shift()
        : { status: 'succeeded' };
      if (['succeeded', 'pending', 'requires_action'].includes(String(response?.status)))
        this.applied = true;
      return json(response);
    }
    if (path === '/backend-api/subscriptions') {
      const subscription = this.applied
        ? {
            ...this.subscription,
            plan_type: this.scenario.targetPlanType ?? 'pro',
            active_until: future(),
            pending_update: false,
            is_delinquent: false,
            ...this.scenario.afterUpdate,
          }
        : this.subscription;
      return json({ subscription });
    }
    if (path === '/backend-api/payments/stripe_client_bootstrap')
      return json({ publishable_key: 'pk_test_upgrade' });
    if (path === '/backend-api/payments/payment_method/confirm') {
      // 老后台没有这条契约：返回 404，节点应退回 SetupIntent 绑卡。
      if (!this.scenario.confirmTokenPath)
        return json({ detail: { message: 'Not Found' } }, 404);
      this.confirmBodies.push(JSON.parse(input.body || '{}'));
      if (this.scenario.confirmTokenStatus === 'failed')
        return json({ status: 'failed', payment_method_failure_reason: 'card_declined' });
      return json({
        status: 'succeeded',
        client_secret: null,
        payment_method_id: 'pm_confirmed',
        finalization_status: 'added',
      });
    }
    if (path === '/backend-api/subscriptions/renew') {
      this.renewBodies.push(JSON.parse(input.body || '{}'));
      if (this.scenario.renewThrows) return json({ detail: { message: 'renew unavailable' } }, 500);
      return json({});
    }
    if (path === '/backend-api/payments/payment_method' && input.method === 'POST')
      return json({ client_secret: this.scenario.setupSecret ?? 'seti_setup1_secret_fixture' });
    if (path.startsWith('/backend-api/payments/payment_method/') && path.endsWith('/finalize')) {
      // finalize 会返回账号级的规范付款方式标识，可能和输入不同。
      const requested = path.split('/')[4];
      return json({ canonical_payment_method_id: requested || 'pm_1' });
    }
    if (path === '/backend-api/payments/payment_method/default') return json({ success: true });
    if (path === '/v1/confirmation_tokens') {
      if (this.scenario.confirmationTokenRejected)
        return json(
          {
            error: {
              type: 'invalid_request_error',
              message: 'Received unknown parameter: client_context[mode]',
            },
          },
          400,
        );
      return json(
        this.scenario.confirmationToken ?? {
          id: 'ctoken_upgrade',
          payment_method_preview: { type: 'card', card: { last4: '4242' } },
        },
      );
    }
    if (path.startsWith('/v1/setup_intents/') && path.endsWith('/confirm')) {
      if (this.scenario.setupConfirm) return this.scenario.setupConfirm(input);
      const paymentMethod = new URLSearchParams(input.body || '').get('payment_method');
      return json({
        id: 'seti_setup1',
        status: 'succeeded',
        payment_method: paymentMethod || 'pm_1',
      });
    }
    if (path === '/v1/payment_methods') return json({ id: 'pm_fallback' });
    if (path.startsWith('/v1/payment_intents/') && path.endsWith('/confirm')) {
      // 只拦升级自己确认的 Intent；新购流程继续走 DemoTransport。
      if (path.split('/')[3] === 'pi_upgrade1') {
        if (this.scenario.intentConfirm) return this.scenario.intentConfirm(input);
        return json({ id: 'pi_upgrade1', status: 'succeeded' });
      }
      return super.request(input, options);
    }
    return super.request(input, options);
  }
}

function past() {
  return new Date(Date.now() - 86400000).toISOString();
}

async function execute(scenario: Scenario = {}, options: { sentinel?: boolean } = {}) {
  const environment = createEnvironment('PH', '');
  const cancellation = new AbortController();
  const assignment = {
    run: {
      id: 'upgrade-order',
      order: {
        cdkRedeemType: scenario.operation === 'purchase' ? scenario.plan ?? 'gpt_pro_20x' : 'to_pro_20',
        cdkPaymentCurrency: 'PHP',
      },
      workflow: {
        plan: scenario.plan ?? 'gpt_pro_20x',
        ...(scenario.omitOperation ? {} : { operation: scenario.operation ?? 'upgrade' }),
        allowUpgrade: scenario.allowUpgrade,
        cleanup: {},
      },
      paymentSubmitted: scenario.paymentSubmitted === true,
      dispatches: scenario.dispatches || {},
    },
    context: {
      environment,
      upgradeBaseline: scenario.upgradeBaseline,
      credential: JSON.stringify({
        accessToken: 'test-access',
        account: { id: 'demo-account' },
        user: { id: 'demo-user', email: 'test@example.invalid' },
      }),
      billingEmailBinding: {
        provider: 'chatgpt',
        source: 'session',
        email: 'test@example.invalid',
      },
    },
    mode: scenario.mode ?? 'execute',
    paymentEnabled: true,
    demo: scenario.demo ?? false,
    billing: {
      name: 'Test',
      line1: '123 Test St',
      city: 'Manila',
      postalCode: '1000',
      country: 'PH',
      email: 'test@example.invalid',
    },
  } as Assignment;
  const initial = scenario.initialContext;
  if (initial) {
    assignment.context = { ...structuredClone(initial), environment };
    if (assignment.context.billing) assignment.billing = assignment.context.billing;
  }
  const commands: { action: string; body: any }[] = [];
  const checkpoints: string[] = [];
  const finishes: any[] = [];
  const control: Control = {
    signal: cancellation.signal,
    request: async (action: string, body: any = {}) => {
      throwIfAborted(cancellation);
      if (action === 'step') return {};
      if (action === 'select-upgrade') {
        assert.equal(assignment.run.workflow.operation, 'purchase');
        commands.push({ action, body: structuredClone(body) });
        return scenario.selectUpgradeResult ?? { ok: true };
      }
      commands.push({ action, body });
      if (action === 'check') return {};
      if (action === 'card')
        return { number: '4242424242424242', expiry: '12/30', cvc: '123', lastFour: '4242' };
      if (action === 'authorize') return { allowed: true };
      if (action === 'checkpoint') {
        checkpoints.push(body.stage);
        if (scenario.declineCheckpointThrows && body.stage === 'upgrade_payment_declined')
          throw new Error('checkpoint response unavailable');
        return {};
      }
      if (action === 'finish') {
        finishes.push(body);
        return {};
      }
      return {};
    },
  };
  const transport = new UpgradeTransport(scenario);
  const engine = new ProtocolEngine(
    assignment,
    control,
    transport,
    options.sentinel
      ? async (request: any) => ({
          ...request,
          token: 'stub-sentinel-token',
          issuedAt: new Date().toISOString(),
          expiresAt: new Date(Date.now() + 60000).toISOString(),
        })
      : undefined,
  );
  await engine.execute();
  return {
    assignment,
    commands,
    checkpoints,
    finishes,
    requests: transport.requests,
    updateBodies: transport.updateBodies,
    confirmBodies: transport.confirmBodies,
    renewBodies: transport.renewBodies,
  };
}

function throwIfAborted(cancellation: AbortController) {
  if (cancellation.signal.aborted) throw new Error('aborted');
}

const pathOf = (input: HttpInput) => new URL(input.url).pathname;
const indexOfPath = (requests: HttpInput[], path: string) =>
  requests.findIndex((request) => pathOf(request) === path);

test('an ordinary Pro order upgrades the original Plus subscription only after controller approval', async () => {
  const result = await execute({
    operation: 'purchase',
    allowUpgrade: true,
    plan: 'gpt_pro_5x',
    targetPlanType: 'prolite',
  });
  const selections = result.commands.filter((entry) => entry.action === 'select-upgrade');
  assert.equal(selections.length, 1);
  assert.deepEqual(selections[0].body.baseline, { id: 'sub_upgrade_1', planType: 'plus' });
  assert.equal(selections[0].body.context.originalSubscription.has_active_subscription, true);
  assert.equal(selections[0].body.context.upgradeBaseline, undefined);
  assert.deepEqual(result.assignment.context.upgradeBaseline, selections[0].body.baseline);
  assert.equal(result.assignment.run.workflow.operation, 'upgrade');
  assert.equal(result.updateBodies.length, 1);
  assert.equal(result.updateBodies[0].updated_plan, 'chatgptprolite');
  assert.ok(result.finishes.some((finish) => finish.status === 'paid'));
  assert.equal(indexOfPath(result.requests, '/backend-api/payments/checkout'), -1);

  const selectAt = result.commands.indexOf(selections[0]);
  const quoteAt = result.commands.findIndex((entry) => entry.body.stage === 'upgrade_quote_ready');
  const cardAt = result.commands.findIndex((entry) => entry.action === 'card');
  assert.ok(selectAt < quoteAt && quoteAt < cardAt);
});

test('upgrade binds the new card through payment_method/confirm and renews before the plan update', async () => {
  const result = await execute({ confirmTokenPath: true }, { sentinel: true });
  assert.equal(result.confirmBodies.length, 1);
  assert.deepEqual(
    Object.keys(result.confirmBodies[0]).sort(),
    ['account_id', 'caller_surface', 'confirmation_token_id'],
  );
  assert.equal(result.confirmBodies[0].account_id, 'demo-account');
  assert.equal(result.confirmBodies[0].caller_surface, 'plan_management');
  assert.match(result.confirmBodies[0].confirmation_token_id, /^ctoken_/);
  assert.equal(result.updateBodies.length, 1);
  assert.equal(result.updateBodies[0].payment_method_id, 'pm_confirmed');
  // 绑卡走账单页契约时不再建 SetupIntent，也不设默认卡。
  assert.equal(indexOfPath(result.requests, '/backend-api/payments/payment_method'), -1);
  assert.equal(indexOfPath(result.requests, '/backend-api/payments/payment_method/default'), -1);
  // 手动换绑抓包的顺序：先恢复续费，再提交套餐变更。
  const renewAt = indexOfPath(result.requests, '/backend-api/subscriptions/renew');
  const updateAt = indexOfPath(result.requests, '/backend-api/subscriptions/update');
  assert.ok(renewAt >= 0, '升级前应恢复自动续费');
  assert.ok(renewAt < updateAt, '恢复续费必须早于套餐变更');
  assert.deepEqual(result.renewBodies[0], { account_id: 'demo-account' });
  assert.equal(indexOfPath(result.requests, '/backend-api/payments/checkout'), -1);
  assert.ok(result.finishes.some((finish) => finish.status === 'paid'));
});

test('a backend without the new card contract falls back to the setup-intent binding', async () => {
  // 有 Sentinel 授权但后台没有 confirm 契约（404）：应退回绑卡会话。
  const result = await execute({}, { sentinel: true });
  assert.equal(result.confirmBodies.length, 0);
  const setupAt = indexOfPath(result.requests, '/backend-api/payments/payment_method');
  const confirmAt = indexOfPath(result.requests, '/backend-api/payments/payment_method/confirm');
  assert.ok(setupAt >= 0, '缺少新契约时应退回绑卡会话');
  assert.ok(confirmAt >= 0, '应先尝试过新契约');
  assert.ok(
    result.requests.some((request) =>
      pathOf(request).endsWith('/backend-api/payments/payment_method/default'),
    ),
  );
  assert.equal(result.updateBodies.length, 1);
  assert.equal(result.updateBodies[0].payment_method_id, 'pm_1');
  assert.ok(result.finishes.some((finish) => finish.status === 'paid'));
});

test('a refused card on the new contract fails the order instead of falling back', async () => {
  const result = await execute({ confirmTokenPath: true, confirmTokenStatus: 'failed' }, { sentinel: true });
  assert.equal(result.updateBodies.length, 0);
  assert.equal(result.finishes[0].status, 'failed');
  assert.match(result.finishes[0].error, /新增付款方式未成功/);
});

test('a failed renewal toggle does not block the plan update', async () => {
  const result = await execute({ renewThrows: true });
  assert.equal(result.renewBodies.length, 1);
  assert.equal(result.updateBodies.length, 1);
  assert.ok(result.finishes.some((finish) => finish.status === 'paid'));
});

test('controller refusal leaves the operation unchanged and stops before quoting or acquiring a card', async () => {
  const result = await execute({ operation: 'purchase', allowUpgrade: true, selectUpgradeResult: { ok: 'true' } });
  assert.ok(result.commands.some((entry) => entry.action === 'select-upgrade'));
  assert.equal(result.assignment.run.workflow.operation, 'purchase');
  assert.equal(result.assignment.context.upgradeBaseline, undefined);
  assert.equal(result.finishes[0].status, 'failed');
  assert.match(result.finishes[0].error, /控制台未确认本单转为升级/);
  assert.equal(indexOfPath(result.requests, '/backend-api/subscriptions/update/preview'), -1);
  assert.equal(result.commands.some((entry) => entry.action === 'card' || entry.action === 'authorize'), false);
});

test('automatic upgrade does not select an ineligible or already-dispatched order', async (t) => {
  const cases: [string, Partial<Scenario>][] = [
    ['workflow opt-out', { allowUpgrade: false }],
    ['unsupported target', { plan: 'gpt_pro_10x' }],
    ['same tier', { subscription: { plan_type: 'pro' } }],
    ['pending change', { subscription: { pending_update: true } }],
    ['unconfirmed expiry', { subscription: { active_until: undefined } }],
    ['foreign account', { accountId: 'another-account' }],
    ['earlier dispatch', { dispatches: { merchant_confirm: new Date().toISOString() } }],
  ];
  for (const [name, options] of cases) {
    await t.test(name, async () => {
      const result = await execute({ operation: 'purchase', allowUpgrade: true, ...options });
      assert.equal(result.finishes[0].status, 'failed');
      assert.equal(result.commands.some((entry) => entry.action === 'select-upgrade' || entry.action === 'card'), false);
      assert.equal(indexOfPath(result.requests, '/backend-api/payments/checkout'), -1);
      assert.equal(indexOfPath(result.requests, '/backend-api/subscriptions/update/preview'), -1);
    });
  }
});

test('an ordinary Pro order on a free account keeps the purchase path when upgrading is enabled', async () => {
  const result = await execute({
    operation: 'purchase',
    allowUpgrade: true,
    plan: 'gpt_pro_5x',
    demo: true,
    entitlement: { has_active_subscription: false, subscription_plan: 'chatgptfreeplan' },
  });
  assert.ok(result.finishes.some((finish) => finish.status === 'completed'));
  assert.equal(result.commands.some((entry) => entry.action === 'select-upgrade'), false);
  assert.notEqual(indexOfPath(result.requests, '/backend-api/payments/checkout'), -1);
});

test('a resumed automatic upgrade requires the same subscription baseline before quoting', async () => {
  const result = await execute({
    operation: 'upgrade',
    allowUpgrade: true,
    upgradeBaseline: { id: 'sub_original', planType: 'plus' },
  });
  assert.equal(result.finishes[0].status, 'failed');
  assert.match(result.finishes[0].error, /升级前订阅已变化/);
  assert.equal(result.commands.some((entry) => entry.action === 'select-upgrade' || entry.action === 'card'), false);
  assert.equal(indexOfPath(result.requests, '/backend-api/subscriptions/update/preview'), -1);
});

test('plus upgrades to Pro 20x through one quote, one card and one subscription update', async () => {
  const result = await execute();
  const paid = result.finishes.find((finish) => finish.status === 'paid');
  assert.ok(paid, 'the upgrade must close with a paid receipt: ' + JSON.stringify(result.finishes));
  const completed = result.finishes.find((finish) => finish.status === 'completed');
  assert.ok(completed, 'cleanup must still run for an upgrade');

  const update = result.updateBodies[0];
  assert.equal(update.account_id, 'demo-account');
  assert.equal(update.updated_plan, 'chatgptpro');
  assert.equal(update.payment_method_id, 'pm_1');
  assert.equal(update.flow_id, update.mutation_attempt_id);
  assert.equal(update.flow_id, (paid.context as RuntimeContext).upgrade?.attemptId);
  assert.equal((paid.context as RuntimeContext).upgrade?.amountMinor, 793756);
  assert.equal((paid.context as RuntimeContext).upgrade?.quotedAt !== undefined, true);

  // 报价检查点必须早于请求卡片；卡片先于升级请求；派发授权先于升级请求。
  const quoteAt = result.checkpoints.indexOf('upgrade_quote_ready');
  const cardAt = result.commands.findIndex((command) => command.action === 'card');
  const authorizeAt = result.commands.findIndex(
    (command) => command.action === 'authorize' && command.body.action === 'stripe_subscription_update',
  );
  assert.ok(quoteAt >= 0, 'upgrade_quote_ready checkpoint missing');
  assert.ok(cardAt > quoteAt, 'card must be requested after the quote checkpoint');
  assert.ok(authorizeAt >= 0, 'stripe_subscription_update authorization missing');
  assert.ok(
    result.requests.findIndex((request) => pathOf(request) === '/backend-api/subscriptions/update') >
      result.requests.findIndex((request) => pathOf(request) === '/backend-api/payments/stripe_client_bootstrap'),
    'binding must precede the plan change',
  );
  assert.equal(result.requests.filter((request) => pathOf(request) === '/backend-api/subscriptions/update').length, 1);
  // checkout 一个都没有：升级是新购之外的分支。
  assert.equal(result.requests.some((request) => pathOf(request).endsWith('/payments/checkout')), false);
  assert.equal(result.requests.some((request) => pathOf(request) === '/backend-api/subscriptions/cancel'), false);
});

test('setup_required continues the same upgrade with the returned setup intent', async () => {
  const result = await execute({
    updateResponses: [
      { status: 'setup_required', setup_intent_client_secret: 'seti_setup2_secret_fixture' },
      { status: 'succeeded' },
    ],
  });
  const paid = result.finishes.find((finish) => finish.status === 'paid');
  assert.ok(paid, JSON.stringify(result.finishes));
  assert.equal(result.updateBodies.length, 2);
  assert.equal(result.updateBodies[1].setup_intent_id, 'seti_setup2');
  // 同一次升级：两次请求共用同一个 mutation 标识。
  assert.equal(result.updateBodies[0].flow_id, result.updateBodies[1].flow_id);
  assert.ok(
    result.requests.some(
      (request) => pathOf(request) === '/v1/setup_intents/seti_setup2/confirm',
    ),
  );
});

test('requires_action confirms the payment intent before the subscription poll', async () => {
  const result = await execute({
    updateResponses: [
      {
        status: 'requires_action',
        payment_intent: { id: 'pi_upgrade1', client_secret: 'pi_upgrade1_secret_fixture' },
      },
    ],
  });
  const paid = result.finishes.find((finish) => finish.status === 'paid');
  assert.ok(paid, JSON.stringify(result.finishes));
  const confirm = result.requests.find(
    (request) => pathOf(request) === '/v1/payment_intents/pi_upgrade1/confirm',
  );
  assert.ok(confirm);
  assert.equal(new URLSearchParams(confirm!.body).get('payment_method'), 'pm_1');
});

test('a rejected confirmation token falls back to the payment method API', async () => {
  const result = await execute({ confirmationTokenRejected: true });
  const paid = result.finishes.find((finish) => finish.status === 'paid');
  assert.ok(paid, JSON.stringify(result.finishes));
  assert.ok(result.requests.some((request) => pathOf(request) === '/v1/payment_methods'));
  assert.equal(result.updateBodies[0].payment_method_id, 'pm_fallback');
  assert.ok(
    result.requests.some(
      (request) =>
        pathOf(request) === '/backend-api/payments/payment_method/pm_fallback/finalize',
    ),
  );
});

test('a merchant-declined upgrade fails the order instead of parking it', async () => {
  const result = await execute({
    updateResponses: [{ status: 'payment_method_failed', payment_method_failure_reason: 'card_declined' }],
  });
  const finish = result.finishes[0];
  assert.equal(finish.status, 'failed');
  assert.equal(finish.paymentOutcome, 'failed');
  assert.equal(finish.failureRetryable, false);
  assert.match(finish.error, /升级付款失败/);
  const decline = finish.context.upgrade.paymentDecline;
  assert.equal(decline.attemptId, result.updateBodies[0].mutation_attempt_id);
  assert.equal(decline.status, 'payment_method_failed');
  assert.ok(Number.isFinite(Date.parse(decline.observedAt)));
  const checkpointIndex = result.commands.findIndex((command) =>
    command.action === 'checkpoint' && command.body.stage === 'upgrade_payment_declined',
  );
  assert.ok(checkpointIndex >= 0 && checkpointIndex < result.commands.findIndex(({ action }) => action === 'finish'));
  assert.deepEqual(result.commands[checkpointIndex].body.context.upgrade.paymentDecline, decline);
  assert.equal(
    result.requests.filter((request) => pathOf(request) === '/backend-api/subscriptions').length,
    2,
    'one read before the quote and one before the update, no poll after a refusal',
  );
});

test('a refusal during the same upgrade continuation reaches the finish if its checkpoint response is lost', async () => {
  const result = await execute({
    updateResponses: [
      { status: 'setup_required', setup_intent_client_secret: 'seti_setup2_secret_fixture' },
      { status: 'failed' },
    ],
    declineCheckpointThrows: true,
  });
  assert.equal(result.updateBodies.length, 2);
  assert.equal(result.updateBodies[0].mutation_attempt_id, result.updateBodies[1].mutation_attempt_id);
  assert.ok(result.checkpoints.includes('upgrade_payment_declined'));
  const finish = result.finishes[0];
  assert.equal(finish.status, 'failed');
  assert.equal(finish.paymentOutcome, 'failed');
  assert.equal(finish.context.upgrade.paymentDecline.status, 'failed');
  assert.equal(finish.context.upgrade.paymentDecline.attemptId, result.updateBodies[1].mutation_attempt_id);
});

test('a declined payment confirmation also marks the order failed', async () => {
  const result = await execute({
    updateResponses: [
      {
        status: 'requires_action',
        payment_intent: { id: 'pi_upgrade1', client_secret: 'pi_upgrade1_secret_fixture' },
      },
    ],
    intentConfirm: () => ({
      status: 402,
      headers: {},
      body: JSON.stringify({ error: { code: 'card_declined', message: 'Your card was declined.' } }),
      data: { error: { code: 'card_declined', message: 'Your card was declined.' } },
    }),
  });
  const finish = result.finishes[0];
  assert.equal(finish.status, 'failed');
  assert.equal(finish.paymentOutcome, 'failed');
  assert.match(finish.error, /card_declined/);
  assert.equal(finish.context.upgrade.paymentDecline, undefined);
  assert.ok(!result.checkpoints.includes('upgrade_payment_declined'));
});

test('a lost upgrade response is not re-sent: the poll proves the change applied', async () => {
  const result = await execute({ updateThrows: true });
  const paid = result.finishes.find((finish) => finish.status === 'paid');
  assert.ok(paid, JSON.stringify(result.finishes));
  assert.equal(result.updateBodies.length, 1, 'the update must be sent exactly once');
  assert.equal(paid.context.upgrade.paymentDecline, undefined);
});

test('reconciliation keeps a saved decline without replaying payment and prefers a verified upgrade', async () => {
  const initial = await execute({ updateResponses: [{ status: 'payment_method_failed' }] });
  const initialContext: RuntimeContext = initial.finishes[0].context;
  assert.ok(initialContext.upgrade?.paymentDecline);
  const resumed = await execute({ mode: 'reconcile', paymentSubmitted: true, initialContext });
  assert.equal(resumed.updateBodies.length, 0);
  assert.deepEqual(resumed.finishes[0].context.upgrade.paymentDecline, initialContext.upgrade.paymentDecline);
  assert.equal(resumed.finishes[0].paymentOutcome, 'failed');

  const confirmed = await execute({ mode: 'reconcile', paymentSubmitted: true, initialContext, applied: true });
  assert.equal(confirmed.updateBodies.length, 0);
  const paid = confirmed.finishes.find((finish) => finish.status === 'paid');
  assert.ok(paid, JSON.stringify(confirmed.finishes));
  assert.equal(paid.context.upgrade.paymentDecline, undefined);
});

test('a resumed upgrade reuses the quoted attempt and never re-binds a card', async () => {
  const result = await execute({
    initialContext: {
      environment: {} as RuntimeContext['environment'],
      session: {
        accessToken: 'test-access',
        account: { id: 'demo-account' },
        user: { id: 'demo-user' },
      },
      accountId: 'demo-account',
      billingEmailBinding: {
        provider: 'chatgpt',
        source: 'session',
        email: 'test@example.invalid',
      },
      upgrade: {
        baseline: { id: 'sub_upgrade_1', planType: 'plus' },
        targetPlan: 'gpt_pro_20x',
        planName: 'chatgptpro',
        targetPlanType: 'pro',
        amountMinor: 793756,
        currency: 'PHP',
        quotedAt: new Date().toISOString(),
        attemptId: 'attempt-fixed',
        paymentMethodId: 'pm_1',
        setupIntentId: 'seti_setup1',
        paymentRequestSent: false,
      },
    },
  });
  const paid = result.finishes.find((finish) => finish.status === 'paid');
  assert.ok(paid, JSON.stringify(result.finishes));
  assert.equal(result.updateBodies[0].flow_id, 'attempt-fixed');
  assert.equal(result.commands.some((command) => command.action === 'card'), false);
  assert.equal(
    result.requests.some((request) => pathOf(request).startsWith('/backend-api/payments/payment_method')),
    false,
  );
});

test('a already-sent upgrade only reconciles and never sends a second request', async () => {
  const result = await execute({
    applied: true,
    initialContext: {
      environment: {} as RuntimeContext['environment'],
      session: {
        accessToken: 'test-access',
        account: { id: 'demo-account' },
        user: { id: 'demo-user' },
      },
      accountId: 'demo-account',
      billingEmailBinding: {
        provider: 'chatgpt',
        source: 'session',
        email: 'test@example.invalid',
      },
      upgrade: {
        baseline: { id: 'sub_upgrade_1', planType: 'plus' },
        targetPlan: 'gpt_pro_20x',
        planName: 'chatgptpro',
        targetPlanType: 'pro',
        amountMinor: 793756,
        currency: 'PHP',
        quotedAt: new Date().toISOString(),
        attemptId: 'attempt-fixed',
        paymentMethodId: 'pm_1',
        setupIntentId: 'seti_setup1',
        paymentRequestSent: true,
      },
    },
  });
  const paid = result.finishes.find((finish) => finish.status === 'paid');
  assert.ok(paid, JSON.stringify(result.finishes));
  assert.equal(result.updateBodies.length, 0);
  assert.equal(result.requests.some((request) => pathOf(request) === '/backend-api/subscriptions/update'), false);
});

test('an inactive subscription stops the upgrade before any card is requested', async () => {
  const result = await execute({
    entitlement: { has_active_subscription: false, subscription_plan: 'chatgptfreeplan' },
  });
  const finish = result.finishes[0];
  assert.equal(finish.status, 'failed');
  assert.equal(finish.failureRetryable, false);
  assert.match(finish.error, /升级需要账号当前有有效付费订阅/);
  assert.equal(result.commands.some((command) => command.action === 'card'), false);
});

test('the current tier cannot be re-bought as an upgrade', async () => {
  const result = await execute({ subscription: { plan_type: 'pro' } });
  const finish = result.finishes[0];
  assert.equal(finish.status, 'failed');
  assert.equal(finish.failureRetryable, false);
  assert.match(finish.error, /当前已是目标套餐，禁止重复付款/);
  assert.equal(result.commands.some((command) => command.action === 'card'), false);
});

test('a delinquent subscription cannot be upgraded', async () => {
  const result = await execute({
    entitlement: { has_active_subscription: true, is_delinquent: true, subscription_plan: 'chatgptplusplan' },
  });
  const finish = result.finishes[0];
  assert.equal(finish.status, 'failed');
  assert.equal(finish.failureRetryable, false);
  assert.match(finish.error, /原账号订阅处于欠费状态，不能升级/);
});

test('the upgrade direction is enforced by tier order', async () => {
  const result = await execute({ plan: 'gpt_pro_5x', subscription: { plan_type: 'pro' } });
  const finish = result.finishes[0];
  assert.equal(finish.status, 'failed');
  assert.match(finish.error, /当前套餐不符合所选升级方向/);
});

test('a restarted upgrade run settles the subscription instead of reconciling a payment intent', async () => {
  const result = await execute({
    mode: 'reconcile',
    paymentSubmitted: true,
    applied: true,
    initialContext: {
      environment: {} as RuntimeContext['environment'],
      session: {
        accessToken: 'test-access',
        account: { id: 'demo-account' },
        user: { id: 'demo-user' },
      },
      accountId: 'demo-account',
      billingEmailBinding: {
        provider: 'chatgpt',
        source: 'session',
        email: 'test@example.invalid',
      },
      upgrade: {
        baseline: { id: 'sub_upgrade_1', planType: 'plus' },
        sourcePlanType: 'plus',
        targetPlan: 'gpt_pro_20x',
        targetPlanType: 'pro',
        planName: 'chatgptpro',
        amountMinor: 793756,
        currency: 'PHP',
        quotedAt: new Date().toISOString(),
        attemptId: 'resumed-attempt',
        paymentRequestSent: true,
        paymentMethodId: 'pm_1',
        setupIntentId: 'seti_setup1',
      },
    } as RuntimeContext,
  });
  // 升级单没有原 PaymentIntent 可对账；恢复执行只能轮询订阅，不得重发变更请求。
  assert.equal(result.updateBodies.length, 0);
  assert.equal(indexOfPath(result.requests, '/backend-api/subscriptions/update'), -1);
  assert.equal(
    result.requests.filter((request) => pathOf(request) === '/backend-api/payments/payment_method').length,
    0,
  );
  assert.ok(
    result.finishes.find((finish) => finish.status === 'paid'),
    JSON.stringify(result.finishes),
  );
});

test('snapshots without operation keep the original checkout flow', async () => {
  const result = await execute({
    plan: 'gpt_plus',
    omitOperation: true,
    demo: true,
    entitlement: { has_active_subscription: false, subscription_plan: 'chatgptfreeplan' },
  });
  const completed = result.finishes.find((finish) => finish.status === 'completed');
  assert.ok(completed, JSON.stringify(result.finishes));
  assert.ok(
    result.requests.some((request) => pathOf(request) === '/backend-api/payments/checkout'),
    'a purchase must still create a checkout session',
  );
  assert.equal(result.requests.some((request) => pathOf(request) === '/backend-api/subscriptions/update'), false);
});
