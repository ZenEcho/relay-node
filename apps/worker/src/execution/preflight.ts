import { isIPv6 } from 'node:net';
import { observeEgress } from '../../../../packages/runtime/src/egress.js';
import {
  countrySettings,
  describeEnvironment,
  paymentIssues,
} from '../../../../packages/runtime/src/environment-profile.js';
import { digest } from '../../../../packages/runtime/src/security.js';
import { throwIfExecutionAborted } from '../../../../packages/runtime/src/cancellation.js';
import { bindBillingEmail, selectBillingEmail } from '../../../../packages/rules/src/billing-email.js';
import { hasChatgptSessionCookie, verifySessionIdentity } from './credentials.js';
import { UpstreamError, accountCheckPath } from './http-utils.js';
import type { RuntimeContext } from '../../../../packages/contracts/src/execution.js';
import {
  tokenClaims,
  hasUsableAccessToken,
  accessTokenRemainingSeconds,
  rejectedSessionRefresh,
  stampLatestSession,
} from './session-refresh.js';
import type { ExecutionServices } from './services.js';
import { isCreditPaymentPlan, isUpgradePlan } from '../../../../packages/rules/src/plans.js';
import { bindCreditAccount } from './credit-checkout.js';
import { prepareUpgradePreflight, terminalUpgrade } from './upgrade.js';

const CHECKOUT_PATH = '/backend-api/payments/checkout';
// accessToken 有 10 天寿命，而 refresh token 是一次性轮换的：同一份登录只要还有
// 浏览器 / 插件 / CDK 在续期，谁后刷新谁赢，节点主动刷新只会把自己手上那份提前
// 作废（线上实证 2026-12-04 订单 4d64a8e2：订单提交前 31 秒别处刚续期，节点 37 秒
// 后的强制刷新被 RefreshAccessTokenError 顶掉，随后建单 401 token_revoked）。
// 因此只有令牌真的要到期时节点才续期；其余情况交给 401 token_expired 的反应式刷新。
const FORCED_REFRESH_MIN_REMAINING_SECONDS = 24 * 60 * 60;

async function saveCheckoutSession(services: ExecutionServices, session: any) {
  const { context } = services;
  context.session = { ...session, accessToken: session.accessToken || session.access_token };
  context.accountId ||= session.account?.id || session.account?.account_id;
  context.userId ||= session.user?.id;
  // 连同传输已更新的 Cookie 一起落盘，后续失败也能回传本单的新会话。
  stampLatestSession(context);
  await services.checkpoint(context.phase || 'subscription_check');
}

async function readCheckoutSession(services: ExecutionServices) {
  const { context, signal } = services;
  const accountId =
    context.accountId || context.session?.account?.id || context.session?.account?.account_id;
  const userId = context.userId || context.session?.user?.id;
  let session: any;
  try {
    session = await services.chat('读取登录 Session', '/api/auth/session', undefined, {
      'cache-control': 'no-cache',
    });
    throwIfExecutionAborted(signal);
    if (rejectedSessionRefresh(session) || !hasUsableAccessToken(session, 0)) return;
    if (
      session.expires != null &&
      (typeof session.expires !== 'string' || !(Date.parse(session.expires) > Date.now()))
    ) return;
    if ((accountId && !(session.account?.id || session.account?.account_id)) || (userId && !session.user?.id))
      return;
    verifySessionIdentity({ ...context, accountId, userId }, session);
  } catch {
    throwIfExecutionAborted(signal);
    return;
  }
  await saveCheckoutSession(services, session);
}

