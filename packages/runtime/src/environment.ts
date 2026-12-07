import { randomUUID } from 'node:crypto';
import type { Environment } from '../../contracts/src/execution.js';
import {
  acceptLanguage,
  countrySettings,
  createDeviceProfile,
  type DeviceProfile,
  httpProfile,
  paymentProfile,
  stripeCookies,
  stripeProfile,
  userAgentFor,
} from './environment-profile.js';

// Wire order captured from a real Chrome 158 here (local HTTP/2 listener, XHR
// and cross-origin fetch): request-set headers first, then the browser block.
// Chrome's own sequence is not the classic alphabetical-looking one older
// fingerprint writeups describe and it shifts with the header set, so treat this
// as one plausible permutation — what actually matters is that it is never the
// lexicographic default the native helper would otherwise emit.
const CHROME_HEADER_ORDER = [
  'content-length',
  'sec-ch-ua-platform',
  'user-agent',
  'sec-ch-ua',
  'content-type',
  'sec-ch-ua-mobile',
  'accept',
  'origin',
  'sec-fetch-site',
  'sec-fetch-mode',
  'sec-fetch-dest',
  'referer',
  'accept-encoding',
  'accept-language',
  'priority',
];
// Headers the caller sets (authorization, x-openai-*, oai-*) lead the batch in
// every capture. 'content-length' never reaches the header map because the
// transport derives it from the body, but it still holds the first slot.
export function chromeHeaderOrder(names: string[]): string[] {
  const present = new Set(names.map((name) => name.toLowerCase()));
  present.add('content-length');
  const custom = [...present].filter((name) => !CHROME_HEADER_ORDER.includes(name)).sort();
  const ordered = CHROME_HEADER_ORDER.filter((name) => present.has(name));
  const browserBlock = ordered.indexOf('sec-ch-ua-platform');
  const head = browserBlock === -1 ? ordered.slice(0, 1) : ordered.slice(0, browserBlock);
  const tail = browserBlock === -1 ? ordered.slice(1) : ordered.slice(browserBlock);
  return [...head, ...custom, ...tail];
}

/**
 * 一次执行的环境 = 一台设备（按账号冻结）+ 这一单的出口与会话。
 *
 * 传 device 就复用它的设备层：同一个 deviceId、同一对 Stripe muid/guid、同一
 * 组屏幕/GPU/语言/时区。只有三样东西每次新生成：环境的 id（日志与 proxy
 * session 的主键）、Stripe 的 __stripe_sid（30 分钟的会话号）、以及出口本身。
 * 不传 device 才新建一台（控制台首次见到这个账号时用）。
 */
export function createEnvironment(
  country: string,
  proxyUrl: string,
  device?: DeviceProfile,
): Environment {
  const settings = countrySettings(country);
  // 语言/时区跟设备走，不跟订单国家走：一台马尼拉的笔记本不会因为买了一张
  // 美国单就变成纽约时间。订单国家与设备市场不一致是要显式报出来的事。
  const profile = device || createDeviceProfile(settings.code, 'windows');
  const userAgent = userAgentFor(profile.platform);
  const http = httpProfile(settings, userAgent, profile.platform);
  const stripeIds = {
    guid: profile.stripeGuid,
    muid: profile.stripeMuid,
    // 会话号每次执行新铸：Stripe.js 本来就在每次会话开始时换 __stripe_sid。
    sid: randomUUID(),
  };
  return {
    id: randomUUID(),
    profile: http.profile,
    platform: profile.platform,
    userAgent,
    country: settings.code,
    proxyUrl,
    networkMode: proxyUrl ? 'proxy' : 'direct',
    deviceId: profile.deviceId,
    locale: profile.locale,
    languages: profile.languages,
    timezone: profile.timezone,
    screen: profile.screen,
    viewport: profile.viewport,
    stripeIds,
    cookies: stripeCookies(stripeIds),
    headers: {
      ...http.lowEntropyHints,
      'accept-language': acceptLanguage(profile.languages),
      // Chrome 123+ 总是声明 zstd。缺了它，声明的版本和编解码器就对不上，
      // 而 transport 自己的默认值是更老的 "gzip, deflate, br"。
      'accept-encoding': http.acceptEncoding,
      // Chrome 每个 fetch/XHR 都发这枚；它属于抓到的那个请求批次。
      priority: 'u=1, i',
    },
    http,
    system: profile.system,
    payment: paymentProfile(settings),
    stripe: stripeProfile(),
  };
}
