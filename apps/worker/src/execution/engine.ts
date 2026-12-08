import {
  hostedPublishableKey,
  assertHostedCreditQuote,
  readHostedPage,
  referenceHostedKey,
  prepareHostedCheckout,
  submitHostedCheckout,
} from './hosted-checkout.js';
import type { SentinelFlow, SentinelAuthorizer } from '../../../../packages/contracts/src/sentinel.js';
import type { ExecutionServices } from './services.js';
import { originalSubscriptionAllowsCheckout, preflightExecution, sampleExecutionEgress } from './preflight.js';
import { cancelSubscriptionRenewal } from './subscription-renewal.js';
import { egressProbeUrls } from '../../../../packages/runtime/src/egress.js';
import { reconcilePayment } from './reconcile.js';
import { acknowledgeVerification } from './verification-receipt.js';
import { handlePaymentIntent } from './payment-intent.js';
import { paymentIntentFromResponse } from './intent-binding.js';
import {
  adoptCheckoutMode,
  checkoutModeFromId,
  isCheckoutModeRejection,
  modeFallbackBlocked,
  type CheckoutMode,
} from './checkout-mode.js';
import { cleanupExecution } from './cleanup.js';
import { runUpgrade } from './upgrade.js';
import { UpstreamError, form } from './http-utils.js';
import { stripeIntegrationError } from './stripe-response.js';
import { trace, auditError, auditRequest, type AuditEntry } from '../../../../packages/runtime/src/audit.js';
import { retryAfterMs } from '../../../../packages/rules/src/http.js';
import { bindStripeCheckoutConfiguration } from './stripe-configuration.js';
import { randomUUID } from 'node:crypto';
import type { Assignment, Control } from '../runtime/controller.js';
import {
  NativeTransportError,
  type Transport,
  type HttpInput,
  type TransportRequestOptions,
  type TransportAttempt,
} from '../transport/native.js';
import { loadCredential, verifySessionIdentity } from './credentials.js';
import {
  hasUsableAccessToken,
  isExpiredAccessToken,
  refreshExpiredAccessToken,
  sessionRefreshFailure,
  tokenClaims,
} from './session-refresh.js';
import { creditQuantity, isCreditPaymentPlan, paymentPlan } from '../../../../packages/rules/src/plans.js';
import {
  assertCreditCheckout,
  assertCreditIntentQuote,
  bindCreditAccount,
  creditCheckoutCurrency,
  creditConfirmationFields,
  creditReturnUrl,
  recordCreditDecline,
} from './credit-checkout.js';
import { billingPostalCodeOptional } from '../../../../packages/rules/src/billing.js';
import { issueStripeDevice } from './stripe-device.js';
import {
  idempotencyKey,
  pageDwellMs,
  paymentElementAttribution,
  paymentUserAgent,
  stripeDeviceIds,
  stripeHeaders,
  STRIPE_VERSION,
} from './stripe-client.js';
import { authorizeSentinel, consumeSentinel, type SentinelGrant } from './sentinel.js';
import type { Billing, RuntimeContext } from '../../../../packages/contracts/src/execution.js';
import type { StripeTokenProvider } from '../../../../packages/contracts/src/stripe.js';
import {
  executionOperation,
  throwIfExecutionAborted,
} from '../../../../packages/runtime/src/cancellation.js';
import {
  transportAttempt,
  transportAttempts,
  transportDiagnostic,
} from '../../../../packages/runtime/src/transport-diagnostics.js';
const CHAT = 'https://chatgpt.com',
  STRIPE = 'https://api.stripe.com';
// Exit probes are diagnostics; a dead endpoint must not burn the order's time.
const EGRESS_PROBE_BUDGET_MS = 6000;
const EGRESS_PROBE_RETRY_DELAYS = [500, 1000] as const;
const sentinelWrites: Record<string, SentinelFlow> = {
  '/backend-api/payments/checkout': 'chatgpt_checkout',
  '/backend-api/payments/checkout/taxes': 'chatgpt_checkout',
  '/backend-api/payments/checkout/confirm': 'checkout_session_approval',
  '/backend-api/payments/checkout/approve': 'checkout_session_approval',
  // 升级绑卡走账单页的"添加付款方式"写入，抓包里它带 chatgpt_add_card 的令牌。
  '/backend-api/payments/payment_method/confirm': 'chatgpt_add_card',
};
// The merchant checkout API is a web-client contract, and the live captures in
// docs/captures/ draw the line inside it: the create POST is a plain JSON call
// (accept json, cache-control/pragma, the view telemetry, no frontend markers,
// no device or account headers), while every read around it — the session GET,
// accounts/check, the pricing config — carries the constant markers
//   originator: Codex Browser · x-openai-web-frontend: codex_webview
//   x-openai-codex-window-type: browser · x-openai-checkout-source
//   x-openai-rate-limit-join-workspace: 1 · x-openai-rejoin-pro-cta: 1
// plus both device headers and the account id. Those markers are constants, not
// state: the captures entered from a plain pricing CTA and still sent the
// rate-limit and rejoin markers. The paths below are exactly the routes the
// captures replay.
function webCheckoutPath(pathname: string) {
  return (
    pathname === '/backend-api/payments/checkout' ||
    pathname.startsWith('/backend-api/payments/checkout/') ||
    pathname === '/backend-api/payments/checkout_session'
  );
}
// The capture records this marker on the checkout view's own writes (taxes,
// update_tax_id and confirm), never on the create call or the session read.
const checkoutViewWrites = new Set([
  '/backend-api/payments/checkout/taxes',
  '/backend-api/payments/checkout/update_tax_id',
  '/backend-api/payments/checkout/confirm',
  '/backend-api/payments/checkout/approve',
]);
// oai-telemetry rides the create as the pre-paint stub. The reference create
// (docs/captures/create-reference-20261205.json, the request that returns 200)
// sends exactly `[1,null]`, so that is what we send: a rendered-looking sample
// sequence is the invention, not the stub.
const OAI_TELEMETRY = '[1,null]';
// The pricing CTA the reference came from. The merchant echoes it back in the
// checkout view and in cancel_url, so both strings are part of what makes the
// create look like a browser that walked in from the pricing modal.
const PRICING_REFERER =
  CHAT + '/?cta_tab=personal&highlight_plan=plus&promo_campaign=plus-1-month-free';
const CUSTOM_CANCEL_URL =
  CHAT +
  '/?cta_tab=personal&highlight_plan=plus&codex_upgrade_location=sidebar+profile&promo_campaign=plus-1-month-free#pricing';
const telemetryWrites = new Set([
  '/backend-api/payments/checkout',
  '/backend-api/payments/checkout/confirm',
  '/backend-api/payments/checkout/approve',
]);
// The capture's create call carries the main proof only; the confirm call
// carries both proofs. Replaying the create call with an observer token the web
// client never sends is a gratuitous divergence from the contract.
const mainProofOnly = new Set(['/backend-api/payments/checkout']);
// Stripe Elements records the shopper's "save my card" choice inside the
// confirmation token: the Payment Element mints allow_redisplay 'always' when
// the box is ticked and 'limited' when it is not. The merchant then validates
// the confirm call's save choice against that token and answers
// 400 "Card save choice does not match confirmation token" when the two
// disagree, so token minting and the confirm body have to read one value.
const CARD_ALLOW_REDISPLAY: 'limited' | 'always' = 'limited';
/** Saving is only offered for a token the shopper let us keep. */
function savesCardForReuse(amountTotal: number | undefined) {
  return CARD_ALLOW_REDISPLAY === 'always' && (amountTotal ?? 0) > 0;
}
/** An authorization blip is retried; an explicit refusal or abort is not. */
function retryableAuthorize(error: unknown) {
  const e = error as {
    code?: string;
    status?: number;
    statusCode?: number;
    httpResponse?: { status?: number };
  };
  if (e?.code === 'EXECUTION_ABORTED') return false;
  const status = e?.status || e?.statusCode || e?.httpResponse?.status || 0;
  return status === 0 || status === 429 || status >= 500;
}
// Upstream errors come in several shapes; `detail` is usually an object, so
// interpolating it directly logged "HTTP 401：[object Object]" and hid the fact
// that the account's access token was gone.
function upstreamMessage(data: any, fallback: string) {
  const detail = data?.detail;
  const candidates = [
    data?.error?.message,
    typeof detail === 'string' ? detail : undefined,
    detail?.message,
    data?.message,
  ];
  return candidates.find((value) => typeof value === 'string' && value.trim()) || fallback;
}

function rejectedChatAccessToken(output: { status: number; data?: any }) {
  if (output.status !== 401) return;
  if ([output.data?.error?.code, output.data?.detail?.code].includes('token_revoked'))
    return 'token_revoked';
  if (/\bcould not parse your authentication token\.\s*please try signing in again\b/i.test(
    upstreamMessage(output.data, ''),
  ))
    return 'unauthorized_unknown';
}

// A guard that no retry can satisfy: report it once with retryable=false so the
// console stops the order instead of replaying the same checkout.
function terminal(message: string) {
  const error = new Error(message);
  (error as any).retryable = false;
  return error;
}