// 强制续期失败时保留当前会话，由后续受保护请求确认登录是否有效。
async function refreshCheckoutSession(services: ExecutionServices) {
  const context = services.context;
  const submittedSession = context.session;
  const submittedAccount =
    context.accountId || submittedSession?.account?.id || submittedSession?.account?.account_id;
  const submittedUser = context.userId || submittedSession?.user?.id;
  const { iat } = tokenClaims(submittedSession?.accessToken || submittedSession?.access_token);
  const query = new URLSearchParams({
    refresh: 'true',
    reason: 'token_expired',
    method: 'POST',
    path: CHECKOUT_PATH,
  });

  const fallback = async (reason: string) => {
    // 只固定会话内容，Cookie 保留服务端最新状态：传输层的 Cookie 罐已经按
    // Set-Cookie 轮换过，回滚 context 里的数组只会和实际发出的 Cookie 脱节，
    // 反让重试拿到被轮换掉的旧登录票据。
    //
    // 刷新被拒时 NextAuth 仍会返回"当前登录 Cookie 绑定的那枚 accessToken"，
    // 它比提交的快照更接近服务端事实。只要没过期且身份一致就留用，别把唯一
    // 还活着的令牌丢掉。
    let adopted = submittedSession;
    if (session && hasUsableAccessToken(session)) {
      try {
        verifySessionIdentity(
          { ...context, accountId: submittedAccount, userId: submittedUser },
          session,
        );
        adopted = { ...session, accessToken: session.accessToken || session.access_token };
      } catch {
        // 身份不符时以提交的会话为准，由后续受保护请求判定。
      }
    }
    context.session = adopted;
    await services.log({
      name: 'Session 强制刷新未成功',
      status: 'succeeded',
      category: 'event',
      response: {
        reason,
        accessTokenRemainingSeconds: accessTokenRemainingSeconds(context.session),
      },
    });
  };

  let session: any;
  try {
    session = await services.chat(
      '建单前强制刷新 Session',
      '/api/auth/session?' + query,
      undefined,
      {
        'cache-control': 'no-cache',
        ...(typeof iat === 'number' && Number.isFinite(iat)
          ? { 'x-openai-failed-access-token-iat': String(iat) }
          : {}),
      },
    );
  } catch (error) {
    throwIfExecutionAborted(services.signal);
    await fallback(String((error as Error)?.message || '刷新请求失败').slice(0, 200));
    return;
  }
  throwIfExecutionAborted(services.signal);

  // 只有"拿到一枚未过期、且属于本单原账号的令牌"才算刷新成功。
  const rejected = rejectedSessionRefresh(session);
  const accessToken = session?.accessToken || session?.access_token;
  const accountId = session?.account?.id || session?.account?.account_id;
  const userId = session?.user?.id;
  const { exp } = tokenClaims(accessToken);
  const expires = typeof session?.expires === 'string' ? Date.parse(session.expires) : Number.NaN;
  let failure = '';
  if (rejected) failure = '令牌刷新被拒绝：' + rejected;
  else if (!accessToken) failure = '刷新响应缺少 accessToken';
  else if (typeof exp === 'number' && Number.isFinite(exp) && exp <= Date.now() / 1000)
    failure = '刷新返回的 accessToken 已过期';
  else if (Number.isFinite(expires) && expires <= Date.now()) failure = '刷新返回的 Session 已过期';
  else if ((submittedAccount && !accountId) || (submittedUser && !userId))
    failure = '刷新后的 Session 缺少原账号或用户标识';
  else {
    try {
      verifySessionIdentity({ ...context, accountId: submittedAccount, userId: submittedUser }, session);
    } catch (error) {
      failure = (error as Error)?.message || '刷新后的 Session 与原订单身份不一致';
    }
  }
  if (failure) {
    await fallback(failure);
    return;
  }
  await saveCheckoutSession(services, session);
}

// 充值没有"查询原账号订阅"这一步：死会话会一路拖到建单写请求才暴露，Sentinel
// 授权已经用掉，错误还落在 checkout 上。建单前先做一次受保护的账号读取，把失败
// 提前到会话核验阶段，并顺手钉住本单 accountId。
async function verifyCreditSession(services: ExecutionServices) {
  const { context, assignment } = services;
  if (assignment.demo) return;
  const info = await services.chat(
    '建单前核验本单账号',
    accountCheckPath(context.environment.timezone),
  );
  const accounts = Object.values((info?.accounts || {}) as Record<string, any>);
  const expectedAccountId =
    context.accountId || context.session?.account?.id || context.session?.account?.account_id;
  const selected = expectedAccountId
    ? accounts.find((entry) => (entry?.account?.account_id || entry?.account?.id) === expectedAccountId)
    : accounts.length === 1
      ? accounts[0]
      : undefined;
  const accountId = selected?.account?.account_id || selected?.account?.id;
  if (!accountId) throw new Error('建单前核验未返回本单原账号');
  verifySessionIdentity(context, {
    accessToken: context.session?.accessToken,
    account: selected.account,
    user: info.user,
  });
  context.accountId ||= accountId;
  context.userId ||= info.user?.id;
}

