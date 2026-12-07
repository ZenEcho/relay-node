import { createHash } from 'node:crypto';
import type { RuntimeContext } from '../../../../packages/contracts/src/execution.js';
import {
  browserTimezoneOffset,
  STRIPE_API_VERSION,
  STRIPE_JS_BUILD,
} from '../../../../packages/runtime/src/environment-profile.js';

const CHAT = 'https://chatgpt.com';
// Stripe.js stamps its build salt (`//! STRIPE_JS_BUILD_SALT`) into the bundle
// it serves from js.stripe.com/v3. Every request the browser originates carries
// it, so a payment that names a different build than the one live at checkout
// time describes a client nobody is running.
//
// Refresh with:
//   curl -s https://js.stripe.com/v3/ | grep -o 'STRIPE_JS_BUILD_SALT [a-f0-9]*'
// Observed 2026-12-03 (the loader also advertises stripe-js-v3/<same salt>).
export const PINNED_STRIPE_JS_BUILD = STRIPE_JS_BUILD;

/** 每一次 Stripe 写请求都带的 API 版本（作为表单字段 _stripe_version 提交）。 */
export const STRIPE_VERSION = STRIPE_API_VERSION;

/**
 * Stripe.js payment-user-agent for the Payment Element with a deferred intent.
 * Build 48792 of the bundle concatenates exactly these segments; the browser's
 * own user agent is not part of it.
 */
export function paymentUserAgent(build = PINNED_STRIPE_JS_BUILD): string {
  if (!/^[a-f0-9]{8,40}$/.test(build)) return paymentUserAgent(PINNED_STRIPE_JS_BUILD);
  return `stripe.js/${build}; stripe-js-v3/${build}; payment-element; deferred-intent`;
}

/**
 * The device triple the confirmation token was minted from. The charge has to
 * name the same one: a token built by a device that the confirm call never
 * mentions is the mismatch Radar reads as a stolen card being tested.
 */
export function stripeDeviceIds(context: RuntimeContext): { guid: string; muid: string; sid: string } {
  return context.stripeDevice || context.environment.stripeIds;
}

/** Attribution Stripe.js sends with both the token and the intent confirmation. */
export function paymentElementAttribution(context: RuntimeContext): Record<string, string | undefined> {
  return {
    client_session_id: context.clientSessionId,
    elements_session_id: context.elements?.id,
    elements_session_config_id: context.elements?.config_id,
    merchant_integration_source: 'elements',
    merchant_integration_subtype: 'payment-element',
    merchant_integration_version: '2021',
    payment_intent_creation_flow: 'deferred',
    payment_method_selection_flow: 'merchant_specified',
  };
}

/**
 * Milliseconds Stripe.js would report as `time_on_page`: elapsed since the
 * Elements session opened, kept inside the range a person filling in a card
 * produces. Calls without a recorded start fall back to the midpoint.
 */
export function pageDwellMs(context: RuntimeContext, now = Date.now()): number {
  const started = context.elementsAt;
  const elapsed = typeof started === 'number' && started > 0 ? now - started : 0;
  if (!elapsed) return 20000;
  return Math.min(30000, Math.max(8000, elapsed));
}

/**
 * Browser signals for m.stripe.com/6. The endpoint mints muid/guid/sid from any
 * JSON object, but the ids are worthless if the device they describe is empty:
 * Stripe keeps the record and later scores the charge against it, so the record
 * should say where and how the order's browser was actually running.
 */
export function stripeDeviceEnvelope(context: RuntimeContext, now = Date.now()): Record<string, unknown> {
  const environment = context.environment || ({} as RuntimeContext['environment']);
  const checkout = context.checkout;
  const page = checkout
    ? `${CHAT}/checkout/${checkout.processor_entity || 'openai_llc'}/${checkout.id}`
    : `${CHAT}/`;
  const screen = environment.screen ?? { width: 1920, height: 1080 };
  const viewport = environment.viewport ?? { width: 1536, height: 864, dpr: 1 };
  return {
    v: '2',
    ts: now,
    url: page,
    referrer: CHAT + '/',
    title: 'ChatGPT',
    ua: environment.userAgent || '',
    lang: environment.locale || 'en-US',
    languages: environment.languages || ['en-US', 'en'],
    // What a browser reports: minutes west of UTC (Asia/Manila → -480).
    tz: browserTimezoneOffset(environment.timezone || 'UTC', now),
    sr: [screen.width, screen.height],
    vp: [viewport.width, viewport.height],
    dpr: viewport.dpr,
    // 系统层：同一份环境里 CPU/内存/色深/触点数与 GPU 必须互相说得通。留空
    // 的话 m.stripe.com 收到的是一条"没有硬件"的浏览器记录，而付款请求又
    // 声明了同一台设备。
    ...(environment.system
      ? {
          hc: environment.system.hardwareConcurrency,
          dm: environment.system.deviceMemory,
          cd: environment.system.colorDepth,
          pd: environment.system.pixelDepth,
          touch: environment.system.maxTouchPoints,
          gpu: environment.system.webgl.renderer,
          fonts: environment.system.fonts.count,
          conn: environment.system.connection.effectiveType,
        }
      : {}),
    ...(environment.http ? { ch: environment.http.fullVersion, alpn: environment.http.alpn.join(',') } : {}),
  };
}

/**
 * X-Stripe-Client-User-Agent：Stripe.js 在自家每个请求上报告的客户端描述。
 * 它和 payment_user_agent 是两个字段，缺一个就是"Stripe.js 不会发出的形状"。
 */
export function stripeClientUserAgent(environment: RuntimeContext['environment']): string {
  const system = environment?.system;
  return JSON.stringify({
    name: 'stripe.js',
    version: '3',
    lang: 'js',
    publisher: 'stripe',
    uname: environment?.userAgent || '',
    platform: system ? system.osName + ' / ' + system.architecture + '_' + system.bitness : 'Windows',
    device: system ? (system.maxTouchPoints > 0 ? 'mobile' : 'desktop') : 'desktop',
    app: null,
  });
}

/** 发往 api.stripe.com 的客户端头：与 token/confirm 里提的 build 同源。 */
export function stripeHeaders(context: RuntimeContext): Record<string, string> {
  return {
    'x-stripe-client-user-agent': stripeClientUserAgent(context.environment),
  };
}

/**
 * Deterministic idempotency key for a Stripe write. A replay of the same
 * execution (node restart, lease hand-off, console re-dispatch of the same run)
 * sends the same inputs and therefore the same key, so Stripe returns the first
 * result instead of charging again. A genuinely different attempt (new card,
 * new confirmation token, new intent) differs in the inputs and gets its own
 * key — that is what keeps a card replacement possible.
 */
export function idempotencyKey(...parts: Array<string | number | undefined>): string {
  const material = parts.map((part) => String(part ?? '')).join('|');
  return 'relay-' + createHash('sha256').update(material).digest('hex').slice(0, 32);
}