export class ProtocolEngine {
  // 上游连"用 Cookie 当前令牌重试"都拒绝时，说明这枚 Bearer 不能被替换；此后
  // 本次运行余下的请求直接按浏览器登录态只带 Cookie。
  private cookieOnlyAuth = false;
  private context: RuntimeContext;
  private stage = 'preflight';
  private paid = false;
  private accessTokenRefreshAttempted = false;
  constructor(
    private assignment: Assignment,
    private control: Control,
    private transport: Transport,
    private sentinelAuthorizer?: SentinelAuthorizer,
    private stripeTokenProvider?: StripeTokenProvider,
    private browserCleanupChat?: ExecutionServices['cleanupChat'],
    private probeTransport?: () => Transport,
  ) {
    this.context = assignment.context;
    this.stage = assignment.mode === 'reconcile'
      ? 'stripe_result'
      : assignment.mode === 'cleanup'
        ? 'post_payment'
        : this.context.phase || 'preflight';
  }
  private get services(): ExecutionServices {
    return {
      assignment: this.assignment,
      signal: this.control.signal,
      context: this.context,
      log: this.log,
      ...(this.probeTransport ? { probeRequest: this.probeRequest.bind(this) } : {}),
      command: this.command.bind(this),
      setStage: this.setStage.bind(this),
      checkpoint: this.checkpoint.bind(this),
      request: this.request.bind(this),
      chat: this.chat.bind(this),
      cleanupChat: this.browserCleanupChat
        ? (name, path, body, headers) => {
            const request = auditRequest({
              method: body ? 'POST' : 'GET', url: CHAT + path,
              body: body ? JSON.stringify(body) : undefined,
              transport: 'browser',
            });
            return trace(this.log, name, request, async (capture) => {
              await this.assertActive();
              let observed = false;
              const data = await executionOperation(this.control.signal, () =>
                this.browserCleanupChat!(name, path, body, headers, (exchange) => {
                  observed = true;
                  Object.assign(request, auditRequest(exchange.request));
                  capture(exchange.networkFailure
                    ? { received: false, reason: '未收到响应' }
                    : { status: exchange.status, headers: exchange.headers, body: exchange.data ?? exchange.body, ...(exchange.partial ? { partial: true } : {}) }, exchange.status);
                }),
              );
              if (!observed) capture(data);
              return data;
            }, 'http');
          }
        : undefined,
      stripe: this.stripe.bind(this),
      requireSentinel: this.requireSentinel.bind(this),
      acknowledgeVerification: this.acknowledgeVerification.bind(this),
      handleIntent: this.handleIntent.bind(this),
      park: this.park.bind(this),
      success: this.success.bind(this),
    };
  }
  private async checkpoint(stage: string) {
    throwIfExecutionAborted(this.control.signal);
    this.setStage(stage);
    // The console audits committed checkpoints. Keep the order path free of a second copy.
    await executionOperation(this.control.signal, () =>
      this.control.request('checkpoint', { context: this.context, stage }),
    );
  }
  private setStage(stage: string) {
    this.stage = stage;
    this.context.phase = stage;
  }
  private log = async (step: AuditEntry) => {
    if (this.control.signal?.aborted) return;
    // Receipts stay buffered until the run leaves this machine, so stamp the
    // real event time here: the console orders the timeline by it, not by upload.
    const at = step.startedAt || new Date().toISOString();
    await executionOperation(this.control.signal, () =>
      this.control.request('step', {
        step: {
          ...step,
          startedAt: at,
          ...(step.completedAt || step.status === 'running' ? {} : { completedAt: at }),
          request: { stage: this.stage, ...(step.request as object) },
          source: 'worker',
        },
      }),
    );
  };
  private async command(action: string, body: any = {}): Promise<any> {
    throwIfExecutionAborted(this.control.signal);
    if (action === 'step') return this.control.request(action, body);
    const names: Record<string, string> = {
      card: '请求付款卡片',
      authorize: '请求付款派发授权',
      'select-upgrade': '确认升级执行路径',
      verification: '客户验证协调',
      finish: '提交执行结果',
    };
    const send = () =>
      trace(
        this.log,
        names[action] || action,
        {
          method: 'POST',
          path: `/api/worker/runs/${this.assignment.run.id}/${action}`,
          action,
          ...(action === 'select-upgrade' ? {} : body),
        },
        async (capture) => {
          const result = await executionOperation(this.control.signal, () =>
            this.control.request(action, body),
          );
          if (action === 'authorize' && ['merchant_confirm', 'merchant_approve', 'stripe_confirm', 'registration', 'stripe_subscription_update'].includes(body.action)) {
            this.assignment.run.dispatches[body.action] ||= new Date().toISOString();
            if (body.action !== 'registration') this.assignment.run.paymentSubmitted = true;
          }
          capture(result);
          return result;
        },
      );
    // The console records a dispatch before answering, so replaying authorize is
    // safe. A single CDK/console blip must not abandon an already-created intent.
    if (action !== 'authorize') return send();
    for (let attempt = 1; ; attempt++) {
      try {
        return await send();
      } catch (error) {
        if (attempt >= 3 || !retryableAuthorize(error) || this.control.signal?.aborted) throw error;
        await new Promise((resolve) => setTimeout(resolve, attempt === 1 ? 1000 : 3000));
        throwIfExecutionAborted(this.control.signal);
      }
    }
  }
  private request(name: string, input: HttpInput, grant?: SentinelGrant) {
    return this.requestOn(this.transport, name, input, grant);
  }
  /**
   * 重新登录/换环境登录后，OpenAI 会立刻吊销旧 accessToken，而登录 Cookie 里已经
   * 换成新的一枚；提交上来的 Session 快照往往还停在旧值。按浏览器的方式把 Cookie
   * 当前绑定的 token 取回来，账号或用户对不上就不用。
   */
  private async renewRejectedToken(header: string): Promise<
    { token: string; submittedIat?: number; currentIat?: number } | undefined
  > {
    const stale = header.replace(/^Bearer\s+/i, '');
    try {
      const session = await this.chat(
        '重读登录 Session · 取当前 accessToken',
        '/api/auth/session',
        undefined,
        { 'cache-control': 'no-cache' },
      );
      const token = session?.accessToken || session?.access_token;
      if (!token || token === stale || !hasUsableAccessToken(session)) return undefined;
      verifySessionIdentity(this.context, session);
      this.context.session = { ...session, accessToken: token };
      // 两个签发时间都不敏感，但能一眼看出"提交的令牌比 Cookie 的旧多少"，
      // 是排查 token_revoked 的关键证据。
      return {
        token,
        submittedIat: tokenClaims(stale).iat,
        currentIat: tokenClaims(token).iat,
      };
    } catch {
      return undefined;
    }
  }
  /** Secondary exit probe: its own short-lived transport keeps the task's queue free. */
  private async probeRequest(input: HttpInput) {
    const factory = this.probeTransport;
    if (!factory) throw new Error('缺少并发出口探测传输');
    const transport = factory();
    try {
      await transport.initialize(this.context.environment, this.control.signal);
      return await this.requestOn(transport, '检查备用出口', input);
    } finally {
      transport.close();
    }
  }
  private async requestOn(
    transport: Transport,
    name: string,
    input: HttpInput,
    grant?: SentinelGrant,
  ) {
    throwIfExecutionAborted(this.control.signal);
    const environment = this.context.environment;
    const egressProbe = input.url === egressProbeUrls.primary || input.url === egressProbeUrls.fallback;
    return trace(
      this.log,
      name,
      auditRequest({
        ...input,
        ...(grant ? { grantId: grant.id, flow: grant.flow } : {}),
        headers: { ...environment.headers, ...input.headers },
        environmentId: environment.id,
        checkoutMode: this.context.checkoutMode || this.assignment.run.workflow?.checkoutMode || 'custom',
        profile: environment.profile,
        country: environment.country,
        ...(this.context.exitProbe
          ? {
              exitProbe: this.context.exitProbe,
              exitFingerprint: this.context.exitFingerprint,
              exitCountry: this.context.exitCountry,
            }
          : {}),
        networkMode: environment.networkMode || (environment.proxyUrl ? 'proxy' : 'direct'),
        proxyUrl: environment.proxyUrl,
        cookieNames: environment.cookies.map((cookie) => cookie.name),
      }),
      async (capture) => {
        await this.assertActive();
        const { origin, pathname } = new URL(input.url);
        const backoff = this.context.retryAfterByOrigin?.[origin];
        if (backoff && backoff > Date.now())
          throw new UpstreamError('上游仍在退避期限内，只保留原付款', 429, null);
        // The controller/audit round trip may outlive or invalidate a grant.
        grant?.assertValid();
        const options: TransportRequestOptions = {
          // An exit probe is diagnostic: its Set-Cookie must never rewrite the
          // order's jar, and the losing probe can still be in flight after the
          // first confirmed exit (it settles at any later time).
          updateCookies: !egressProbe,
          ...(egressProbe
            ? {
                retryBudgetMs: EGRESS_PROBE_BUDGET_MS,
                retryDelaysMs: EGRESS_PROBE_RETRY_DELAYS,
              }
            : {}),
          onAttempt: async (attempt: TransportAttempt) => {
            const event = transportAttempt(attempt);
            if (!event) return;
            await this.log({
              traceId: event.attemptId,
              name: '原生 HTTP 传输尝试',
              category: 'http',
              status:
                event.outcome === 'running'
                  ? 'running'
                  : event.outcome === 'succeeded' && (!event.httpStatus || event.httpStatus < 400)
                    ? 'succeeded'
                    : 'failed',
              startedAt: event.startedAt,
              ...(event.completedAt
                ? {
                    completedAt: event.completedAt,
                    durationMs: event.elapsedMs,
                  }
                : {}),
              request: {
                requestId: event.requestId,
                attempt: event.attempt,
                method: event.method,
                targetHost: event.targetHost,
              },
              response: event,
              httpStatus: event.httpStatus,
              ...(event.errorCode
                ? {
                    error: event.errorCode,
                    errorDetail: {
                      code: event.errorCode,
                      transportDiagnostic: event.diagnostic,
                      retryStopReason: event.retryStopReason,
                    },
                  }
                : {}),
            });
            if (event.outcome === 'running') {
              // The first attempt was checked immediately before transport dispatch.
              // A retry needs a fresh check after its backoff.
              if (event.attempt > 1) await this.assertActive();
              grant?.assertValid();
            }
          },
        };
        let output = await executionOperation(this.control.signal, () =>
          transport.request(input, options),
        );
        // 先尝试登录 Cookie 当前的令牌。无法解析的令牌只重试读取请求，写请求仍沿用
        // token_revoked 的认证中间件拒绝语义。
        const rejection = origin === CHAT && pathname.startsWith('/backend-api/')
          ? rejectedChatAccessToken(output)
          : undefined;
        let terminalAuthRejection = rejection;
        if (
          rejection && input.headers?.authorization &&
          (rejection === 'token_revoked' || input.method === 'GET')
        ) {
          const credentialLabel = rejection === 'token_revoked' ? 'accessToken 已吊销' : 'accessToken 无法解析';
          const replay = async (
            headers: Record<string, string>,
            name: string,
            message: string,
            evidence: Record<string, unknown> = {},
          ) => {
            await this.assertActive();
            grant?.assertValid();
            await this.log({
              name,
              category: 'event',
              status: 'succeeded',
              request: { method: input.method, path: pathname },
              response: {
                code: rejection,
                auth: headers.authorization ? 'bearer' : 'cookie',
                message,
                ...evidence,
              },
            });
            return executionOperation(this.control.signal, () =>
              transport.request({ ...input, headers }, options),
            );
          };
          const renewed = await this.renewRejectedToken(input.headers.authorization);
          if (renewed) {
            output = await replay(
              { ...input.headers, authorization: 'Bearer ' + renewed.token },
              credentialLabel + ' · 改用 Session 当前令牌重试',
              '改用登录 Cookie 当前的 accessToken 重放同一请求',
              {
                ...(renewed.submittedIat ? { submittedIat: renewed.submittedIat } : {}),
                ...(renewed.currentIat ? { currentIat: renewed.currentIat } : {}),
              },
            );
            terminalAuthRejection = rejectedChatAccessToken(output);
          }
          // 带 Sentinel 的写请求需要 Bearer，已经确认令牌无效时不发纯 Cookie 请求。
          if (terminalAuthRejection && !grant) {
            const cookieOnly = { ...input.headers };
            delete cookieOnly.authorization;
            output = await replay(
              cookieOnly,
              credentialLabel + ' · 改用纯 Cookie 重试',
              '取不到可用的 accessToken，按浏览器登录态只带 Cookie 重放同一请求',
            );
            if (output.status !== 401) {
              // 账号检查可能以 HTTP 200 返回匿名访客帐号。
              const succeeded = output.status >= 200 && output.status < 300;
              const accounts = output.data?.accounts;
              const anonymousAccountCheck = succeeded && pathname.startsWith('/backend-api/accounts/check/') &&
                accounts?.default?.account?.plan_type === 'guest' && !Object.values(accounts).some(
                  (entry: any) => entry?.account?.account_id || entry?.account?.id,
                );
              if (!anonymousAccountCheck) {
                terminalAuthRejection = undefined;
                if (succeeded) this.cookieOnlyAuth = true;
              }
            }
          }
        }
        throwIfExecutionAborted(this.control.signal);
        const integrationFailure = origin === STRIPE ? stripeIntegrationError(pathname, input.method, output) : undefined;
        capture(
          {
            status: output.status,
            ...(egressProbe
              ? {}
              : integrationFailure
                ? { stripe: integrationFailure.response }
                : { headers: output.headers, body: output.data ?? output.body }),
            diagnostic: transportDiagnostic(output.diagnostic),
            transportAttempts: transportAttempts(output.transportAttempts),
          },
          output.status,
        );
        const header = (name: string) =>
          Object.entries(output.headers).find(([key]) => key.toLowerCase() === name)?.[1]?.[0];
        const retryHeader = header('retry-after');
        const delay = retryAfterMs(retryHeader);
        if (!egressProbe && output.status >= 400 && delay) {
          this.context.retryAfterByOrigin ||= {};
          this.context.retryAfterByOrigin[origin] = Date.now() + delay;
          this.context.retryAfterAt = Math.max(
            ...(Object.values(this.context.retryAfterByOrigin) as number[]),
          );
        }
        if (integrationFailure) throw integrationFailure;
        if (terminalAuthRejection)
          throw sessionRefreshFailure(terminalAuthRejection + '，无法恢复本单登录凭证');
        if (output.status < 200 || output.status >= 300) {
          const message = egressProbe ? name : upstreamMessage(output.data, name);
          const failure = new UpstreamError(`HTTP ${output.status}：${message}`, output.status, output.data);
          // Stripe states whether the identical request may be replayed. Treat
          // an explicit false as final (a retry would spend another card), and
          // an explicit true as permission to let the console schedule one.
          const replay = header('stripe-should-retry');
          if (replay === 'false') failure.retryable = false;
          else if (replay === 'true') failure.retryable = true;
          throw failure;
        }
        return output;
      },
      'http',
    );
  }
  private headers(path: string): Record<string, string> {
    const c = this.context;
    // Accounts and pricing reads that the checkout flow performs: the capture
    // shows the same web-client marker set the checkout writes carry.
    const checkoutRead =
      path.startsWith('/backend-api/accounts/check/') ||
      path.startsWith('/backend-api/checkout_pricing_config/configs/');
    return {
      accept: checkoutRead ? '*/*' : 'application/json',
      'content-type': 'application/json',
      origin: CHAT,
      referer: c.checkout
        ? CHAT + '/checkout/' + (c.checkout.processor_entity || 'openai_llc') + '/' + c.checkout.id
        : CHAT + '/',
      'oai-device-id': c.environment.deviceId,
      ...(checkoutRead
        ? // The capture's pre-checkout reads carry the web client's constant
          // markers and the second device header; they send no oai-session-id
          // and no x-openai-target-* pair (only /api/auth/session does).
          {
            'oai-did': c.environment.deviceId,
            originator: 'Codex Browser',
            priority: 'u=1, i',
            'x-openai-codex-window-type': 'browser',
            'x-openai-rate-limit-join-workspace': '1',
            'x-openai-rejoin-pro-cta': '1',
            'x-openai-web-frontend': 'codex_webview',
          }
        : {
            'oai-session-id': c.environment.id,
            'x-openai-target-path': path.split('?')[0],
            'x-openai-target-route': path.startsWith('/backend-api/accounts/check/')
              ? '/backend-api/accounts/check/{version}'
              : path.split('?')[0],
          }),
      // 语言头必须与浏览器语言同源：oai-language 说 en-US 而 Accept-Language
      // 是 ja-JP 的请求，是风控能直接读到的自相矛盾。
      'oai-language': c.environment.locale || 'en-US',
      'sec-fetch-site': 'same-origin',
      'sec-fetch-mode': 'cors',
      'sec-fetch-dest': 'empty',
      ...(c.session?.accessToken && !this.cookieOnlyAuth && path.split('?')[0] !== '/api/auth/session'
        ? { authorization: 'Bearer ' + c.session.accessToken }
        : {}),
      ...(c.accountId ? { 'chatgpt-account-id': c.accountId } : {}),
      ...(c.metadata?.attestation ? { 'oai-web-deployment-attestation': c.metadata.attestation } : {}),
      ...(c.metadata?.build ? { 'oai-client-build-number': c.metadata.build } : {}),
      ...(c.metadata?.version ? { 'oai-client-version': c.metadata.version } : {}),
    };
  }
  // Checkout traffic replays the browser capture, and the capture draws a hard
  // line between the write and the read (docs/captures/, four live captures):
  //  · the create POST is a plain JSON call: accept json, cache-control/pragma,
  //    the view telemetry, and none of the frontend markers, device headers or
  //    account header (the sentinel proof carries the device);
  //  · the session GET and the pre-checkout reads are "view" calls: accept */*,
  //    the Codex frontend markers, both device headers, the account header, and
  //    no cache headers.
  private checkoutHeaders(path: string, extra?: Record<string, string>): Record<string, string> {
    const c = this.context;
    const pathname = path.split('?')[0];
    const write = telemetryWrites.has(pathname);
    // The capture sends the checkout-view marker on the session read and on the
    // view's own writes, never on the create call.
    const checkoutView =
      checkoutViewWrites.has(pathname) ||
      (!write && pathname.startsWith('/backend-api/payments/checkout/'));
    const shared: Record<string, string> = {
      'content-type': 'application/json',
      origin: CHAT,
      // The reference create carries the pricing CTA it came from as referer;
      // once a hosted page exists the browser navigates there instead.
      referer:
        c.checkoutMode === 'hosted' && c.checkout
          ? CHAT + '/checkout/' + (c.checkout.processor_entity || 'openai_llc') + '/' + c.checkout.id
          : write
            ? PRICING_REFERER
            : CHAT + '/',
      priority: 'u=1, i',
      'sec-fetch-site': 'same-origin',
      'sec-fetch-mode': 'cors',
      'sec-fetch-dest': 'empty',
      ...(c.session?.accessToken && !this.cookieOnlyAuth
        ? { authorization: 'Bearer ' + c.session.accessToken }
        : {}),
      ...(c.metadata?.attestation ? { 'oai-web-deployment-attestation': c.metadata.attestation } : {}),
      ...(c.metadata?.build ? { 'oai-client-build-number': c.metadata.build } : {}),
      ...(c.metadata?.version ? { 'oai-client-version': c.metadata.version } : {}),
      ...extra,
    };
    // Both the create and the reads carry the Codex web-view identity; the
    // create differs only in what it does NOT send (no cache headers, no view
    // marker) and in the telemetry stub it adds.
    return {
      accept: '*/*',
      // No cache-control / pragma / dnt on the create: the reference create has
      // none of them, while the sentinel ping carries cache-control and pragma.
      originator: 'Codex Browser',
      'oai-device-id': c.environment.deviceId,
      'oai-did': c.environment.deviceId,
      'oai-language': c.environment.locale || 'en-US',
      'x-openai-checkout-source': 'chatgpt_web_merged',
      'x-openai-codex-window-type': 'browser',
      'x-openai-rate-limit-join-workspace': '1',
      'x-openai-rejoin-pro-cta': '1',
      'x-openai-web-frontend': 'codex_webview',
      ...(checkoutView ? { 'x-openai-codex-checkout-view': '1' } : {}),
      ...(write ? { 'oai-telemetry': OAI_TELEMETRY } : {}),
      ...shared,
      ...(c.accountId ? { 'chatgpt-account-id': c.accountId } : {}),
    };
  }
  private async chat(name: string, path: string, body?: any, extra?: Record<string, string>) {
    try {
      return await this.rawChat(name, path, body, extra);
    } catch (error) {
      // Recover a read before payment once. Never replay checkout or payment writes.
      if (
        body !== undefined ||
        !path.startsWith('/backend-api/') ||
        this.assignment.mode !== 'execute' ||
        this.paid ||
        this.assignment.run.paymentSubmitted ||
        this.accessTokenRefreshAttempted ||
        !isExpiredAccessToken(error)
      )
        throw error;
      this.accessTokenRefreshAttempted = true;
      await refreshExpiredAccessToken(
        this.context,
        this.services.cleanupChat || this.rawChat.bind(this),
        path,
        this.control.signal,
      );
      await executionOperation(this.control.signal, () =>
        this.transport.initialize(this.context.environment, this.control.signal),
      );
      await this.checkpoint(this.stage);
      return this.rawChat(name, path, body, extra);
    }
  }
  private async rawChat(name: string, path: string, body?: any, extra?: Record<string, string>) {
    const pathname = path.split('?')[0];
    const flow = body === undefined ? undefined : sentinelWrites[pathname];
    const grant = flow ? consumeSentinel(this.context, flow) : undefined;
    const web = webCheckoutPath(pathname);
    const headers = web ? this.checkoutHeaders(path, extra) : { ...this.headers(path), ...extra };
    // The captured web view sends no content-type on its checkout read; the
    // generic backend-api client always does, so keep this scoped.
    if (web && body === undefined) delete headers['content-type'];
    const proof: Record<string, string> = { ...grant?.headers };
    if (mainProofOnly.has(pathname)) delete proof['openai-sentinel-so-token'];
    return (
      await this.request(name, {
        method: body === undefined ? 'GET' : 'POST',
        url: CHAT + path,
        headers: { ...headers, ...proof },
        body: body === undefined ? undefined : JSON.stringify(body),
      }, grant)
    ).data;
  }
  private async subscriptionCheckoutCurrency() {
    const explicit = this.assignment.run.order.cdkPaymentCurrency;
    const currency =
      explicit && explicit !== '-'
        ? explicit.toUpperCase()
        : (await this.chat(
            '读取地区币种',
            '/backend-api/checkout_pricing_config/configs/' + this.context.environment.country,
          ))?.currency_config?.symbol_code;
    if (!currency) throw new Error('报价接口未返回地区币种');
    if (typeof currency !== 'string' || !/^[A-Z]{3}$/.test(currency))
      throw new Error('结账币种必须为三位大写货币代码');
    return currency;
  }
  // The web client pings the Sentinel gateway right before it creates the
  // session (capture: ping 210 ms ahead of the create call). The ping carries no
  // authorization and no order identity headers, it only marks the gateway
  // session as live. A refused ping is recorded and the create call still goes
  // out: the ping is not the authorization.
  private async sentinelPing() {
    try {
      await this.request('Sentinel 心跳', {
        method: 'POST',
        url: CHAT + '/backend-api/sentinel/ping',
        headers: {
          accept: '*/*',
          origin: CHAT,
          referer: CHAT + '/',
          'cache-control': 'no-cache',
          pragma: 'no-cache',
          priority: 'u=1, i',
          'sec-fetch-site': 'same-origin',
          'sec-fetch-mode': 'cors',
          'sec-fetch-dest': 'empty',
        },
        body: '',
      });
    } catch (error) {
      if ((error as { code?: string })?.code === 'EXECUTION_ABORTED') throw error;
      await this.log({
        name: 'Sentinel 心跳未通过 · 继续建单',
        category: 'event',
        status: 'succeeded',
        response: { reason: (error as Error)?.message },
      });
    }
  }
  private async createCheckout(requested: CheckoutMode, currency: string | undefined, quantity?: number) {
    // Two real surfaces, two shapes, and the node replays one or the other —
    // never a mix of both:
    //  · custom = the pricing modal's create
    //    (docs/captures/chatgpt-20261204-pricing-modal-plus.har, 200)
    //  · hosted = the settings upgrade panel's create
    //    (docs/captures/chatgpt-20261204-hosted-vs-custom.har, 200): four keys,
    //    no attempt id, no checkout source, the merchant fills in the rest.
    // Computed per call: the credit plan has no price-plan name, and asking for
    // one outside the plan branch throws.
    const billing = () => ({ country: this.context.environment.country, currency });
    const planName = () => paymentPlan(this.assignment.run.workflow.plan).planName;
    // The reference create (docs/captures/create-reference-20261205.json, 200):
    // the checkout source it came from, the pricing entry point, the attempt id
    // and the appearance all ride along. The custom create asks for no mode —
    // the merchant answers with one; the hosted create has to ask.
    const customCheckout = () => ({
      plan_name: planName(),
      checkout_source: 'chatgpt_web_merged',
      entry_point: 'all_plans_pricing_modal',
      billing_details: billing(),
      supports_saved_payment_link: true,
      checkout_appearance: 'light',
      cancel_url: CUSTOM_CANCEL_URL,
      purchase_attempt_id: randomUUID(),
    });
    const hostedCheckout = () => ({
      ...customCheckout(),
      checkout_ui_mode: 'hosted' as const,
      cancel_url: CHAT + '/#pricing',
    });
    // The credit modal's own create call (chatgpt.com.har, 2026-12-03) is the
    // same web-client contract as the pricing modal's, with the credit payload
    // in place of a plan name. It carries no processor_entity either: the
    // response's processor_entity is what this run uses from then on (referer,
    // hosted page, credit binding).
    const creditCheckout = (mode: CheckoutMode) => ({
      supports_saved_payment_link: true,
      checkout_ui_mode: mode,
      entry_point: 'codex_credit_purchase_modal',
      credit_purchase_data: {
        quantity,
        unit: 'credit',
        account_id: this.context.accountId,
        discount_offer_id: 'credit-volume-v1',
      },
      // 额度单建单前拿不到币种：币种是建单回包的会话给的。billing_details 是
      // 带必填字段的对象，发一个空的 {} 会被上游按缺字段拒绝（HTTP 422），
      // 所以没有币种时整键不发，而不是发空对象。
      ...(currency ? { billing_details: { currency } } : {}),
      cancel_url: CHAT + '/settings/usage?tab=overview',
      checkout_appearance: 'light',
      checkout_source: 'chatgpt_web_merged',
      purchase_attempt_id: randomUUID(),
      prefetch: false,
      supports_oaics_credit_modal: false,
    });
    const body = (mode: CheckoutMode) =>
      quantity !== undefined ? creditCheckout(mode) : mode === 'hosted' ? hostedCheckout() : customCheckout();
    let result: any;
    let attempted: CheckoutMode = requested;
    try {
      result = await this.chat('创建支付链接', '/backend-api/payments/checkout', body(requested));
    } catch (error) {
      // 官方只允许另一种模式时，换一次再试；其它失败保持原样抛出。
      if (quantity !== undefined || !isCheckoutModeRejection(error)) throw error;
      attempted = requested === 'custom' ? 'hosted' : 'custom';
      await this.log({
        name: '支付链接模式互备 · ' + attempted,
        category: 'event',
        status: 'succeeded',
        response: { attempted: requested, fallback: attempted },
      });
      result = await this.chat('创建支付链接', '/backend-api/payments/checkout', body(attempted));
    }
    const candidates = [
      result.internal_checkout_session_id,
      result.internalCheckoutSessionId,
      result.checkout_session?.id,
      result.checkout_session_id,
      result.checkoutSessionId,
    ].filter((value): value is string => typeof value === 'string');
    // 只把带前缀的会话交给采纳逻辑：hosted 回包的 checkout_ui_mode 可能是旧标签，
    // 前缀才是 Stripe 确认接口认的真相。
    const adopted = adoptCheckoutMode(
      attempted,
      result.checkout_ui_mode,
      candidates.find((value) => checkoutModeFromId(value)),
    );
    const prefix = adopted.mode === 'hosted' ? 'cs_' : 'oaics_';
    const id = candidates.find((value) => value.startsWith(prefix));
    if (!id || !/^(oaics_|cs_(?:live_|test_))[a-zA-Z0-9_]+$/.test(id))
      throw new Error('返回的支付链接与官方结账模式 ' + adopted.mode + ' 不匹配');
    let creditCurrency: string | undefined;
    if (quantity !== undefined) {
      const binding = { checkoutId: id, accountId: this.context.accountId, quantity, processorEntity: result.processor_entity };
      assertCreditCheckout(result, binding);
      if (
        adopted.mode !== requested || (result.checkout_ui_mode != null && result.checkout_ui_mode !== requested) ||
        !/^[a-zA-Z0-9_-]+$/.test(result.processor_entity || '') ||
        candidates.some((candidate) => candidate !== id)
      )
        throw terminal('额度结账缺少原支付处理方，或返回的会话及模式与请求不匹配');
      creditCurrency = creditCheckoutCurrency(result);
      const nested = result.checkout_session || result.checkoutSession;
      if (nested) {
        assertCreditCheckout(nested, binding);
        const nestedCurrency = creditCheckoutCurrency(nested);
        if (creditCurrency && nestedCurrency && nestedCurrency !== creditCurrency)
          throw terminal('原额度结账返回的币种冲突或无效');
        creditCurrency ||= nestedCurrency;
      }
    }
    return { id, result, mode: adopted.mode, official: adopted.official || attempted !== requested, creditCurrency };
  }
  private async readCreditCheckoutCurrency(quantity: number) {
    const { id: checkoutId, processor_entity: processorEntity, url } = this.context.checkout!;
    const original = await this.chat(
      '读取原额度结账币种',
      '/backend-api/payments/checkout/' + encodeURIComponent(processorEntity) + '/' + encodeURIComponent(checkoutId),
    );
    const snapshot = original.checkout_session || original.checkoutSession || original;
    assertCreditCheckout(snapshot, { checkoutId, processorEntity, accountId: this.context.accountId, quantity });
    if ((snapshot.checkout_session_id ?? snapshot.id ?? snapshot.checkout_state?.id) !== checkoutId)
      throw terminal('无法核对原额度结账会话');
    const currency = creditCheckoutCurrency(snapshot);
    if (currency) return currency;
    if (this.context.checkoutMode === 'hosted') {
      bindStripeCheckoutConfiguration(this.context, snapshot, hostedPublishableKey(url, checkoutId) || referenceHostedKey);
      const page = await readHostedPage(this.services);
      if ((page.checkout_session_id ?? page.session_id ?? page.id) !== checkoutId)
        throw terminal('无法核对原 Hosted 额度结账会话');
      const hostedCurrency = creditCheckoutCurrency(page);
      if (hostedCurrency) return hostedCurrency;
    }
  }
  private async readTaxes(billing: Billing, quantity?: number) {
    const checkout = this.context.checkout!;
    await this.requireSentinel('chatgpt_checkout');
    const taxes = await this.chat('更新原结账税费', '/backend-api/payments/checkout/taxes', {
      checkout_session_id: checkout.id,
      checkout_email: this.context.billingEmailBinding?.email || undefined,
      billing_country: billing.country,
      billing_name: billing.name,
      ...(this.context.currency ? { currency: this.context.currency.toLowerCase() } : {}),
      processor_entity: checkout.processor_entity,
      billing_address: {
        line1: billing.line1,
        line2: billing.line2 || '',
        city: billing.city,
        state: billing.state,
        postal_code: billing.postalCode,
        country: billing.country,
      },
    });
    const snapshot = taxes.checkout_session || taxes.checkoutSession;
    if (!snapshot) throw new Error('计税响应缺少原结账快照');
    snapshot.amount_total ??= taxes.snapshot?.amount_total;
    snapshot.currency ??= taxes.snapshot?.currency;
    if (snapshot.id && snapshot.id !== checkout.id) throw new Error('计税响应属于其他结账');
    if (snapshot.processor_entity && snapshot.processor_entity !== checkout.processor_entity)
      throw new Error('计税响应处理方不匹配');
    if (quantity !== undefined) await this.bindCreditQuote(snapshot, quantity);
    return { snapshot, confirmReturnUrl: taxes.confirm_return_url };
  }
  private async bindCreditQuote(snapshot: Record<string, any>, quantity: number) {
    const checkout = this.context.checkout!;
    const { id: checkoutId, processor_entity: processorEntity } = checkout;
    assertCreditCheckout(snapshot, { checkoutId, processorEntity, accountId: this.context.accountId, quantity });
    const state = snapshot.checkout_state;
    const amount = state?.total?.total?.minorUnitsAmount ?? snapshot.amount_total;
    if (
      (snapshot.checkout_session_id ?? snapshot.id ?? state?.id) !== checkoutId ||
      !Number.isSafeInteger(amount) || amount <= 0 ||
      (snapshot.amount_total != null && snapshot.amount_total !== amount) ||
      (snapshot.status != null && !['open', 'incomplete'].includes(snapshot.status)) ||
      (snapshot.payment_status != null && snapshot.payment_status !== 'unpaid')
    )
      throw terminal('原额度结账的金额、币种或会话无法核验');
    const currency = creditCheckoutCurrency(snapshot) ?? await this.readCreditCheckoutCurrency(quantity);
    if (!currency || (checkout.currency && currency !== checkout.currency))
      throw terminal('原额度结账币种缺失或已变化');
    checkout.currency = this.context.currency = currency;
    snapshot.id = checkoutId;
    snapshot.amount_total = amount;
    snapshot.currency = currency.toLowerCase();
  }
  private async stripe(
    name: string,
    path: string,
    body?: Record<string, any>,
    options: { idempotencyKey?: string } = {},
  ) {
    return (
      await this.request(name, {
        method: body === undefined ? 'GET' : 'POST',
        url: STRIPE + path,
        headers: {
          accept: 'application/json',
          ...(body === undefined ? {} : { 'content-type': 'application/x-www-form-urlencoded' }),
          // Server-SDK convention, not something Stripe.js sends from a page.
          // Kept because a replayed write (node restart, lease hand-off) must
          // return the first result; the value is derived from the card and the
          // token, so a genuine new attempt still gets its own key.
          ...(options.idempotencyKey ? { 'Idempotency-Key': options.idempotencyKey } : {}),
          origin: 'https://js.stripe.com',
          referer: 'https://js.stripe.com/',
          'sec-fetch-site': 'same-site',
          'sec-fetch-mode': 'cors',
          'sec-fetch-dest': 'empty',
          'cache-control': 'no-cache',
          pragma: 'no-cache',
          dnt: '1',
          // Stripe 侧的环境描述：与 token/confirm 里提的 build 同源，描述
          // 的就是本单那台设备。
          ...stripeHeaders(this.context),
          ...(this.context.snapshot?.stripe_account || this.context.stripeAccount
            ? {
                'Stripe-Account':
                  this.context.snapshot?.stripe_account || this.context.stripeAccount,
              }
            : {}),
        },
        body: body === undefined ? undefined : form(body),
      })
    ).data;
  }
  async execute() {
    const abort = () => this.transport.close();
    this.control.signal?.addEventListener('abort', abort, { once: true });
    try {
      throwIfExecutionAborted(this.control.signal);
      const workflow = this.assignment.run.workflow;
      const quantity = creditQuantity(workflow.plan, workflow.creditQuantity);
      // A checkpoint may have been produced by another execution or node.
      delete this.context.exitProbe;
      await trace(
        this.log,
        '初始化订单环境与凭证',
        {
          mode: this.assignment.mode,
          country: this.context.environment.country,
          environmentId: this.context.environment.id,
        },
        async (capture) => {
          loadCredential(this.context);
          await executionOperation(this.control.signal, () =>
            this.transport.initialize(this.context.environment, this.control.signal),
          );
          capture({
            initialized: true,
            profile: this.context.environment.profile,
          });
        },
      );
      if (this.assignment.mode === 'cleanup') {
        this.paid = true;
        await sampleExecutionEgress(this.services);
        await this.cleanup();
        return;
      }
      bindStripeCheckoutConfiguration(this.context);
      if (this.assignment.mode === 'reconcile' || this.assignment.run.paymentSubmitted) {
        await sampleExecutionEgress(this.services);
        // 升级单没有原 PaymentIntent/结账会话可对冲；付款派发后重启只能轮询订阅
        // 核对结果，绝不能落到按 Intent 对账的 reconcile 上。
        if (workflow.operation === 'upgrade') {
          await this.executeUpgrade();
          return;
        }
        await this.reconcile();
        return;
      }
      let cancelRenewal = false;
      if (this.context.checkoutResume) {
        this.setStage('card_replacement');
        await sampleExecutionEgress(this.services);
        if (quantity !== undefined) bindCreditAccount(this.context, this.assignment.demo);
        if (!(await this.verifyResumedCheckout())) return;
      } else cancelRenewal = await preflightExecution(this.services);
      if (!this.assignment.paymentEnabled && !this.assignment.demo)
        throw new Error('真实付款未启用：请检查服务端 COMMIT_PAYMENTS 配置');
      const billing = this.assignment.billing;
      const billingCountry = this.context.billingAddress
        ? workflow.billingCountry || 'US'
        : quantity === undefined ? this.context.environment.country : undefined;
      if (
        !billing ||
        !billing.name ||
        !billing.line1 ||
        !billing.city ||
        (!billing.postalCode && !billingPostalCodeOptional(billing.country)) ||
        (billingCountry !== undefined && billing.country !== billingCountry) ||
        (quantity !== undefined && !/^[A-Z]{2}$/.test(billing.country)) ||
        ((this.context.billingAddress || quantity !== undefined) && billing.country === 'US' && !billing.state)
      )
        throw new Error('请配置完整的默认账单地址，或等待预备地址就绪');
      // 升级单先于建单分叉：不走 checkout、不取消续费、不开新的支付链接。
      if (workflow.operation === 'upgrade') {
        await this.executeUpgrade();
        return;
      }
      if (!this.context.checkout) {
        this.setStage('checkout');
        if (quantity === undefined) this.context.currency = await this.subscriptionCheckoutCurrency();
        if (cancelRenewal) {
          this.setStage('subscription_check');
          await cancelSubscriptionRenewal(this.services.chat, this.context.accountId, { requireKnownState: true });
          this.context.preCheckoutRenewalCancelled = true;
          await this.checkpoint('subscription_ready');
        }
        // Pricing is an unprotected read. Obtain a separate grant only after
        // all reads, then scope it to this single checkout write.
        await this.requireSentinel('chatgpt_checkout');
        await this.sentinelPing();
        this.setStage('checkout');
        // 官方建单接口决定这个账号能用哪种结账模式：我们只提交偏好，响应里的
        // checkout_ui_mode（或会话前缀）才是本单真实模式。
        const requested: CheckoutMode =
          this.assignment.run.workflow.checkoutMode === 'hosted' ? 'hosted' : 'custom';
        const created = await this.createCheckout(requested, this.context.currency, quantity);
        if (
          modeFallbackBlocked(created.mode, this.assignment.run.workflow.checkoutModeFallbackFrom)
        )
          // 重开还是被钉回拒付过的模式，再试只会重复同一个失败：直接终结。
          throw terminal(
            '官方固定使用 ' +
              created.mode +
              ' 结账，本单已在该模式下拒付，模式互备没有可用分支',
          );
        this.context.checkoutMode = created.mode;
        if (created.official) this.context.officialCheckoutMode = created.mode;
        this.context.checkout = {
          id: created.id,
          processor_entity: created.result.processor_entity || 'openai_llc',
          ...(quantity !== undefined ? { creditQuantity: quantity, currency: created.creditCurrency } : {}),
          ...(created.mode === 'hosted'
            ? {
                url:
                  created.result.url ||
                  created.result.checkout_url ||
                  created.result.checkout_session?.url,
              }
            : {}),
        };
        // Preserve the original response's configuration across checkpoints;
        // subsequent tax snapshots may omit these optional fields.
        this.context.confirmReturnUrl = created.result.confirm_return_url;
        this.context.customerSessionClientSecret ||= created.result.customer_session_client_secret;
        bindStripeCheckoutConfiguration(this.context, created.result);
      }
      if (quantity !== undefined && this.context.checkout.creditQuantity !== quantity)
        throw terminal('原结账的充值额度与订单不一致');
      this.context.checkoutMode ||= this.context.checkout!.id.startsWith('cs_') ? 'hosted' : 'custom';
      if (!this.context.checkoutTypeLogged) {
        await this.log({
          name:
            '支付链接类型 · ' +
            this.context.checkoutMode +
            (this.context.officialCheckoutMode ? '（官方指定）' : ''),
          category: 'event',
          status: 'succeeded',
          response: {
            checkoutMode: this.context.checkoutMode,
            checkoutId: this.context.checkout!.id,
            official: Boolean(this.context.officialCheckoutMode),
          },
        });
        this.context.checkoutTypeLogged = true;
        await this.checkpoint('checkout_created');
      }
      const taxesNeeded = !this.context.snapshot;
      if (quantity !== undefined) {
        if (!taxesNeeded && !this.context.checkout.currency) {
          this.context.checkout.currency = await this.readCreditCheckoutCurrency(quantity);
          if (!this.context.checkout.currency) throw terminal('商户未返回原额度结账币种');
        }
        this.context.currency = this.context.checkout.currency;
      }
      if (taxesNeeded) {
        const taxes = await this.readTaxes(billing, quantity);
        this.context.snapshot = taxes.snapshot;
        this.context.confirmReturnUrl =
          this.context.snapshot.confirm_return_url || taxes.confirmReturnUrl || this.context.confirmReturnUrl;
        this.context.customerSessionClientSecret ||= this.context.snapshot.customer_session_client_secret;
      }
      if (quantity !== undefined && !taxesNeeded) await this.bindCreditQuote(this.context.snapshot, quantity);
      const hosted = this.context.checkoutMode === 'hosted';
      bindStripeCheckoutConfiguration(
        this.context,
        this.context.snapshot,
        hosted
          ? hostedPublishableKey(
              this.context.snapshot.url || this.context.checkout!.url,
              this.context.checkout!.id,
            ) || referenceHostedKey
          : undefined,
      );
      if (!this.context.key && taxesNeeded) {
        const configuration = await this.chat('读取付款组件配置', '/backend-api/payments/stripe_client_bootstrap', {});
        bindStripeCheckoutConfiguration(this.context, this.context.snapshot, configuration.publishable_key);
      }
      if (!this.context.key) throw new Error('原结账缺少 Stripe publishable key');
      if (taxesNeeded) await this.checkpoint('taxes_ready');
      // Older checkpoints may carry these only on the checkout snapshot.
      this.context.confirmReturnUrl ||= this.context.snapshot.confirm_return_url;
      this.context.customerSessionClientSecret ||= this.context.snapshot.customer_session_client_secret;
      const amount =
        this.context.snapshot.amount_total ??
        this.context.snapshot.checkout_state?.total?.total?.minorUnitsAmount;
      const currency =
        this.context.snapshot.currency ||
        this.context.snapshot.checkout_state?.currency ||
        this.context.snapshot.billing_details?.currency ||
        this.context.currency;
      const returnedCheckoutId = this.context.snapshot.checkout_session_id || this.context.snapshot.id;
      if (
        !Number.isSafeInteger(amount) ||
        amount < 0 ||
        typeof currency !== 'string' ||
        currency.toUpperCase() !== this.context.currency ||
        (returnedCheckoutId && returnedCheckoutId !== this.context.checkout!.id)
      )
        throw new Error('原结账金额、币种或标识无法核验，停止准备卡片');
      this.context.snapshot.amount_total = amount;
      this.context.snapshot.currency = currency.toLowerCase();
      // 零元由官方优惠决定（hosted 建单会自动套 plus-1-month-free，custom 不会）。
      // 金额是多少就按多少走，节点不再拦 0 元单。
      if (hosted) await prepareHostedCheckout(this.services);
      if (quantity !== undefined) await this.checkpoint('credit_quote_ready');
      if (!this.context.elements && !this.stripeTokenProvider) {
        this.context.clientSessionId ||= randomUUID();
        this.context.elements = await this.stripe(
          '初始化 Elements',
          '/v1/elements/sessions?' +
            form({
              key: this.context.key,
              customer_session_client_secret:
                this.context.customerSessionClientSecret ||
                this.context.snapshot.customer_session_client_secret,
              type: 'deferred_intent',
              'deferred_intent[mode]': quantity === undefined ? 'subscription' : 'payment',
              'deferred_intent[amount]': quantity !== undefined && hosted ? this.context.hostedAmount : this.context.snapshot.amount_total,
              'deferred_intent[currency]':
                this.context.snapshot.currency || this.context.currency.toLowerCase(),
              'deferred_intent[payment_method_types][0]': 'card',
            }),
        );
        const sessionId = this.context.elements?.session_id ?? this.context.elements?.id;
        if (typeof sessionId !== 'string' || !sessionId.trim()) throw new Error('Elements 响应缺少会话标识');
        if (
          this.context.elements.session_id &&
          this.context.elements.id &&
          this.context.elements.session_id !== this.context.elements.id
        )
          throw new Error('Elements 响应存在冲突的会话标识');
        this.context.elements.id = sessionId;
        // Stripe.js measures time_on_page from this moment; keep the same clock
        // instead of guessing a plausible dwell later.
        this.context.elementsAt = Date.now();
        await this.checkpoint('elements_ready');
      }
      if (!this.context.confirmationToken) {
        this.setStage('card_preparation');
        // Register the device on the exit that carries the payment, immediately
        // before the first Stripe write that names it.
        await issueStripeDevice(this.services);
        const card = await this.command('card');
        try {
          if (this.stripeTokenProvider) {
            await this.assertActive();
            const lastFour = card.lastFour || String(card.number || '').slice(-4);
            if (!/^\d{4}$/.test(lastFour)) throw new Error('本次卡片尾号无效');
            const token = await executionOperation(this.control.signal, () =>
              this.stripeTokenProvider!(
                {
                  checkoutId: this.context.checkout!.id,
                  accountId: this.context.accountId!,
                  environmentId: this.context.environment.id,
                  deviceId: this.context.environment.deviceId,
                  publishableKey: this.context.key!,
                  stripeAccount: this.context.snapshot.stripe_account,
                  customerSessionClientSecret:
                    this.context.customerSessionClientSecret ||
                    this.context.snapshot.customer_session_client_secret,
                  amountMinor: quantity !== undefined && hosted ? this.context.hostedAmount! : this.context.snapshot.amount_total,
                  currency: this.context.currency,
                  ...(quantity !== undefined ? { mode: 'payment' as const } : {}),
                  billing: {
                    ...billing,
                    email: this.context.billingEmailBinding?.email,
                  },
                  returnUrl: quantity !== undefined
                    ? creditReturnUrl(this.context.checkout!)
                    : this.context.confirmReturnUrl || this.context.snapshot.return_url || CHAT + '/',
                  cardLastFour: lastFour,
                },
                card,
              ),
            );
            if (!/^ctoken_[a-zA-Z0-9]+$/.test(token?.id || '') || token.lastFour !== lastFour)
              throw new Error('官方 Stripe SDK 返回的令牌或卡片尾号不匹配');
            this.context.confirmationToken = token.id;
          } else {
            const number = String(card.number || '').replace(/[ -]/g, ''),
              cvc = String(card.cvc || ''),
              lastFour = card.lastFour || number.slice(-4);
            const expiry = String(card.expiry || '').match(/^(\d{1,2})\s*[\/-]\s*(\d{2}|\d{4})$/);
            if (
              !/^\d{13,19}$/.test(number) ||
              !/^\d{4}$/.test(lastFour) ||
              !number.endsWith(lastFour) ||
              !/^\d{3,4}$/.test(cvc) ||
              !expiry ||
              Number(expiry[1]) < 1 ||
              Number(expiry[1]) > 12
            )
              throw new Error('本单卡片资料不完整或卡片尾号不匹配');
            const month = expiry[1].padStart(2, '0'),
              year = expiry[2].length === 2 ? '20' + expiry[2] : expiry[2];
            const device = stripeDeviceIds(this.context);
            const agent = paymentUserAgent();
            const fields: Record<string, any> = {
              key: this.context.key,
              _stripe_version: STRIPE_VERSION,
              // payment_user_agent is only valid inside payment_method_data here:
              // a top-level copy is rejected with parameter_unknown.
              'payment_method_data[type]': 'card',
              'payment_method_data[guid]': device.guid,
              'payment_method_data[muid]': device.muid,
              'payment_method_data[sid]': device.sid,
              'payment_method_data[card][number]': number,
              'payment_method_data[card][cvc]': cvc,
              'payment_method_data[card][exp_month]': month,
              'payment_method_data[card][exp_year]': year,
              'payment_method_data[allow_redisplay]': CARD_ALLOW_REDISPLAY,
              'payment_method_data[billing_details][name]': billing.name,
              'payment_method_data[billing_details][email]':
                this.context.billingEmailBinding?.email || undefined,
              'payment_method_data[billing_details][phone]':
                typeof billing.phone === 'string' ? billing.phone.trim() || undefined : undefined,
              'payment_method_data[billing_details][address][line1]': billing.line1,
              'payment_method_data[billing_details][address][line2]': billing.line2,
              'payment_method_data[billing_details][address][city]': billing.city,
              'payment_method_data[billing_details][address][state]': billing.state,
              'payment_method_data[billing_details][address][postal_code]': billing.postalCode,
              'payment_method_data[billing_details][address][country]': billing.country,
              'payment_method_data[pasted_fields]': 'number',
              'payment_method_data[payment_user_agent]': agent,
              'payment_method_data[time_on_page]': pageDwellMs(this.context),
              'payment_method_data[referrer]': CHAT,
              'client_context[currency]': this.context.snapshot.currency,
              'client_context[mode]': quantity === undefined ? this.context.snapshot.mode || 'subscription' : 'payment',
              'client_context[payment_method_types][0]': 'card',
              'client_context[customer]': this.context.snapshot.customer,
              ...(quantity === undefined ? { setup_future_usage: 'off_session' } : {}),
              set_as_default_payment_method: 'false',
            };
            // Link is advertised only when the original Elements response enables it.
            const orderedMethodTypes =
              this.context.elements.payment_method_preference?.ordered_payment_method_types;
            const availableMethodTypes = Array.isArray(orderedMethodTypes)
              ? orderedMethodTypes
              : this.context.elements.payment_method_types;
            if (Array.isArray(availableMethodTypes) && availableMethodTypes.includes('link'))
              fields['client_context[payment_method_types][1]'] = 'link';
            for (const [k, v] of Object.entries(paymentElementAttribution(this.context))) {
              fields[`client_attribution_metadata[${k}]`] = v;
              fields[`payment_method_data[client_attribution_metadata][${k}]`] = v;
            }
            // Same execution + same card ⇒ same key: a replay after a restart
            // reuses Stripe's first token instead of minting a second one. A
            // different card produces a different key on purpose.
            const token = await this.stripe('创建原卡确认令牌', '/v1/confirmation_tokens', fields, {
              idempotencyKey: idempotencyKey(
                this.assignment.run.id,
                this.context.checkout!.id,
                lastFour,
                month + '/' + year,
              ),
            });
            if (!/^ctoken_[a-zA-Z0-9]+$/.test(token?.id || '')) throw new Error('未取得 confirmation token');
            const preview = token.payment_method_preview;
            if (preview && (preview.type !== 'card' || preview.card?.last4 !== lastFour))
              throw new Error('Stripe API 返回的令牌或卡片尾号不匹配');
            this.context.confirmationToken = token.id;
          }
        } finally {
          card.number = '';
          card.cvc = '';
          card.expiry = '';
        }
        await this.checkpoint('confirmation_token_ready');
      }
      if (this.context.checkoutMode === 'hosted') {
        if (quantity !== undefined && assertHostedCreditQuote(this.services, await readHostedPage(this.services)) !== this.context.hostedAmount)
          throw terminal('额度结账应付金额已变化，停止提交付款');
        await submitHostedCheckout(this.services);
        return;
      }
      let creditFields = {};
      if (quantity !== undefined) {
        const { snapshot } = await this.readTaxes(billing, quantity);
        if (snapshot.amount_total !== this.context.snapshot.amount_total)
          throw terminal('额度结账应付金额已变化，停止提交付款');
        creditFields = creditConfirmationFields(snapshot);
      }
      if (this.context.checkoutResume?.intentId) {
        await this.confirmOriginalIntent();
        return;
      }
      await this.requireSentinel('checkout_session_approval');
      this.setStage('merchant_confirm');
      await this.command('authorize', { action: 'merchant_confirm' });
      this.assignment.run.paymentSubmitted = true;
      let confirm;
      try {
        confirm = await this.chat('商户付款确认', '/backend-api/payments/checkout/confirm', {
          checkout_session_id: this.context.checkout!.id,
          // The save choice has to agree with the token that was just minted:
          // a card tokenised with allow_redisplay 'limited' is one the shopper
          // did not agree to keep, and asking to save it is refused with
          // 400 "Card save choice does not match confirmation token".
          ...(quantity === undefined && savesCardForReuse(this.context.snapshot?.amount_total)
            ? { save_payment_method_for_reuse: true }
            : {}),
          confirm_token: this.context.confirmationToken,
          selected_payment_method_type: 'card',
          ...creditFields,
        }, {
          ...(quantity !== undefined ? { 'OpenAI-Checkout-Tax-ID-Recovery': 'v1' } : {}),
          // Markers the web client adds when it asks the server to confirm the
          // card it already tokenised.
          'x-oaics-server-confirm-card': 'true',
          'x-openai-checkout-method-retry': '1',
        });
      } catch (error) {
        // Only this explicit merchant refusal is terminal. Generic 403s, lost
        // responses and any evidence of an Intent still require reconciliation.
        if (
          error instanceof UpstreamError &&
          error.status === 403 &&
          error.data?.detail === 'Checkout is not available in your region.' &&
          !this.context.intent &&
          !error.data.payment_intent &&
          !error.data.client_secret &&
          !error.data.error?.payment_intent &&
          Object.keys(this.assignment.run.dispatches).every((action) => action === 'merchant_confirm')
        ) {
          if (quantity !== undefined) recordCreditDecline(this.services);
          this.context.merchantConfirmation = {
            status: 'checkout_region_unavailable',
          };
          await this.command('finish', {
            status: 'failed',
            paymentOutcome: 'failed',
            context: this.context,
            error: error.message,
          });
          return;
        }
        throw error;
      }
      this.context.merchantConfirmation = confirm;
      const observedIntent = paymentIntentFromResponse(confirm, this.context.intent);
      if (observedIntent) {
        this.context.intent = observedIntent;
        if (observedIntent.status && observedIntent.status !== 'requires_confirmation' && observedIntent.client_secret) {
          await this.checkpoint('merchant_intent_ready');
          await this.reconcile();
          return;
        }
      }
      // A known refusal can be resolved through read-only original-payment checks.
      if (quantity === undefined && confirm.status === 'subscription_limit' && !confirm.client_secret && !confirm.payment_intent) {
        // Match the observed PH chain: verify the original checkout and
        // account before releasing the card or allowing another attempt.
        await this.reconcile();
        return;
      }
      if (confirm.error || confirm.success === false || confirm.status !== 'success')
        throw new Error(
          '商户确认未成功：' + String(confirm.status || confirm.error?.message || '响应缺少状态'),
        );
      let clientSecret = observedIntent?.client_secret;
      if (!clientSecret && this.context.checkout!.id.startsWith('cs_')) {
        const page = await this.stripe(
          '核对原 Custom Checkout',
          '/v1/payment_pages/' +
            this.context.checkout!.id +
            '?' +
            form({ key: this.context.key, _stripe_version: STRIPE_VERSION }),
        );
        this.context.paymentPage = page;
        if (page.status === 'requires_approval' || page.approval_status === 'requires_approval') {
          await this.checkpoint('approval_ready');
          await this.requireSentinel('checkout_session_approval');
          await this.command('authorize', { action: 'merchant_approve' });
          await this.chat('原结账审批', '/backend-api/payments/checkout/approve', {
            checkout_session_id: this.context.checkout!.id,
            processor_entity: this.context.checkout!.processor_entity,
          });
        }
        const current = await this.stripe(
          '读取原 Intent',
          '/v1/payment_pages/' +
            this.context.checkout!.id +
            '?' +
            form({ key: this.context.key, _stripe_version: STRIPE_VERSION }),
        );
        clientSecret = current.payment_intent?.client_secret;
      }
      if (!/^pi_[a-zA-Z0-9]+_secret_[a-zA-Z0-9]+$/.test(clientSecret || '')) {
        this.setStage('merchant_result_pending');
        await this.park('pending_confirmation', '商户请求已派发，尚未取得可核对的原 Intent');
        return;
      }
      this.context.intent = {
        ...observedIntent,
        id: clientSecret.split('_secret_')[0],
        client_secret: clientSecret,
      };
      await this.checkpoint('intent_ready');
      await this.confirmOriginalIntent();
    } catch (error) {
      if (this.control.signal?.aborted || (error as any)?.code === 'EXECUTION_ABORTED') return;
      const e = error as Error;
      const retryHints = [(error as any)?.retryable, (error as any)?.runtimeDiagnostic?.retryable];
      const failureRetryable = retryHints.includes(false)
        ? false
        : retryHints.includes(true)
          ? true
          : undefined;
      if (
        this.context.environment.proxyUrl &&
        error instanceof NativeTransportError &&
        /^(?:PROXY_|UPSTREAM_(?:TIMEOUT|DNS_FAILED|CONNECTION_FAILED|TLS_FAILED|CONNECTION_CLOSED|TRANSPORT_FAILED)$|NATIVE_TRANSPORT_TIMEOUT$)/.test(
          error.code,
        )
      )
        this.context.proxyConnectionFailed = true;
      await this.log({
        name: '执行失败 · ' + this.stage,
        status: 'failed',
        category: 'event',
        error: e.message,
        errorDetail: auditError(error),
        response: {
          stage: this.stage,
          paymentSubmitted: this.assignment.run.paymentSubmitted,
          paid: this.paid,
        },
      });
      if (this.paid) {
        await this.command('finish', {
          status: 'completed',
          context: this.context,
          cleanup: this.context.cleanup || {},
          error: e.message,
        }).catch(() => {});
      } else if (
        !this.assignment.run.paymentSubmitted &&
        (error as any).code === 'OFFICIAL_SDK_AUTH_REQUIRED'
      ) {
        this.context.officialAuthorizationRequired = true;
        await this.command('finish', {
          status: 'paused',
          context: this.context,
          error: e.message,
        });
      } else if ((error as any).code === 'CARD_PENDING') {
        this.context.resourceWait = true;
        await this.command('finish', {
          status: 'paused',
          context: this.context,
          error: e.message,
        });
      } else {
        let intent;
        try {
          if (this.assignment.run.paymentSubmitted && error instanceof UpstreamError)
            intent = paymentIntentFromResponse(error.data, this.context.intent);
          if (intent && isCreditPaymentPlan(this.assignment.run.workflow.plan))
            assertCreditIntentQuote(this.context, intent);
          if (intent) this.context.intent = intent;
          if (intent?.status === 'requires_action' && intent.client_secret && this.context.key) {
            await this.checkpoint('verification_intent_recovered');
            await this.reconcile();
            return;
          }
        } catch (recoveryError) {
          intent = undefined;
          await this.log({ name: '原付款验证恢复待核对', status: 'pending', error: (recoveryError as Error).message });
        }
        const declined =
          intent?.status === 'requires_payment_method' &&
          Boolean(intent.last_payment_error || (error instanceof UpstreamError && error.status === 402));
        if (declined) {
          this.context.intent = intent;
          recordCreditDecline(this.services, intent.id);
        }
        await this.command('finish', {
          // 付款已提交但 Stripe 明确拒绝这次提交（未创建 PaymentIntent）时直接失败，
          // 不要挂在待确认上等一个不会出现的付款；其它提交后的错误仍按结果未知处理。
          status:
            this.assignment.run.paymentSubmitted &&
            !declined &&
            (error as any).paymentRejected !== true &&
            (error as any).paymentOutcome !== 'failed'
              ? 'pending_confirmation'
              : 'failed',
          paymentOutcome:
            declined || this.context.creditPaymentDecline || (error as any).paymentOutcome === 'failed'
              ? 'failed'
              : undefined,
          context: this.context,
          error: e.message,
          failureRetryable,
        });
      }
    } finally {
      this.control.signal?.removeEventListener('abort', abort);
      this.transport.close();
      if (!this.control.signal?.aborted)
        await this.log({
          name: '关闭订单传输会话',
          status: 'succeeded',
          category: 'event',
          response: {
            environmentId: this.context.environment.id,
            closed: true,
          },
        }).catch((error) => {
          if (!this.control.signal?.aborted) throw error;
        });
    }
  }
  private async requireSentinel(flow: SentinelFlow) {
    // Authorization is a step within its business phase, not a return to preflight.
    const prefix =
      flow === 'checkout_session_approval' ? 'payment_' : this.context.checkout ? 'checkout_' : '';
    this.setStage(prefix + 'sentinel_authorization');
    // The configured adapter uses this order's identity and environment.
    // Merchant requests keep their own checkout referer in headers().
    const pageUrl = CHAT + '/';
    // Demo credentials exist only in the isolated mock transport. Production
    // must supply the configured Sentinel runtime adapter.
    const authorize: SentinelAuthorizer | undefined =
      this.sentinelAuthorizer ||
      (this.assignment.demo
        ? (input) => this.chat('模拟 Sentinel 授权', '/backend-api/sentinel/req', input)
        : undefined);
    const environment = this.context.environment;
    await trace(
      this.log,
      '取得本单 Sentinel 授权',
      {
        flow,
        observerFlow: 'chatgpt_checkout',
        pageUrl,
        deviceId: environment.deviceId,
        accountId: this.context.accountId,
        environmentId: environment.id,
        profile: environment.profile,
        networkMode: environment.proxyUrl ? 'proxy' : 'direct',
        proxyUrl: environment.proxyUrl,
      },
      async (capture) => {
        await this.assertActive();
        let diagnostic;
        try {
          diagnostic = await executionOperation(this.control.signal, () =>
            authorizeSentinel(this.context, flow, pageUrl, authorize, this.control.signal),
          );
        } catch (error) {
          // 桥的唯一网络路径就是本单代理：出口/上游类故障与控制台的"网络失败"同源。
          // 标出来，重试才会换一条出口，而不是在同一个出口上再撞一次同样的桥报错。
          const reason = String((error as any)?.runtimeDiagnostic?.reason || '');
          if (['BRIDGE_PROXY_AGENT', 'UPSTREAM_TIMEOUT', 'UPSTREAM_UNAVAILABLE'].includes(reason))
            this.context.proxyConnectionFailed = true;
          throw error;
        }
        capture({
          flow,
          ...diagnostic,
          expiresAt: this.context.sentinelExpiresAt,
          token: this.context.sentinel,
          soToken: this.context.sentinelSo,
        });
      },
    );
  }
  private async executeUpgrade() {
    return executionOperation(this.control.signal, () => runUpgrade(this.services));
  }
  private async reconcile() {
    return executionOperation(this.control.signal, () => reconcilePayment(this.services));
  }
  private async assertActive() {
    throwIfExecutionAborted(this.control.signal);
    if (this.control.assertActive)
      await executionOperation(this.control.signal, () => this.control.assertActive!());
    throwIfExecutionAborted(this.control.signal);
  }
  private async acknowledgeVerification() {
    return executionOperation(this.control.signal, () => acknowledgeVerification(this.services));
  }
  private async handleIntent() {
    return executionOperation(this.control.signal, () => handlePaymentIntent(this.services));
  }
  private async verifyResumedCheckout() {
    const resume = this.context.checkoutResume!;
    const credits = isCreditPaymentPlan(this.assignment.run.workflow.plan);
    if (
      !this.context.checkout || resume.checkoutId !== this.context.checkout.id ||
      !this.context.proxyVerified || !this.context.accountId || !this.context.session?.accessToken ||
      !this.context.billingEmailBinding || !this.context.snapshot ||
      (!credits && (!this.context.originalSubscription || !originalSubscriptionAllowsCheckout(this.context)))
    ) throw new Error('原结账继续执行所需的账号、环境或报价不完整');
    if (resume.intentId) {
      const original = this.context.intent;
      if (original?.id !== resume.intentId || !original.client_secret || !this.context.key)
        throw new Error('换卡不能更换原 Intent');
      const result = await this.stripe(
        '换卡前只读核对原付款',
        '/v1/payment_intents/' + original.id + '?' +
          form({ key: this.context.key, client_secret: original.client_secret }),
      );
      const current = paymentIntentFromResponse(result, original);
      if (!current || result.id !== original.id) throw new Error('换卡查询返回了其他 Intent');
      if (
        current.status !== 'requires_payment_method' ||
        current.amount !== this.context.snapshot.amount_total ||
        current.currency !== this.context.snapshot.currency
      ) {
        // No card has been allocated for this execution. Preserve the observed
        // payment and stop rather than assigning its result to a different card.
        this.context.intent = current;
        await this.park('paused', '原付款状态或金额已变化，停止换卡，请核对原付款');
        return false;
      }
      this.context.intent = current;
    } else {
      const checkout = this.context.checkout;
      const data = await this.chat(
        '继续选卡前只读核对原结账',
        '/backend-api/payments/checkout/' + encodeURIComponent(checkout.processor_entity) +
          '/' + encodeURIComponent(checkout.id),
      );
      const current = data.checkout_session || data;
      const intent = paymentIntentFromResponse(current);
      if (
        (current.checkout_session_id || current.id) !== checkout.id ||
        current.status !== 'open' || current.payment_status !== 'unpaid' || intent ||
        (current.account_id && current.account_id !== this.context.accountId)
      ) {
        if (intent) this.context.intent = intent;
        await this.park('paused', '原结账状态已变化，停止继续付款，请核对原结账');
        return false;
      }
    }
    return true;
  }
  private async confirmOriginalIntent() {
    const originalIntent = this.context.intent!;
    const clientSecret = originalIntent.client_secret;
    if (!/^pi_[a-zA-Z0-9]+_secret_[a-zA-Z0-9]+$/.test(clientSecret || ''))
      throw new Error('原 Intent 缺少有效的确认参数');
    const credits = isCreditPaymentPlan(this.assignment.run.workflow.plan);
    if (credits) assertCreditIntentQuote(this.context, originalIntent);
    const returnUrl = credits
      ? creditReturnUrl(this.context.checkout!, this.context.merchantConfirmation?.confirm_return_url)
      : this.context.merchantConfirmation?.confirm_return_url || this.context.snapshot.confirm_return_url ||
        this.context.confirmReturnUrl || this.context.snapshot.return_url || CHAT + '/';
    if (new URL(returnUrl).origin !== CHAT) throw new Error('付款返回地址不属于原商户');
    this.setStage('intent_ready');
    await this.command('authorize', { action: 'stripe_confirm' });
    this.assignment.run.paymentSubmitted = true;
    // Everything about the browser (device triple, Stripe.js build, referrer,
    // time on page) travels inside the confirmation token, which is the object
    // Stripe designed to carry client-side data to the server. The confirm call
    // itself may only name parameters the API accepts: it answers
    // parameter_unknown for anything else, and a rejected confirm is a failed
    // order at the last step before the charge.
    const confirmedIntent = await this.stripe(
      'Stripe 原 Intent 确认',
      '/v1/payment_intents/' + originalIntent.id + '/confirm',
      {
        key: this.context.key,
        client_secret: clientSecret,
        confirmation_token: this.context.confirmationToken,
        return_url: returnUrl,
        _stripe_version: STRIPE_VERSION,
        'client_attribution_metadata[client_session_id]': this.context.clientSessionId,
        'client_attribution_metadata[merchant_integration_source]': 'elements',
      },
      {
        // The token identifies the card this confirm is for: re-sending after a
        // node restart returns the original PaymentIntent, while a replacement
        // card (new token) still gets its own attempt.
        idempotencyKey: idempotencyKey(
          this.assignment.run.id,
          originalIntent.id,
          this.context.confirmationToken,
        ),
      },
    );
    if (
      confirmedIntent.id !== originalIntent.id ||
      (confirmedIntent.client_secret && confirmedIntent.client_secret !== clientSecret)
    ) throw new Error('付款确认响应不属于原 Intent');
    this.context.intent = { ...confirmedIntent, client_secret: clientSecret };
    this.setStage('stripe_result');
    await this.handleIntent();
  }
  private async park(status: string, error?: string) {
    throwIfExecutionAborted(this.control.signal);
    await this.command('finish', { status, context: this.context, error });
  }
  private async success() {
    throwIfExecutionAborted(this.control.signal);
    if (isCreditPaymentPlan(this.assignment.run.workflow.plan) &&
        this.context.creditPaymentReceipt?.checkoutId !== this.context.checkout?.id)
      throw new Error('额度付款缺少本单的确认回执');
    this.paid = true;
    await this.command('finish', { status: 'paid', context: this.context });
    await this.cleanup();
  }
  private async cleanup() {
    return executionOperation(this.control.signal, () => cleanupExecution(this.services));
  }
}