export async function sampleExecutionEgress(services: ExecutionServices, required = false) {
  const { context, assignment } = services;
  const { environment } = context;
  const proxied = environment.networkMode === 'proxy' || !!environment.proxyUrl;
  const previousIPv6ProxyExit = proxied && isIPv6(context.exitIp || '');
  const simulated = assignment.demo === true;
  const request = {
    environmentId: environment.id,
    profile: environment.profile,
    executionMode: assignment.mode,
    requestedCountry: environment.country,
    networkMode: proxied ? 'proxy' : 'direct',
  };
  delete context.exitProbe;
  let result: Awaited<ReturnType<typeof observeEgress>>;
  const asProbe = (call: (input: any) => Promise<any>) => async (input: any) => {
    try {
      return await call(input);
    } catch (error) {
      if (!(error instanceof UpstreamError)) throw error;
      return { status: error.status, data: error.data, body: '' };
    }
  };
  try {
    result = await observeEgress(
      asProbe((input) =>
        services.request(proxied ? '检查本单代理出口' : '检查执行节点本机出口', input),
      ),
      services.probeRequest ? asProbe((input) => services.probeRequest!(input)) : undefined,
      { preferPrimary: proxied },
    );
  } catch (error) {
    throwIfExecutionAborted(services.signal);
    const failure = error as { code?: string; name?: string };
    if (failure?.code === 'EXECUTION_ABORTED' || failure?.name === 'AbortError') throw error;
    await services.log({
      name: '记录本单网络出口',
      status: 'failed',
      category: 'event',
      request,
      response: { observed: false, checkedAt: new Date().toISOString(), simulated },
      error: '无法确认本次执行的网络出口',
    });
    if (previousIPv6ProxyExit) context.proxyVerified = false;
    if (required || previousIPv6ProxyExit) throw error;
    return;
  }
  const previousFingerprint = context.exitFingerprint;
  context.exitIp = result.ip;
  context.exitCountry = result.country;
  context.exitFingerprint = digest(result.ip).slice(0, 12);
  context.exitProbe = { observedAt: new Date().toISOString(), source: result.source, simulated };
  const ipv6ProxyExit = proxied && isIPv6(result.ip);
  const verified = !proxied || (!ipv6ProxyExit && result.country === environment.country);
  if (required || previousIPv6ProxyExit || ipv6ProxyExit) context.proxyVerified = verified;
  await services.log({
    name: '记录本单网络出口',
    status: verified ? 'succeeded' : 'failed',
    category: 'event',
    request,
    response: {
      ...context.exitProbe,
      observed: true,
      exitFingerprint: context.exitFingerprint,
      country: result.country,
      requestedCountry: environment.country,
      verified,
      networkMode: request.networkMode,
      ...(ipv6ProxyExit ? { ipVersion: 6 } : {}),
      ...(previousFingerprint !== undefined
        ? { exitChanged: previousFingerprint !== context.exitFingerprint }
        : {}),
    },
  });
  if (ipv6ProxyExit)
    throw Object.assign(new Error('代理出口使用 IPv6，必须使用 IPv4 出口'), {
      code: 'PROXY_IPV6_EXIT',
    });
  if ((required || previousIPv6ProxyExit) && !verified)
    throw Object.assign(
      new Error(
        `代理出口国家与订单地区不匹配：期望 ${environment.country}，实际 ${result.country}`,
      ),
      { code: 'PROXY_COUNTRY_MISMATCH' },
    );
}

