import { randomUUID } from 'node:crypto';
import type { Billing, UpgradeState } from '../../../../packages/contracts/src/execution.js';
import type { ExecutionServices } from './services.js';
import { executionAborted, throwIfExecutionAborted } from '../../../../packages/runtime/src/cancellation.js';
import { redact } from '../../../../packages/rules/src/privacy.js';
import {
  subscriptionPlanType,
  upgradeSourceProblem,
  upgradeTarget,
} from '../../../../packages/rules/src/plans.js';
import { UpstreamError } from './http-utils.js';
import { issueStripeDevice } from './stripe-device.js';
import {
  idempotencyKey,
  pageDwellMs,
  paymentElementAttribution,
  paymentUserAgent,
  STRIPE_VERSION,
  stripeDeviceIds,
} from './stripe-client.js';

const CHAT = 'https://chatgpt.com';
// 控制台据此落 paymentSubmitted；必须在 /subscriptions/update 之前派发。
export const UPGRADE_DISPATCH_ACTION = 'stripe_subscription_update';
const SETUP_SECRET = /^seti_[A-Za-z0-9]+_secret_[A-Za-z0-9]+$/;
const INTENT_SECRET = /^(pi_[A-Za-z0-9]+)_secret_[A-Za-z0-9]+$/;
const PAYMENT_METHOD = /^pm_[A-Za-z0-9]+$/;
const CONFIRMATION_TOKEN = /^ctoken_[A-Za-z0-9]+$/;
const PUBLISHABLE_KEY = /^pk_(?:live|test)_[A-Za-z0-9_]+$/;
// 账单页"添加付款方式"的抓包（up20x.har）在绑卡时用 plan_management 作为
// caller_surface，并把用户送回定价页；两处细节都要照它的形状发。
const CARD_ADD_SURFACE = 'plan_management';
const CARD_ADD_RETURN_URL = CHAT + '/?cta_tab=personal&highlight_plan=pro&pro_variant=2x#pricing';
// 只有这些码属于"这张卡被拒付"，可以直接把本单判失败；其它错误只说明结果未知。
const DECLINE_CODES = new Set([
  'card_declined',
  'generic_decline',
  'do_not_honor',
  'insufficient_funds',
  'expired_card',
  'incorrect_cvc',
  'invalid_cvc',
  'authentication_required',
  'payment_intent_authentication_failure',
]);

type EngineError = Error & {
  retryable?: boolean;
  paymentRejected?: boolean;
  paymentOutcome?: 'failed';
};

function failureError(message: string, outcome: 'pending' | 'failed' = 'pending'): EngineError {
  const error: EngineError = new Error(message);
  error.retryable = false;
  if (outcome === 'failed') {
    // 商户已明确拒绝这次扣款：不要挂在待确认上等一个不会出现的付款。
    error.paymentRejected = true;
    error.paymentOutcome = 'failed';
  }
  return error;
}

// A guard no retry can satisfy: the console must stop the order, not replay it.
export function terminalUpgrade(message: string) {
  return failureError(message);
}

async function logSafely(services: ExecutionServices, entry: Parameters<ExecutionServices['log']>[0]) {
  // 记录失败不能覆盖真正的错误。
  await services.log(entry).catch(() => {});
}

function requireUpgradeTarget(services: ExecutionServices) {
  const target = upgradeTarget(services.assignment.run.workflow.plan);
  if (!target) throw terminalUpgrade('升级目标套餐不受支持');
  return target;
}

function requireAccountId(services: ExecutionServices) {
  const session = services.context.session || {};
  const accountId =
    services.context.accountId || session.account?.id || session.account?.account_id;
  if (typeof accountId !== 'string' || !accountId.trim())
    throw terminalUpgrade('升级缺少原账号标识');
  return accountId;
}

function subscriptionOf(payload: any) {
  const nested = payload?.subscription;
  if (nested && typeof nested === 'object' && (nested.id || nested.plan_type || nested.planType))
    return nested;
  return payload && typeof payload === 'object' ? payload : {};
}

async function readSubscription(services: ExecutionServices, accountId: string) {
  const payload = await services.chat(
    '读取原订阅',
    '/backend-api/subscriptions?account_id=' + encodeURIComponent(accountId),
  );
  return subscriptionOf(payload);
}

// 套餐方向只认官方返回的 plan_type：升级前它必须严格低于目标档位。
function upgradeSource(subscription: any, entitlement: any, targetPlanType: string) {
  const subscriptionId = String(subscription?.id ?? entitlement?.subscription_id ?? '');
  const planType = subscriptionPlanType(
    subscription?.plan_type ?? subscription?.planType ?? entitlement?.subscription_plan,
  );
  if (!subscriptionId) throw terminalUpgrade('订阅查询未返回订阅标识');
  if (!planType) throw terminalUpgrade('订阅查询未返回可识别的套餐');
  const problem = upgradeSourceProblem(planType, targetPlanType);
  if (problem) throw terminalUpgrade(problem);
  return { id: subscriptionId, planType };
}