export async function preflightExecution(services: ExecutionServices) {
  // Once the original environment is verified, subsequent samples are diagnostic.
  const required = !services.context.proxyVerified;
  if (required) services.setStage('proxy_check');
  await sampleExecutionEgress(services, required);
  const refreshCandidate =
    services.assignment.paymentEnabled &&
    !services.assignment.demo &&
    !services.context.checkout &&
    hasChatgptSessionCookie(services.context.environment.cookies);
  let forceSessionRefresh = false;
  if (refreshCandidate) {
    services.setStage('subscription_check');
    await readCheckoutSession(services);
    const remainingSeconds = accessTokenRemainingSeconds(services.context.session);
    forceSessionRefresh =
      remainingSeconds === undefined || remainingSeconds <= FORCED_REFRESH_MIN_REMAINING_SECONDS;
    if (forceSessionRefresh) await refreshCheckoutSession(services);
    else
      await services.log({
        name: '建单前跳过强制刷新 · 令牌仍有效',
        status: 'succeeded',
        category: 'event',
        response: {
          accessTokenRemainingSeconds: remainingSeconds,
          thresholdSeconds: FORCED_REFRESH_MIN_REMAINING_SECONDS,
          message: '当前 accessToken 仍够用，跳过强制续期',
        },
      });
  } else if (
    !services.context.session?.accessToken ||
    (!services.context.billingEmailBinding &&
      selectBillingEmail('chatgpt', services.context.session).source !== 'session')
  ) {
    const refreshed = await services.chat('读取登录 Session', '/api/auth/session');
    verifySessionIdentity(services.context, refreshed);
    services.context.session = refreshed;
  }
  const { context, assignment } = services;
  const { run } = assignment;
  const { workflow } = run;
  const credits = isCreditPaymentPlan(workflow.plan);
  // 升级单必须拿着当前订阅做方向校验：不能因为"已有有效订阅"被新购守卫拦下。
  const upgrade = workflow.operation === 'upgrade';
  const canSelectUpgrade =
    !upgrade &&
    workflow.allowUpgrade === true &&
    isUpgradePlan(workflow.plan) &&
    assignment.mode === 'execute' &&
    !run.paymentSubmitted &&
    !Object.keys(run.dispatches || {}).length &&
    !context.checkout &&
    !context.checkoutResume &&
    !context.intent &&
    !context.paymentPage &&
    !context.upgrade &&
    !context.upgradeBaseline;
  if (credits) bindCreditAccount(context, assignment.demo);
  services.context.billing ||= services.assignment.billing ? { ...services.assignment.billing } : null;
  if (!services.context.billingEmailBinding) {
    const binding = bindBillingEmail(services.context, 'chatgpt', services.context.billing?.email);
    // This one-time checkpoint lets the controller validate the Session
    // identity and lock the selected email before merchant or Stripe writes.
    await services.checkpoint('billing_email_ready');
    if (binding.source !== 'session')
      await services.log({
        name: '确认本单账单邮箱',
        status: 'succeeded',
        category: 'event',
        response: {
          source: binding.source,
          message: binding.email
            ? 'Session 未返回有效邮箱，使用已配置的默认邮箱。'
            : 'Session 未返回有效邮箱且未设置默认邮箱，本单保留空邮箱。',
        },
      });
  } else bindBillingEmail(services.context, 'chatgpt');
  services.assignment.billing = services.context.billing || undefined;
  // 四层环境自检：账单国家/邮编/电话/姓名是否与出口国家、币种同源。一致时不
  // 记录，不一致时留下具体哪一层对不上——否则一次 400 只有一句 unusual activity。
  const settings = countrySettings(context.environment.country);
  const environmentIssues = paymentIssues(context.billing, settings);
  if (environmentIssues.length)
    await services.log({
      name: '账单与环境不一致',
      status: 'pending',
      category: 'event',
      response: {
        environment: describeEnvironment(context.environment),
        billing: context.billing
          ? {
              country: context.billing.country,
              postalCode: context.billing.postalCode,
              phone: context.billing.phone,
              state: context.billing.state,
            }
          : null,
        currency: settings.currency,
        issues: environmentIssues,
      },
      error: environmentIssues.join('；'),
    });
  if (credits) {
    // 受保护的账号读取排在 Sentinel 授权与建单之前：会话死在这里，而不是死在付款路径上。
    await verifyCreditSession(services);
    return false;
  }
  if (
    upgrade ||
    canSelectUpgrade ||
    forceSessionRefresh ||
    !context.originalSubscription ||
    (!context.checkout && context.originalSubscription.is_delinquent === true)
  ) {
    services.setStage('subscription_check');
    const info = await services.chat(
      '查询原账号订阅',
      accountCheckPath(context.environment.timezone),
    );
    const accounts = Object.values(info.accounts || {}) as any[];
    const accessToken = context.session?.accessToken || context.session?.access_token;
    const accountClaim = canSelectUpgrade
      ? tokenClaims(accessToken)['https://api.openai.com/auth']?.chatgpt_account_id
      : undefined;
    const expectedAccountId =
      context.accountId || context.session?.account?.id || context.session?.account?.account_id ||
      (typeof accountClaim === 'string' ? accountClaim : undefined);
    const selected = expectedAccountId
      ? accounts.find((a) => (a.account?.account_id || a.account?.id) === expectedAccountId)
      : info.accounts?.default || accounts[0];
    const accountId = selected?.account?.account_id || selected?.account?.id;
    if (!accountId) throw new Error('订阅查询未返回原账号');
    const entitlement = selected.entitlement || {};
    const selectingUpgrade =
      canSelectUpgrade && entitlement.has_active_subscription === true && entitlement.is_delinquent !== true;
    if (selectingUpgrade && (!expectedAccountId || (accountClaim && accountClaim !== accountId)))
      throw terminalUpgrade('无法确认升级所需的原账号');
    if (forceSessionRefresh || entitlement.is_delinquent === true || selectingUpgrade)
      verifySessionIdentity(
        selectingUpgrade
          ? { ...context, accountId: expectedAccountId, userId: context.userId || context.session?.user?.id }
          : context,
        { accessToken, account: selected.account, user: info.user },
      );
    if (
      entitlement.has_active_subscription && entitlement.is_delinquent === true &&
      !expectedAccountId && accounts.length !== 1
    )
      throw new Error('无法确认需要取消续费的原账号');
    context.accountId = accountId;
    context.userId ||= info.user?.id;
    context.originalSubscription = entitlement;
    delete context.preCheckoutRenewalCancelled;
    if (selectingUpgrade) {
      const baseline = await prepareUpgradePreflight(services, { requireCurrentSubscription: true });
      const result = await services.command('select-upgrade', { context, baseline });
      if (result?.ok !== true) throw terminalUpgrade('控制台未确认本单转为升级');
      context.upgradeBaseline = baseline;
      workflow.operation = 'upgrade';
      services.setStage('subscription_ready');
      return false;
    }
  }
  if (upgrade) {
    // 升级由节点只读当前订阅并校验档位方向；不取消续费，也不发起新购。
    await prepareUpgradePreflight(services);
    await services.checkpoint('subscription_ready');
    return false;
  }
  if (!originalSubscriptionAllowsCheckout(context)) {
    if (
      context.originalSubscription?.has_active_subscription === true &&
      context.originalSubscription.is_delinquent === true &&
      !context.checkout && assignment.paymentEnabled
    )
      return true;
    throw new Error('账号已有有效订阅，请先核对套餐，执行器未发起新付款');
  }
  await services.checkpoint('subscription_ready');
  return false;
}

export function originalSubscriptionAllowsCheckout(context: RuntimeContext) {
  return !context.originalSubscription?.has_active_subscription || (
    context.originalSubscription.has_active_subscription === true &&
    context.originalSubscription.is_delinquent === true &&
    context.preCheckoutRenewalCancelled === true
  );
}