function assertSubscriptionUpgradable(subscription: any, { requireActiveUntil = false } = {}) {
  if (subscription?.is_delinquent === true)
    throw terminalUpgrade('原账号订阅处于欠费状态，不能升级');
  if (subscription?.pending_update)
    throw terminalUpgrade('原订阅存在待生效的套餐变更，请先核对账号套餐');
  const activeUntil = Date.parse(subscription?.active_until);
  if (requireActiveUntil && !Number.isFinite(activeUntil))
    throw terminalUpgrade('无法确认原订阅仍在有效期内');
  if (Number.isFinite(activeUntil) && activeUntil <= Date.now())
    throw terminalUpgrade('原订阅已到期，不能执行升级');
}

function assertUpgradeBaseline(expected: UpgradeState['baseline'] | undefined, actual: UpgradeState['baseline']) {
  if (expected && (expected.id !== actual.id || expected.planType !== actual.planType))
    throw terminalUpgrade('升级前订阅已变化，需重新核查后再试');
}

/**
 * 订阅是否真的变成了目标套餐。升级的"付款成功"只能由这条断言证明：
 * 同一订阅、plan_type 变成目标、有效期在将来、没有待生效变更、没有欠费。
 */
export function upgradeSubscriptionConfirmed(
  subscription: any,
  baseline: { id: string; planType: string } | undefined,
  targetPlanType: string,
  now = Date.now(),
) {
  if (!baseline?.id || !targetPlanType || baseline.planType === targetPlanType) return false;
  if (!subscription || typeof subscription !== 'object') return false;
  if (String(subscription.id ?? '') !== baseline.id) return false;
  if (subscriptionPlanType(subscription.plan_type ?? subscription.planType) !== targetPlanType)
    return false;
  const activeUntil = Date.parse(subscription.active_until);
  if (!Number.isFinite(activeUntil) || activeUntil <= now) return false;
  if (subscription.pending_update) return false;
  if (subscription.is_delinquent === true) return false;
  return true;
}

// 报价只取应付差额与币种；金额无效时必须停止，绝不猜一个额度去开卡。
export function upgradeQuote(preview: any) {
  const amountDue = preview?.amount_due;
  const amount = typeof amountDue === 'number' ? amountDue : amountDue?.amount;
  const currency = String(preview?.currency ?? '').toUpperCase();
  if (!Number.isSafeInteger(amount) || amount < 0)
    throw terminalUpgrade('升级报价金额无效，已停止开卡');
  if (!/^[A-Z]{3}$/.test(currency)) throw terminalUpgrade('升级报价币种无效，已停止开卡');
  return { amountMinor: amount as number, currency };
}

function sleep(ms: number, signal?: AbortSignal) {
  return new Promise<void>((resolve, reject) => {
    if (signal?.aborted) return reject(executionAborted());
    const onAbort = () => {
      clearTimeout(timer);
      reject(executionAborted());
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * 轮询订阅直到目标套餐生效。第一次读取立即执行（升级通常即时生效），
 * 之后每 intervalMs 一次，最多 attempts 次。
 */
export async function pollUpgradeSubscription(
  services: ExecutionServices,
  options: {
    accountId: string;
    baseline: { id: string; planType: string };
    targetPlanType: string;
    attempts?: number;
    intervalMs?: number;
  },
) {
  const attempts = options.attempts ?? 8;
  const intervalMs = options.intervalMs ?? 5000;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    throwIfExecutionAborted(services.signal);
    const subscription = await readSubscription(services, options.accountId);
    if (upgradeSubscriptionConfirmed(subscription, options.baseline, options.targetPlanType))
      return subscription;
    if (attempt < attempts) await sleep(intervalMs, services.signal);
  }
  return undefined;
}

function requireBilling(services: ExecutionServices): Billing {
  const billing = services.assignment.billing || services.context.billing;
  if (!billing || !billing.name || !billing.line1 || !billing.city || !billing.country)
    throw terminalUpgrade('升级缺少完整的账单地址，无法绑定付款方式');
  return billing;
}

function parseCard(card: any) {
  const number = String(card?.number || '').replace(/[ -]/g, '');
  const cvc = String(card?.cvc || '');
  const lastFour = String(card?.lastFour || number.slice(-4));
  const expiry = /^(\d{1,2})\s*[\/-]\s*(\d{2}|\d{4})$/.exec(String(card?.expiry || ''));
  if (
    !/^\d{13,19}$/.test(number) ||
    !/^\d{4}$/.test(lastFour) ||
    !number.endsWith(lastFour) ||
    !/^\d{3,4}$/.test(cvc) ||
    !expiry ||
    Number(expiry[1]) < 1 ||
    Number(expiry[1]) > 12
  )
    throw terminalUpgrade('本单卡片资料不完整或卡片尾号不匹配');
  return {
    number,
    cvc,
    lastFour,
    month: expiry[1].padStart(2, '0'),
    year: expiry[2].length === 2 ? '20' + expiry[2] : expiry[2],
  };
}

function cardConfirmationFields(
  services: ExecutionServices,
  card: ReturnType<typeof parseCard>,
  currency: string,
) {
  const billing = requireBilling(services);
  const email = services.context.billingEmailBinding?.email || billing.email;
  const device = stripeDeviceIds(services.context);
  const fields: Record<string, any> = {
    key: services.context.key,
    _stripe_version: STRIPE_VERSION,
    'payment_method_data[type]': 'card',
    'payment_method_data[guid]': device.guid,
    'payment_method_data[muid]': device.muid,
    'payment_method_data[sid]': device.sid,
    'payment_method_data[card][number]': card.number,
    'payment_method_data[card][cvc]': card.cvc,
    'payment_method_data[card][exp_month]': card.month,
    'payment_method_data[card][exp_year]': card.year,
    'payment_method_data[allow_redisplay]': 'limited',
    'payment_method_data[billing_details][name]': billing.name,
    'payment_method_data[billing_details][email]': email || undefined,
    'payment_method_data[billing_details][phone]':
      typeof billing.phone === 'string' ? billing.phone.trim() || undefined : undefined,
    'payment_method_data[billing_details][address][line1]': billing.line1,
    'payment_method_data[billing_details][address][line2]': billing.line2 || undefined,
    'payment_method_data[billing_details][address][city]': billing.city,
    'payment_method_data[billing_details][address][state]': billing.state,
    'payment_method_data[billing_details][address][postal_code]': billing.postalCode,
    'payment_method_data[billing_details][address][country]': billing.country,
    'payment_method_data[pasted_fields]': 'number',
    'payment_method_data[payment_user_agent]': paymentUserAgent(),
    'payment_method_data[time_on_page]': pageDwellMs(services.context),
    'payment_method_data[referrer]': CHAT + '/',
    'client_context[currency]': currency.toLowerCase(),
    // 绑卡走 SetupIntent，不是 deferred intent 的 subscription/payment。
    'client_context[mode]': 'setup',
    'client_context[payment_method_types][0]': 'card',
  };
  for (const [key, value] of Object.entries(paymentElementAttribution(services.context))) {
    fields[`client_attribution_metadata[${key}]`] = value;
    fields[`payment_method_data[client_attribution_metadata][${key}]`] = value;
  }
  return fields;
}

function paymentMethodFields(services: ExecutionServices, card: ReturnType<typeof parseCard>) {
  const billing = requireBilling(services);
  const email = services.context.billingEmailBinding?.email || billing.email;
  return {
    key: services.context.key,
    _stripe_version: STRIPE_VERSION,
    type: 'card',
    'card[number]': card.number,
    'card[exp_month]': card.month,
    'card[exp_year]': card.year,
    'card[cvc]': card.cvc,
    allow_redisplay: 'limited',
    'billing_details[name]': billing.name,
    'billing_details[email]': email || undefined,
    'billing_details[phone]':
      typeof billing.phone === 'string' ? billing.phone.trim() || undefined : undefined,
    'billing_details[address][line1]': billing.line1,
    'billing_details[address][line2]': billing.line2 || undefined,
    'billing_details[address][city]': billing.city,
    'billing_details[address][state]': billing.state,
    'billing_details[address][postal_code]': billing.postalCode,
    'billing_details[address][country]': billing.country,
  };
}

function setupResult(intent: any, setupIntentId: string) {
  const id = String(intent?.id ?? '');
  if (id && id !== setupIntentId) throw terminalUpgrade('绑卡确认响应不属于本单会话');
  const status = String(intent?.status ?? '').toLowerCase();
  if (status === 'requires_action')
    throw terminalUpgrade('银行卡保存需要客户验证，当前协议无法继续升级');
  if (status !== 'succeeded')
    throw terminalUpgrade('银行卡保存尚未成功' + (status ? '：' + status : ''));
  const paymentMethodId =
    typeof intent?.payment_method === 'string'
      ? intent.payment_method
      : intent?.payment_method?.id;
  if (typeof paymentMethodId !== 'string' || !PAYMENT_METHOD.test(paymentMethodId))
    throw terminalUpgrade('银行卡保存结果缺少付款方式标识');
  return paymentMethodId;
}

function isParameterRejection(error: unknown) {
  // Stripe 对 publishable key 的原始取号要求走官方 SDK 时，换 /v1/payment_methods 再试。
  if ((error as { code?: string })?.code === 'STRIPE_SDK_REQUIRED') return true;
  if (!(error instanceof UpstreamError) || error.status !== 400) return false;
  const text = String(
    error.data?.error?.message || error.data?.message || error.message || '',
  ).toLowerCase();
  return /parameter|confirmation_token|unknown|unrecognized|stripe sdk/.test(text);
}

/**
 * 只有"这条链路不存在 / 不认这个请求形状"才值得退回旧绑卡契约：
 * 404/405、400/422 的 unknown-parameter 类报错、Sentinel 流不可用。
 * 卡被拒、需要 3DS、网络错误都是业务结果，必须按失败上抛，不能换条路重来。
 */
function cardAddContractUnavailable(error: unknown) {
  // 签发适配器还不支持 add_card 流时退回旧契约：旧契约不需要 Sentinel。
  if (['SENTINEL_AUTH_INVALID', 'SENTINEL_AUTH_REQUIRED'].includes((error as { code?: string })?.code || ''))
    return true;
  if (!(error instanceof UpstreamError)) return false;
  if (error.status === 404 || error.status === 405) return true;
  if (![400, 422].includes(error.status)) return false;
  const text = String(
    error.data?.error?.message || error.data?.message || error.message || '',
  ).toLowerCase();
  return /unknown|unrecognized|unsupported|not supported|not found|no such|parameter/.test(text);
}

/**
 * 浏览器绑卡契约（up20x.har 的换绑抓包）：
 * Stripe 用卡资料开确认令牌 → ChatGPT 的 /payments/payment_method/confirm
 * 用 {account_id, confirmation_token_id, caller_surface} 直接把卡落成付款方式。
 * 比"建 SetupIntent + finalize + 设默认卡"少两次写请求，也不依赖订阅侧
 * setup 会话是否能落在同一账号上。
 */
async function confirmPaymentMethodWithToken(
  services: ExecutionServices,
  options: { accountId: string; card: ReturnType<typeof parseCard>; currency: string; runId: string },
) {
  const token = await services.stripe(
    '创建升级绑卡确认令牌',
    '/v1/confirmation_tokens',
    {
      ...cardConfirmationFields(services, options.card, options.currency),
      // 订阅续费要 off-session 复用这张卡；抓包里的令牌也是这个用途。
      setup_future_usage: 'off_session',
      return_url: CARD_ADD_RETURN_URL,
    },
    {
      idempotencyKey: idempotencyKey(
        options.runId,
        'upgrade-card-add',
        options.accountId,
        options.card.lastFour,
        options.card.month + '/' + options.card.year,
      ),
    },
  );
  const confirmationToken = typeof token?.id === 'string' ? token.id : '';
  if (!CONFIRMATION_TOKEN.test(confirmationToken)) return null;
  await services.requireSentinel('chatgpt_add_card');
  // Sentinel 授权会把阶段临时改成 sentinel_authorization；绑卡完成后回到卡准备阶段。
  services.setStage('card_preparation');
  const confirmed = await services.chat(
    '确认升级绑卡',
    '/backend-api/payments/payment_method/confirm',
    {
      account_id: options.accountId,
      confirmation_token_id: confirmationToken,
      caller_surface: CARD_ADD_SURFACE,
    },
  );
  if (!confirmed || typeof confirmed !== 'object') return null;
  const status = String(confirmed.status ?? '').toLowerCase();
  const paymentMethodId = String(confirmed.payment_method_id ?? '');
  if (status === 'succeeded' && PAYMENT_METHOD.test(paymentMethodId)) return paymentMethodId;
  // 没有状态字段说明是另一种形状的应答：交给旧契约再试一次。
  if (!status) return null;
  throw terminalUpgrade(
    '新增付款方式未成功：' +
      status +
      (confirmed.finalization_status ? '（' + String(confirmed.finalization_status) + '）' : ''),
  );
}

async function confirmSetup(
  services: ExecutionServices,
  setup: { setupIntentId: string; clientSecret: string; card: ReturnType<typeof parseCard>; currency: string; runId: string },
) {
  const key = services.context.key;
  let confirmationToken: string | undefined;
  try {
    const token = await services.stripe(
      '创建升级绑卡确认令牌',
      '/v1/confirmation_tokens',
      cardConfirmationFields(services, setup.card, setup.currency),
      {
        idempotencyKey: idempotencyKey(
          setup.runId,
          'upgrade-card',
          setup.setupIntentId,
          setup.card.lastFour,
          setup.card.month + '/' + setup.card.year,
        ),
      },
    );
    if (typeof token?.id === 'string' && /^ctoken_[A-Za-z0-9]+$/.test(token.id))
      confirmationToken = token.id;
    else
      await logSafely(services, {
        name: '升级绑卡确认令牌不可用 · 改用付款方式接口',
        category: 'event',
        status: 'pending',
        error: 'Stripe 未返回有效的 confirmation token',
      });
  } catch (error) {
    await logSafely(services, {
      name: '升级绑卡确认令牌不可用 · 改用付款方式接口',
      category: 'event',
      status: 'pending',
      error: redact((error as Error).message).slice(0, 240),
    });
  }
  if (confirmationToken) {
    try {
      const confirmed = await services.stripe(
        '确认升级绑卡会话',
        '/v1/setup_intents/' + encodeURIComponent(setup.setupIntentId) + '/confirm',
        {
          key,
          client_secret: setup.clientSecret,
          confirmation_token: confirmationToken,
          _stripe_version: STRIPE_VERSION,
        },
        {
          idempotencyKey: idempotencyKey(
            setup.runId,
            'upgrade-setup',
            setup.setupIntentId,
            confirmationToken,
          ),
        },
      );
      return setupResult(confirmed, setup.setupIntentId);
    } catch (error) {
      // 只有"接口不认这个参数"才值得换一条路；卡被拒或网络错误直接上抛。
      if (!isParameterRejection(error)) throw error;
      await logSafely(services, {
        name: '确认接口不接受绑卡令牌 · 改用付款方式接口',
        category: 'event',
        status: 'pending',
        error: redact((error as Error).message).slice(0, 240),
      });
    }
  }
  const paymentMethod = await services.stripe(
    '创建升级付款方式',
    '/v1/payment_methods',
    paymentMethodFields(services, setup.card),
    {
      idempotencyKey: idempotencyKey(
        setup.runId,
        'upgrade-payment-method',
        setup.setupIntentId,
        setup.card.lastFour,
        setup.card.month + '/' + setup.card.year,
      ),
    },
  );
  const paymentMethodId = typeof paymentMethod?.id === 'string' ? paymentMethod.id : '';
  if (!PAYMENT_METHOD.test(paymentMethodId))
    throw terminalUpgrade('创建付款方式未返回有效标识');
  const confirmed = await services.stripe(
    '确认升级绑卡会话',
    '/v1/setup_intents/' + encodeURIComponent(setup.setupIntentId) + '/confirm',
    {
      key,
      client_secret: setup.clientSecret,
      payment_method: paymentMethodId,
      _stripe_version: STRIPE_VERSION,
    },
    {
      idempotencyKey: idempotencyKey(
        setup.runId,
        'upgrade-setup',
        setup.setupIntentId,
        paymentMethodId,
      ),
    },
  );
  return setupResult(confirmed, setup.setupIntentId);
}

async function bindUpgradeCard(
  services: ExecutionServices,
  options: { accountId: string; card: any; state: UpgradeState },
) {
  try {
    const card = parseCard(options.card);
    const bootstrap = await services.chat(
      '读取绑卡公钥',
      '/backend-api/payments/stripe_client_bootstrap?account_id=' +
        encodeURIComponent(options.accountId),
    );
    const key =
      bootstrap?.publishable_key || bootstrap?.stripe_publishable_key || bootstrap?.key;
    if (typeof key !== 'string' || !PUBLISHABLE_KEY.test(key))
      throw terminalUpgrade('绑卡缺少可用的 Stripe 公钥');
    services.context.key = key;
    // 订阅侧可能跑在 Connect 账号上；有就带上，没有就按公钥所属账号直接请求。
    const stripeAccount =
      bootstrap?.stripe_account || bootstrap?.stripeAccount || bootstrap?.stripe?.account;
    if (
      typeof stripeAccount === 'string' &&
      /^acct_[A-Za-z0-9_]+$/.test(stripeAccount) &&
      !services.context.stripeAccount
    )
      services.context.stripeAccount = stripeAccount;
    // 设备标识要先于第一笔 Stripe 写请求登记，确认令牌才与本次出口一致。
    await issueStripeDevice(services);
    // 浏览器契约优先：确认令牌 + payment_method/confirm。后台没有这条链路
    // （404、不认参数、Sentinel 流不支持）时才退回 SetupIntent 绑卡。
    const added = await confirmPaymentMethodWithToken(services, {
      accountId: options.accountId,
      card,
      currency: options.state.currency,
      runId: services.assignment.run.id,
    }).catch((error: unknown) => {
      if (!cardAddContractUnavailable(error)) throw error;
      return null;
    });
    if (added) return { paymentMethodId: added, setupIntentId: undefined };
    await logSafely(services, {
      name: '新增付款方式契约不可用 · 退回绑卡会话',
      category: 'event',
      status: 'pending',
      response: { caller_surface: CARD_ADD_SURFACE },
    });
    const session = await services.chat('创建绑卡会话', '/backend-api/payments/payment_method', {
      account_id: options.accountId,
      caller_surface: 'consumer_billing_settings',
    });
    const clientSecret = String(session?.client_secret ?? '');
    if (!SETUP_SECRET.test(clientSecret)) throw terminalUpgrade('绑卡会话缺少有效确认参数');
    const setupIntentId = clientSecret.split('_secret_')[0];
    const paymentMethodId = await confirmSetup(services, {
      setupIntentId,
      clientSecret,
      card,
      currency: options.state.currency,
      runId: services.assignment.run.id,
    });
    const finalized = await services.chat(
      '确认已绑定的付款方式',
      '/backend-api/payments/payment_method/' + encodeURIComponent(paymentMethodId) + '/finalize',
      {
        account_id: options.accountId,
        setup_intent_id: setupIntentId,
        caller_surface: 'consumer_billing_settings',
      },
    );
    const canonical =
      typeof finalized?.canonical_payment_method_id === 'string' &&
      PAYMENT_METHOD.test(finalized.canonical_payment_method_id)
        ? finalized.canonical_payment_method_id
        : paymentMethodId;
    // 默认付款方式决定后续续费走哪张卡；没设成功就不发起升级，避免扣到旧卡。
    await services.chat('设为账号默认付款方式', '/backend-api/payments/payment_method/default', {
      account_id: options.accountId,
      payment_method_id: canonical,
    });
    return { paymentMethodId: canonical, setupIntentId };
  } finally {
    if (options.card) {
      options.card.number = '';
      options.card.cvc = '';
      options.card.expiry = '';
    }
  }
}

function updateBody(state: UpgradeState, extra: Record<string, unknown> = {}) {
  return {
    updated_plan: state.planName,
    payment_method_id: state.paymentMethodId,
    flow_id: state.attemptId,
    mutation_attempt_id: state.attemptId,
    ...extra,
  };
}

function updateStatus(payload: any) {
  const value = payload?.status;
  if (typeof value !== 'string' || !value.trim()) return undefined;
  return value.trim().toLowerCase();
}

function failureReason(payload: any, fallback: string) {
  const candidates = [
    payload?.payment_method_failure_reason,
    payload?.error?.message,
    payload?.detail?.message,
    payload?.message,
  ];
  const text = candidates.find((value) => typeof value === 'string' && value.trim());
  return redact(String(text || fallback)).slice(0, 240);
}

function declineCode(value: any, depth = 0): string | undefined {
  if (!value || typeof value !== 'object' || depth > 4) return;
  for (const code of [value.code, value.decline_code])
    if (typeof code === 'string' && DECLINE_CODES.has(code)) return code;
  for (const key of ['error', 'detail', 'payment_intent', 'last_payment_error', 'setup_intent']) {
    const found = declineCode(value[key], depth + 1);
    if (found) return found;
  }
}

function paymentFailure(error: unknown, fallback: string) {
  const data = error instanceof UpstreamError ? error.data : undefined;
  const code = declineCode(data) || declineCode({ error });
  const message = code
    ? fallback + '：' + code
    : fallback + '（' + redact((error as Error)?.message || '结果未知').slice(0, 160) + '）';
  return failureError(message, 'failed');
}

async function settleUpgrade(services: ExecutionServices, state: UpgradeState) {
  const confirmed = await pollUpgradeSubscription(services, {
    accountId: requireAccountId(services),
    baseline: state.baseline,
    targetPlanType: state.targetPlanType,
  });
  if (!confirmed)
    throw failureError('升级付款已提交，但订阅未确认生效，请核对原付款', 'pending');
  delete state.paymentDecline;
  state.confirmedAt = new Date().toISOString();
  services.context.upgrade = state;
  await services.success();
}

async function confirmUpgradeIntent(
  services: ExecutionServices,
  state: UpgradeState,
  secret: string,
) {
  const matched = INTENT_SECRET.exec(secret);
  if (!matched) throw terminalUpgrade('升级付款缺少有效验证参数');
  const intentId = matched[1];
  try {
    const confirmed = await services.stripe(
      '确认升级付款',
      '/v1/payment_intents/' + encodeURIComponent(intentId) + '/confirm',
      {
        key: services.context.key,
        client_secret: secret,
        payment_method: state.paymentMethodId,
        _stripe_version: STRIPE_VERSION,
      },
      {
        idempotencyKey: idempotencyKey(
          services.assignment.run.id,
          'upgrade-intent',
          intentId,
          state.paymentMethodId,
        ),
      },
    );
    if (String(confirmed?.status ?? '') !== 'succeeded')
      throw terminalUpgrade('升级付款验证尚未完成：' + String(confirmed?.status ?? '未知状态'));
  } catch (error) {
    if ((error as EngineError).retryable === false && !(error instanceof UpstreamError)) throw error;
    await logSafely(services, {
      name: '升级付款验证失败',
      category: 'event',
      status: 'failed',
      error: redact((error as Error).message).slice(0, 240),
    });
    throw paymentFailure(error, '升级付款验证失败');
  }
}

/**
 * 手动换绑升级的抓包（up20x.har）在提交 update 之前先 POST
 * /backend-api/subscriptions/renew {account_id}：控制台收尾会取消自动续费，
 * 账号处于"到期不续"时升级差价不会立即结算。这条只是开关，失败不阻断升级。
 */
async function ensureRenewal(services: ExecutionServices, accountId: string) {
  try {
    await services.chat('恢复订阅自动续费', '/backend-api/subscriptions/renew', {
      account_id: accountId,
    });
    return true;
  } catch (error) {
    throwIfExecutionAborted(services.signal);
    await logSafely(services, {
      name: '恢复订阅自动续费失败 · 继续提交升级',
      category: 'event',
      status: 'pending',
      error: redact((error as Error).message).slice(0, 240),
    });
    return false;
  }
}

async function submitUpgrade(
  services: ExecutionServices,
  options: { accountId: string; state: UpgradeState },
) {
  const { accountId, state } = options;
  await services.command('authorize', { action: UPGRADE_DISPATCH_ACTION });
  state.paymentRequestSent = true;
  services.context.upgrade = state;
  // 请求已授权：先落检查点，崩溃/回执丢失后重跑只能核对，不能重发。
  await services.checkpoint('upgrade_payment_dispatched');
  // 先恢复自动续费，再提交套餐变更——顺序与手动换绑抓包一致。
  await ensureRenewal(services, accountId);
  let update: any;
  try {
    update = await services.chat('提交套餐升级', '/backend-api/subscriptions/update', {
      account_id: accountId,
      ...updateBody(state),
    });
  } catch (error) {
    // 响应丢失时订阅可能已经生效：先只读核对一次，再决定是否待人工。
    const settled = await pollUpgradeSubscription(services, {
      accountId,
      baseline: state.baseline,
      targetPlanType: state.targetPlanType,
      attempts: 2,
      intervalMs: 2000,
    }).catch(() => undefined);
    if (settled) {
      state.confirmedAt = new Date().toISOString();
      services.context.upgrade = state;
      await services.success();
      return;
    }
    throw failureError(
      '升级请求已发出，但结果未确认（' +
        redact((error as Error).message).slice(0, 160) +
        '）',
      'pending',
    );
  }
  let status = updateStatus(update);
  if (status === 'setup_required') {
    const secret = String(update?.setup_intent_client_secret ?? '');
    if (!SETUP_SECRET.test(secret)) throw terminalUpgrade('升级保存验证信息缺失');
    const setupIntentId = secret.split('_secret_')[0];
    const confirmed = await services.stripe(
      '确认升级保存验证',
      '/v1/setup_intents/' + encodeURIComponent(setupIntentId) + '/confirm',
      {
        key: services.context.key,
        client_secret: secret,
        payment_method: state.paymentMethodId,
        _stripe_version: STRIPE_VERSION,
      },
      {
        idempotencyKey: idempotencyKey(
          services.assignment.run.id,
          'upgrade-update-setup',
          setupIntentId,
          state.paymentMethodId,
        ),
      },
    );
    if (String(confirmed?.status ?? '') !== 'succeeded')
      throw terminalUpgrade('升级保存验证尚未完成');
    // 同一次升级的续办：沿用同一 flow_id/mutation_attempt_id，补上 setup_intent_id。
    update = await services.chat('续办套餐升级', '/backend-api/subscriptions/update', {
      account_id: accountId,
      ...updateBody(state, { setup_intent_id: setupIntentId }),
    });
    status = updateStatus(update);
    if (status === 'setup_required')
      throw terminalUpgrade('升级需要重复保存验证，已停止自动重试');
  }
  if (status === 'requires_action') {
    const intent = update?.payment_intent && typeof update.payment_intent === 'object'
      ? update.payment_intent
      : undefined;
    const secret = String(intent?.client_secret ?? update?.client_secret ?? '');
    await confirmUpgradeIntent(services, state, secret);
    status = 'pending';
  }
  if (status === 'payment_method_failed' || status === 'failed') {
    const reason = failureReason(update, '商户拒绝了本次升级');
    state.paymentDecline = { attemptId: state.attemptId, status, observedAt: new Date().toISOString() };
    // If the checkpoint acknowledgement is lost, the finish still carries this same receipt.
    await services.checkpoint('upgrade_payment_declined').catch(() => throwIfExecutionAborted(services.signal));
    await logSafely(services, {
      name: '升级请求被商户拒绝',
      category: 'event',
      status: 'failed',
      response: { status },
      error: reason,
    });
    throw failureError('升级付款失败：' + reason, 'failed');
  }
  if (status !== undefined && !['succeeded', 'pending'].includes(status)) {
    await logSafely(services, {
      name: '升级返回未知状态',
      category: 'event',
      status: 'pending',
      response: { status },
    });
    throw failureError('升级返回未知状态：' + status + '，请核对原付款', 'pending');
  }
  await logSafely(services, {
    name: '升级请求已被接受',
    category: 'event',
    status: 'succeeded',
    response: { status: status ?? 'unknown', planName: state.planName, attemptId: state.attemptId },
  });
  await settleUpgrade(services, state);
}

/** preflight：升级单必须在账号有有效订阅、未欠费且方向严格递增时才继续。 */
export async function prepareUpgradePreflight(
  services: ExecutionServices,
  { requireCurrentSubscription = false } = {},
) {
  const target = requireUpgradeTarget(services);
  const { originalSubscription: entitlement = {}, upgradeBaseline, upgrade: prior } = services.context;
  if (entitlement.has_active_subscription !== true)
    throw terminalUpgrade('升级需要账号当前有有效付费订阅');
  if (entitlement.is_delinquent === true)
    throw terminalUpgrade('原账号订阅处于欠费状态，不能升级');
  const accountId = requireAccountId(services);
  const subscription = await readSubscription(services, accountId);
  // 已经生效的升级只差收尾：方向校验会把"当前已是目标套餐"当错误，所以先认已应用。
  if (prior?.baseline) {
    assertUpgradeBaseline(upgradeBaseline, prior.baseline);
    if (upgradeSubscriptionConfirmed(subscription, prior.baseline, target.planType)) return prior.baseline;
  }
  const requireCurrent = requireCurrentSubscription || !!upgradeBaseline;
  assertSubscriptionUpgradable(subscription, { requireActiveUntil: requireCurrent });
  const baseline = upgradeSource(
    subscription,
    requireCurrent ? undefined : entitlement,
    target.planType,
  );
  assertUpgradeBaseline(upgradeBaseline, baseline);
  return baseline;
}

export async function runUpgrade(services: ExecutionServices) {
  const target = requireUpgradeTarget(services);
  const accountId = requireAccountId(services);
  const { upgrade: prior, upgradeBaseline, originalSubscription: entitlement } = services.context;
  if (prior?.baseline) assertUpgradeBaseline(upgradeBaseline, prior.baseline);
  const decline = prior?.paymentDecline;
  const declined = prior?.paymentRequestSent && !prior.confirmedAt && prior.planName === target.planName &&
    decline?.attemptId === prior.attemptId &&
    (decline.status === 'failed' || decline.status === 'payment_method_failed') &&
    Number.isFinite(Date.parse(decline.observedAt));
  const subscription = await readSubscription(services, accountId).catch((error: unknown) => {
    throwIfExecutionAborted(services.signal);
    if (declined) throw failureError('升级付款失败：商户已拒绝本次升级', 'failed');
    throw error;
  });
  // 上一次执行（或本次执行的前半段）已经让订阅变成目标套餐：只核对、不再付款。
  if (prior?.baseline && upgradeSubscriptionConfirmed(subscription, prior.baseline, target.planType)) {
    services.context.upgrade = { ...prior, confirmedAt: new Date().toISOString() };
    delete services.context.upgrade.paymentDecline;
    await services.success();
    return;
  }
  if (declined) throw failureError('升级付款失败：商户已拒绝本次升级', 'failed');
  assertSubscriptionUpgradable(subscription, { requireActiveUntil: !!upgradeBaseline });
  const baseline = upgradeSource(subscription, upgradeBaseline ? undefined : entitlement, target.planType);
  assertUpgradeBaseline(upgradeBaseline, baseline);
  assertUpgradeBaseline(prior?.baseline, baseline);
  let state: UpgradeState;
  if (prior?.attemptId && prior.planName === target.planName) state = prior;
  else {
    const preview = await services.chat(
      '查询升级差价',
      '/backend-api/subscriptions/update/preview?' +
        new URLSearchParams({
          account_id: accountId,
          updated_plan: target.planName,
        }).toString(),
    );
    const quote = upgradeQuote(preview);
    state = {
      baseline,
      sourcePlanType: baseline.planType,
      targetPlan: target.plan,
      planName: target.planName,
      targetPlanType: target.planType,
      amountMinor: quote.amountMinor,
      currency: quote.currency,
      quotedAt: new Date().toISOString(),
      attemptId: randomUUID(),
    };
    services.context.upgrade = state;
    if (quote.amountMinor === 0)
      await logSafely(services, {
        name: '升级差价为 0 · 按官方报价继续',
        category: 'event',
        status: 'succeeded',
        response: { planName: target.planName, currency: quote.currency },
      });
    // 控制台凭这里的报价计算开卡额度，所以必须先落检查点再请求卡片。
    await services.checkpoint('upgrade_quote_ready');
  }
  // 已经发出过升级请求的任务只核对，不重发。
  if (state.paymentRequestSent) {
    await settleUpgrade(services, state);
    return;
  }
  // 绑卡结果只以付款方式为判据：走确认令牌契约时没有 SetupIntent。
  if (!state.paymentMethodId) {
    const card = await services.command('card');
    const bound = await bindUpgradeCard(services, { accountId, card, state });
    state.paymentMethodId = bound.paymentMethodId;
    if (bound.setupIntentId) state.setupIntentId = bound.setupIntentId;
    services.context.upgrade = state;
    await services.checkpoint('upgrade_payment_ready');
  }
  await submitUpgrade(services, { accountId, state });
}
