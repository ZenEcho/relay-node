import { createHash, randomInt, randomUUID } from 'node:crypto';
import type {
  Cookie,
  EnvironmentHttpProfile,
  EnvironmentPaymentProfile,
  EnvironmentStripeProfile,
  EnvironmentSystemProfile,
} from '../../contracts/src/execution.js';
import { billingPostalCodeOptional } from '../../rules/src/billing.js';

// 一个订单的"环境"不是一组可以各自随机取值的指纹字段，而是四层互相咬合的事实：
//
//   http    外层握手与请求形状：TLS/H2 画像 id、ALPN、编码、语言、UA-CH 提示集
//   system  浏览器自报的系统事实：平台、内核版本、CPU/内存、屏幕、GPU、字体、网络
//   payment 这笔钱的事实：账单国家、币种、邮编形状、电话区号、税区
//   stripe  Stripe 侧要的事实：js build、API 版本、设备三元组与它的 Cookie 作用域
//
// 任意两层互相矛盾就是支付风控读到的 "unusual activity"：出口在 PH 而浏览器报
// UTC、UA 说 Chrome 146 而 UA-CH 高熵提示缺失、m.stripe.com 铸了设备号却没有
// 对应 __stripe_mid、账单邮编是 1000 而币种是 USD。所以四层在这里一次生成，
// 由 createEnvironment 分发，再由 stripeDeviceEnvelope / paymentIssues 回读校验：
// 一处改动，四处同源。

/** Chrome 主版本：必须与 transport 的 TLS/H2 画像（profiles.Chrome_146）同源。 */
export const CHROME_MAJOR = '146';
/**
 * Chrome 从 M110 起把 UA 串里的次版本/补丁号脱敏成 0.0.0，真实 build 只出现在
 * UA-CH 的 sec-ch-ua-full-version-list 里。UA 串写 146.0.0.0 是对的（这正是
 * Chrome 的脱敏形状），缺了高熵提示才自相矛盾。
 */
export const CHROME_FULL_VERSION = '146.0.7632.68';
/** Windows 11 23H2 在 UA-CH 里的 platform-version。 */
export const WINDOWS_PLATFORM_VERSION = '15.0.0';
/** macOS Sequoia 15.3 在 UA-CH 里的 platform-version。 */
export const MACOS_PLATFORM_VERSION = '15.3.0';
/** Chrome 在 macOS 上把系统版本冻结成 10_15_7，UA 串里永远是这一个。 */
export const MACOS_UA_OS = '10_15_7';

export type EnvironmentPlatform = 'windows' | 'macos';
/** js.stripe.com/v3 的 build salt，每次 Stripe 写请求都会带。 */
export const STRIPE_JS_BUILD = 'a085eabb77';
/** 每次 Stripe 写请求作为 _stripe_version 提交的 API 版本。 */
export const STRIPE_API_VERSION =
  '2025-03-31.basil; checkout_server_update_beta=v1; checkout_manual_approval_preview=v1';
/** Stripe.js 把设备标识写在 .stripe.com 上，api./m./r.stripe.com 共用。 */
export const STRIPE_COOKIE_SCOPE = '.stripe.com';

type CountryRow = readonly [
  code: string,
  locale: string,
  timezone: string,
  currency: string,
  phonePrefix: string,
  postalPattern: string,
  postalSample: string,
];

// 一个国家一行：账单国家决定币种、语言、时区、电话区号与邮编形状。语言取当地
// Windows 装机的默认浏览器语言；英语市场与"英语即商用默认"的市场（PH/SG/MY/
// AE/SA/EG/IL）保持 en-US，避免把"菲律宾的美国英语"这种常见组合改成不常见的。
const COUNTRY_ROWS: readonly CountryRow[] = [
  ['PH', 'en-US', 'Asia/Manila', 'PHP', '+63', '^\\d{4}$', '1000'],
  ['US', 'en-US', 'America/New_York', 'USD', '+1', '^\\d{5}(-\\d{4})?$', '10001'],
  ['CA', 'en-CA', 'America/Toronto', 'CAD', '+1', '^[A-Z]\\d[A-Z] ?\\d[A-Z]\\d$', 'M5V 2T6'],
  ['GB', 'en-GB', 'Europe/London', 'GBP', '+44', '^[A-Z]{1,2}\\d[A-Z\\d]? ?\\d[A-Z]{2}$', 'SW1A 1AA'],
  ['AU', 'en-AU', 'Australia/Sydney', 'AUD', '+61', '^\\d{4}$', '2000'],
  ['NZ', 'en-NZ', 'Pacific/Auckland', 'NZD', '+64', '^\\d{4}$', '1010'],
  ['IE', 'en-IE', 'Europe/Dublin', 'EUR', '+353', '^[A-Z]\\d{2} ?[A-Z0-9]{4}$', 'D02 X285'],
  ['ZA', 'en-ZA', 'Africa/Johannesburg', 'ZAR', '+27', '^\\d{4}$', '0001'],
  ['NG', 'en-NG', 'Africa/Lagos', 'NGN', '+234', '^\\d{6}$', '100001'],
  ['IN', 'en-IN', 'Asia/Kolkata', 'INR', '+91', '^\\d{6}$', '110001'],
  ['SG', 'en-US', 'Asia/Singapore', 'SGD', '+65', '^\\d{6}$', '018956'],
  ['MY', 'en-US', 'Asia/Kuala_Lumpur', 'MYR', '+60', '^\\d{5}$', '50000'],
  ['AE', 'en-US', 'Asia/Dubai', 'AED', '+971', '^$', ''],
  ['SA', 'en-US', 'Asia/Riyadh', 'SAR', '+966', '^\\d{5}(-\\d{4})?$', '11564'],
  ['EG', 'en-US', 'Africa/Cairo', 'EGP', '+20', '^\\d{5}$', '11511'],
  ['IL', 'en-US', 'Asia/Jerusalem', 'ILS', '+972', '^\\d{5,7}$', '6100000'],
  ['JP', 'ja-JP', 'Asia/Tokyo', 'JPY', '+81', '^\\d{3}-?\\d{4}$', '100-0001'],
  ['KR', 'ko-KR', 'Asia/Seoul', 'KRW', '+82', '^\\d{5}$', '04524'],
  ['HK', 'zh-HK', 'Asia/Hong_Kong', 'HKD', '+852', '^$', ''],
  ['TW', 'zh-TW', 'Asia/Taipei', 'TWD', '+886', '^\\d{3}(\\d{2,3})?$', '100'],
  ['TH', 'th-TH', 'Asia/Bangkok', 'THB', '+66', '^\\d{5}$', '10110'],
  ['ID', 'id-ID', 'Asia/Jakarta', 'IDR', '+62', '^\\d{5}$', '10110'],
  ['VN', 'vi-VN', 'Asia/Ho_Chi_Minh', 'VND', '+84', '^\\d{5,6}$', '100000'],
  ['BR', 'pt-BR', 'America/Sao_Paulo', 'BRL', '+55', '^\\d{5}-?\\d{3}$', '01310-100'],
  ['MX', 'es-MX', 'America/Mexico_City', 'MXN', '+52', '^\\d{5}$', '01000'],
  ['AR', 'es-AR', 'America/Argentina/Buenos_Aires', 'ARS', '+54', '^[A-Z]?\\d{4}[A-Z]{0,3}$', 'C1000'],
  ['CL', 'es-CL', 'America/Santiago', 'CLP', '+56', '^\\d{7}$', '8320000'],
  ['CO', 'es-CO', 'America/Bogota', 'COP', '+57', '^\\d{6}$', '110111'],
  ['TR', 'tr-TR', 'Europe/Istanbul', 'TRY', '+90', '^\\d{5}$', '06050'],
  ['DE', 'de-DE', 'Europe/Berlin', 'EUR', '+49', '^\\d{5}$', '10115'],
  ['FR', 'fr-FR', 'Europe/Paris', 'EUR', '+33', '^\\d{5}$', '75001'],
  ['ES', 'es-ES', 'Europe/Madrid', 'EUR', '+34', '^\\d{5}$', '28001'],
  ['IT', 'it-IT', 'Europe/Rome', 'EUR', '+39', '^\\d{5}$', '00100'],
  ['NL', 'nl-NL', 'Europe/Amsterdam', 'EUR', '+31', '^\\d{4} ?[A-Z]{2}$', '1012 AB'],
  ['PT', 'pt-PT', 'Europe/Lisbon', 'EUR', '+351', '^\\d{4}-?\\d{3}$', '1000-001'],
  ['CH', 'de-CH', 'Europe/Zurich', 'CHF', '+41', '^\\d{4}$', '8001'],
  ['PL', 'pl-PL', 'Europe/Warsaw', 'PLN', '+48', '^\\d{2}-?\\d{3}$', '00-001'],
  ['SE', 'sv-SE', 'Europe/Stockholm', 'SEK', '+46', '^\\d{3} ?\\d{2}$', '111 20'],
  ['CZ', 'cs-CZ', 'Europe/Prague', 'CZK', '+420', '^\\d{3} ?\\d{2}$', '110 00'],
  ['RO', 'ro-RO', 'Europe/Bucharest', 'RON', '+40', '^\\d{6}$', '010011'],
];

const FALLBACK_ROW: CountryRow = ['US', 'en-US', 'UTC', 'USD', '+1', '^\\d{5}(-\\d{4})?$', '10001'];

export type CountrySettings = {
  code: string;
  locale: string;
  languages: string[];
  timezone: string;
  currency: string;
  phonePrefix: string;
  postalPattern: RegExp;
  postalSample: string;
  postalOptional: boolean;
};

/** navigator.languages 的形状：当地语言在前，英语兜底。 */
function languagesFor(locale: string): string[] {
  const base = locale.split('-')[0];
  const list = base === 'en' ? [locale, 'en'] : [locale, base, 'en-US', 'en'];
  return [...new Set(list)];
}

/** Accept-Language 串：第一条满权重，其后 0.9/0.8/0.7 递减。 */
export function acceptLanguage(languages: string[]): string {
  return languages
    .map((language, index) =>
      index === 0 ? language : language + ';q=' + (1 - index * 0.1).toFixed(1),
    )
    .join(',');
}

export function countrySettings(country: string): CountrySettings {
  const code = String(country || '').toUpperCase();
  const row = COUNTRY_ROWS.find((entry) => entry[0] === code) || FALLBACK_ROW;
  return {
    code: row[0],
    locale: row[1],
    languages: languagesFor(row[1]),
    timezone: row[2],
    currency: row[3],
    phonePrefix: row[4],
    postalPattern: new RegExp(row[5]),
    postalSample: row[6],
    postalOptional: billingPostalCodeOptional(row[0]) || row[5] === '^$',
  };
}

/**
 * 浏览器自报的系统事实。这里的每个值都会被 m.stripe.com 的 device 记录与商户
 * 会话风控回读，所以只取真实 Windows 桌面会出现的组合：没有 2 核的开发者机，
 * 也没有 32 GB 内存配核显的服务器。
 */
export function systemProfile(platform: EnvironmentPlatform = 'windows'): EnvironmentSystemProfile {
  const windowsGpus = [
    ['Google Inc. (NVIDIA)', 'ANGLE (NVIDIA, NVIDIA GeForce RTX 3060 Direct3D11 vs_5_0 ps_5_0, D3D11)'],
    ['Google Inc. (NVIDIA)', 'ANGLE (NVIDIA, NVIDIA GeForce GTX 1650 Direct3D11 vs_5_0 ps_5_0, D3D11)'],
    ['Google Inc. (Intel)', 'ANGLE (Intel, Intel(R) UHD Graphics 630 Direct3D11 vs_5_0 ps_5_0, D3D11)'],
    ['Google Inc. (Intel)', 'ANGLE (Intel, Intel(R) Iris(R) Xe Graphics Direct3D11 vs_5_0 ps_5_0, D3D11)'],
    ['Google Inc. (AMD)', 'ANGLE (AMD, AMD Radeon RX 6600 Direct3D11 vs_5_0 ps_5_0, D3D11)'],
  ] as const;
  // Apple Silicon 报的是 Metal 渲染器，Intel Mac 报的是 Intel 显卡；没有一台
  // Mac 会报 Direct3D。
  const macGpus = [
    ['Google Inc. (Apple)', 'ANGLE (Apple, ANGLE Metal Renderer: Apple M1, Unspecified Version)'],
    ['Google Inc. (Apple)', 'ANGLE (Apple, ANGLE Metal Renderer: Apple M2, Unspecified Version)'],
    ['Google Inc. (Apple)', 'ANGLE (Apple, ANGLE Metal Renderer: Apple M3, Unspecified Version)'],
    ['Google Inc. (Intel)', 'ANGLE (Intel, Intel(R) Iris(TM) Plus Graphics 655, OpenGL 4.1)'],
  ] as const;
  if (platform === 'macos') {
    const gpu = macGpus[randomInt(macGpus.length)];
    const cores = [8, 8, 10, 12];
    return {
      platform: 'MacIntel',
      osName: 'macOS 15.3',
      uaPlatformVersion: MACOS_PLATFORM_VERSION,
      architecture: gpu[1].includes('Apple') ? 'arm' : 'x86',
      bitness: '64',
      wow64: false,
      hardwareConcurrency: cores[randomInt(cores.length)],
      deviceMemory: 8,
      // macOS 的 Retina 面板报 30 位色：这是 Mac 与 Windows 最容易区分的一处。
      colorDepth: 30,
      pixelDepth: 30,
      maxTouchPoints: 0,
      webgl: { vendor: gpu[0], renderer: gpu[1] },
      // macOS 自带的字体家族集（Helvetica / SF / Menlo 一族）。
      fonts: { set: 'macos-15', count: 38 },
      connection: { effectiveType: '4g', rtt: 40, downlink: 12, saveData: false },
      doNotTrack: null,
      pdfViewer: true,
      plugins: 5,
    };
  }
  const cores = [4, 8, 8, 12, 12, 16];
  const memory = [8, 8, 16, 16];
  const gpu = windowsGpus[randomInt(windowsGpus.length)];
  return {
    platform: 'Win32',
    osName: 'Windows 11',
    uaPlatformVersion: WINDOWS_PLATFORM_VERSION,
    architecture: 'x86',
    bitness: '64',
    wow64: false,
    hardwareConcurrency: cores[randomInt(cores.length)],
    deviceMemory: memory[randomInt(memory.length)],
    colorDepth: 24,
    pixelDepth: 24,
    maxTouchPoints: 0,
    webgl: { vendor: gpu[0], renderer: gpu[1] },
    // 真实 Windows 11 桌面暴露同一组 52 个字体家族：集合是常量，数量才是
    // canvas 字体探测会读到的那个数字。
    fonts: { set: 'windows-11', count: 52 },
    connection: { effectiveType: '4g', rtt: 50, downlink: 10, saveData: false },
    doNotTrack: null,
    pdfViewer: true,
    plugins: 5,
  };
}

/** UA 串：Chrome 在 Windows 报 NT 10.0，在 macOS 永远冻结成 10_15_7。 */
export function userAgentFor(platform: EnvironmentPlatform): string {
  const tail = 'AppleWebKit/537.36 (KHTML, like Gecko) Chrome/' + CHROME_MAJOR + '.0.0.0 Safari/537.36';
  return platform === 'macos'
    ? 'Mozilla/5.0 (Macintosh; Intel Mac OS X ' + MACOS_UA_OS + ') ' + tail
    : 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) ' + tail;
}

/** 外层 HTTP 握手与请求形状。 */
export function httpProfile(
  settings: CountrySettings,
  userAgent: string,
  platform: EnvironmentPlatform = 'windows',
): EnvironmentHttpProfile {
  // UA-CH 的平台串必须与 UA 串同平台：UA 说 Macintosh 而 sec-ch-ua-platform
  // 报 "Windows"，是比缺失更明显的矛盾。
  const uaPlatform = platform === 'macos' ? '"macOS"' : '"Windows"';
  const platformVersion = platform === 'macos' ? MACOS_PLATFORM_VERSION : WINDOWS_PLATFORM_VERSION;
  const architecture = platform === 'macos' ? '"arm"' : '"x86"';
  return {
    profile: 'chrome_' + CHROME_MAJOR,
    major: CHROME_MAJOR,
    fullVersion: CHROME_FULL_VERSION,
    alpn: ['h2', 'http/1.1'],
    acceptEncoding: 'gzip, deflate, br, zstd',
    acceptLanguage: acceptLanguage(settings.languages),
    // 低熵提示：Chrome 对每个 https 源无条件发这三枚（外加 UA 与编码）。
    lowEntropyHints: {
      'user-agent': userAgent,
      'sec-ch-ua':
        '"Chromium";v="' + CHROME_MAJOR + '", "Google Chrome";v="' + CHROME_MAJOR + '", "Not-A.Brand";v="99"',
      'sec-ch-ua-mobile': '?0',
      'sec-ch-ua-platform': uaPlatform,
    },
    // 高熵提示：只有源通过 Accept-CH 索取过才发。缺了它平台/架构/内核版本对
    // 不上；无条件发出去又是 Chrome 不会做的事，所以单独存放、按源索取。
    highEntropyHints: {
      'sec-ch-ua-full-version-list':
        '"Chromium";v="' +
        CHROME_FULL_VERSION +
        '", "Google Chrome";v="' +
        CHROME_FULL_VERSION +
        '", "Not-A.Brand";v="99.0.0.0"',
      'sec-ch-ua-arch': architecture,
      'sec-ch-ua-bitness': '"64"',
      'sec-ch-ua-model': '""',
      'sec-ch-ua-platform-version': '"' + platformVersion + '"',
      // wow64 只在 Windows 上是 ?0/?1 语义；macOS 不发这一枚。
      ...(platform === 'macos' ? {} : { 'sec-ch-ua-wow64': '?0' }),
    },
  };
}

/**
 * 源在响应里用 Accept-CH 索取过高熵提示时，这一批头才随下一次导航出现。
 * 传进来的名字大小写不敏感，返回的键保持 Chrome 的小写形状。
 */
export function acceptedClientHints(
  http: EnvironmentHttpProfile | undefined,
  acceptCh: Iterable<string> = [],
): Record<string, string> {
  if (!http) return {};
  const requested = new Set([...acceptCh].map((name) => name.trim().toLowerCase()));
  return Object.fromEntries(
    Object.entries(http.highEntropyHints).filter(([name]) => requested.has(name)),
  );
}

/** 这笔钱的事实：国家决定币种，邮编与电话必须同国。 */
export function paymentProfile(settings: CountrySettings): EnvironmentPaymentProfile {
  return {
    country: settings.code,
    currency: settings.currency,
    locale: settings.locale,
    phonePrefix: settings.phonePrefix,
    postalPattern: settings.postalPattern.source,
    postalSample: settings.postalSample,
    postalOptional: settings.postalOptional,
  };
}

export function stripeProfile(): EnvironmentStripeProfile {
  return { jsBuild: STRIPE_JS_BUILD, apiVersion: STRIPE_API_VERSION, cookieScope: STRIPE_COOKIE_SCOPE };
}

/**
 * Stripe.js 落到 .stripe.com 上的两个设备 Cookie。m.stripe.com/6 铸出来的号
 * 就是写回这里的值：付款请求若在 __stripe_mid 之外另说一个设备号，Radar 读到
 * 的是"这张卡在被一个没有 Cookie 的客户端试用"。
 */
export function stripeCookies(
  ids: { muid: string; guid: string; sid: string },
  now = Date.now(),
): Cookie[] {
  const seconds = Math.floor(now / 1000);
  return [
    {
      name: '__stripe_mid',
      value: ids.muid,
      domain: STRIPE_COOKIE_SCOPE,
      path: '/',
      secure: true,
      httpOnly: true,
      sameSite: 'none',
      expires: seconds + 365 * 86400,
    },
    {
      name: '__stripe_sid',
      value: ids.sid,
      domain: STRIPE_COOKIE_SCOPE,
      path: '/',
      secure: true,
      httpOnly: true,
      sameSite: 'none',
      expires: seconds + 1800,
    },
  ];
}

/** 用给定的设备三元组覆盖 Cookie 罐里的 Stripe 设备 Cookie（幂等）。 */
export function syncStripeCookies(
  cookies: Cookie[],
  ids: { muid: string; guid: string; sid: string },
  now = Date.now(),
): Cookie[] {
  const names = new Set(['__stripe_mid', '__stripe_sid']);
  return [...cookies.filter((cookie) => !names.has(cookie.name)), ...stripeCookies(ids, now)];
}

/** 浏览器 getTimezoneOffset()：分钟，西为正（Asia/Manila → -480）。 */
export function browserTimezoneOffset(timeZone?: string, now = Date.now()): number {
  try {
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone: timeZone || 'UTC',
      timeZoneName: 'longOffset',
    }).formatToParts(new Date(now));
    const name = parts.find((part) => part.type === 'timeZoneName')?.value || '';
    const match = /^GMT([+-])(\d{2}):?(\d{2})?$/.exec(name);
    if (!match) return 0;
    const minutes = Number(match[2]) * 60 + Number(match[3] || 0);
    return match[1] === '-' ? minutes : -minutes;
  } catch {
    return 0;
  }
}

/**
 * 账单与环境的差异清单。空数组代表四层齐了；非空时每一行都是上游风控能直接
 * 读到的不一致，节点据此记日志，而不是把一张卡送进已经注定被拒的请求。
 */
export function paymentIssues(
  billing:
    | { country?: string; postalCode?: string; phone?: string; state?: string; name?: string }
    | null
    | undefined,
  settings: CountrySettings,
): string[] {
  if (!billing) return [];
  const issues: string[] = [];
  const country = String(billing.country || '').toUpperCase();
  if (country && country !== settings.code)
    issues.push('账单国家 ' + country + ' 与本单出口国家 ' + settings.code + ' 不一致');
  const postal = String(billing.postalCode || '').trim();
  if (!postal && !settings.postalOptional) issues.push('账单缺少邮编');
  else if (postal && !settings.postalPattern.test(postal))
    issues.push('账单邮编 ' + postal + ' 不符合 ' + settings.code + ' 的形状');
  const phone = String(billing.phone || '').replace(/[\s()-]/g, '');
  if (phone && settings.phonePrefix && !phone.startsWith(settings.phonePrefix))
    issues.push('账单电话区号不是 ' + settings.phonePrefix);
  if (settings.code === 'US' && !String(billing.state || '').trim()) issues.push('美国账单缺少州');
  if (!String(billing.name || '').trim()) issues.push('账单缺少持卡人姓名');
  return issues;
}

/** 供日志与测试使用的紧凑摘要：四层各自的一句话事实。 */
export function describeEnvironment(environment: {
  country?: string;
  locale?: string;
  timezone?: string;
  screen?: { width: number; height: number };
  http?: EnvironmentHttpProfile;
  system?: EnvironmentSystemProfile;
  payment?: EnvironmentPaymentProfile;
  stripe?: EnvironmentStripeProfile;
}) {
  return {
    country: environment.country,
    locale: environment.locale,
    timezone: environment.timezone,
    language: environment.http?.acceptLanguage,
    client: environment.http ? environment.http.profile + ' / ' + environment.http.fullVersion : undefined,
    screen: environment.screen ? environment.screen.width + 'x' + environment.screen.height : undefined,
    cores: environment.system?.hardwareConcurrency,
    memory: environment.system?.deviceMemory,
    gpu: environment.system?.webgl.renderer,
    currency: environment.payment?.currency,
    stripe: environment.stripe?.jsBuild,
  };
}

/** 同一份环境重放两次必须得到同一个指纹：四层里任何一层变了都会变。 */
export function environmentFingerprint(environment: {
  userAgent?: string;
  locale?: string;
  timezone?: string;
  screen?: { width: number; height: number };
  viewport?: { width: number; height: number; dpr: number };
  system?: EnvironmentSystemProfile;
  payment?: EnvironmentPaymentProfile;
}): string {
  const material = JSON.stringify([
    environment.userAgent,
    environment.locale,
    environment.timezone,
    environment.screen,
    environment.viewport,
    environment.system?.hardwareConcurrency,
    environment.system?.deviceMemory,
    environment.system?.webgl.renderer,
    environment.payment?.currency,
  ]);
  return createHash('sha256').update(material).digest('hex').slice(0, 16);
}

/**
 * 一台设备的档案。设备层按账号冻结：跨单、跨重试都用同一份，只有出口 IP 和
 * 会话级凭据会变。字段都是"一个真人不会每三分钟换一次"的东西。
 */
export type DeviceProfile = {
  /** 控制台的账号键（控制台自己定），节点只用它做日志与指纹盐。 */
  key?: string;
  platform: EnvironmentPlatform;
  deviceId: string;
  stripeGuid: string;
  stripeMuid: string;
  locale: string;
  languages: string[];
  timezone: string;
  screen: { width: number; height: number; availWidth: number; availHeight: number };
  viewport: { width: number; height: number; dpr: number };
  system: EnvironmentSystemProfile;
  /** 设备层的合成指纹；控制台每次派发前用它判断"还是不是同一台设备"。 */
  fingerprint: string;
};

// macOS 上的窗口尺寸：Retina 下这些数字本身就是 CSS 像素（dpr 2），菜单栏占
// 掉 25px，浏览器自己再占掉标签栏那一截。
const MAC_VIEWPORTS = [
  { screen: { width: 1512, height: 982 }, viewport: { width: 1512, height: 900, dpr: 2 } },
  { screen: { width: 1440, height: 900 }, viewport: { width: 1440, height: 812, dpr: 2 } },
  { screen: { width: 1728, height: 1117 }, viewport: { width: 1728, height: 1032, dpr: 2 } },
  { screen: { width: 2560, height: 1440 }, viewport: { width: 1707, height: 960, dpr: 1 } },
];
const WINDOWS_VIEWPORTS = [
  { screen: { width: 1920, height: 1080 }, viewport: { width: 1536, height: 864, dpr: 1 } },
  { screen: { width: 1920, height: 1080 }, viewport: { width: 1920, height: 969, dpr: 1 } },
  { screen: { width: 1536, height: 864 }, viewport: { width: 1536, height: 730, dpr: 1.25 } },
  { screen: { width: 2560, height: 1440 }, viewport: { width: 1536, height: 826, dpr: 1 } },
  { screen: { width: 1366, height: 768 }, viewport: { width: 1366, height: 657, dpr: 1 } },
];

/**
 * 账号 → 平台。同一个账号永远落到同一个平台，否则"这台笔记本"会换牌子。
 * 权重按市场里真实桌面占比给：Windows 为主，Mac 占少数。
 */
export function platformFor(key: string): EnvironmentPlatform {
  const digest = createHash('sha256').update(String(key || '')).digest();
  return digest[0] % 5 === 0 ? 'macos' : 'windows';
}

function frameFor(platform: EnvironmentPlatform) {
  const frames = platform === 'macos' ? MAC_VIEWPORTS : WINDOWS_VIEWPORTS;
  const frame = frames[randomInt(frames.length)];
  return {
    screen: {
      ...frame.screen,
      availWidth: frame.screen.width,
      // Windows 任务栏 40px / macOS 菜单栏 25px。
      availHeight: frame.screen.height - (platform === 'macos' ? 25 : 40),
    },
    viewport: frame.viewport,
  };
}

/** 设备层指纹：设备身份 + 系统形状 + 语言时区，不含出口与会话。 */
export function deviceFingerprint(device: {
  deviceId: string;
  platform: EnvironmentPlatform;
  screen: { width: number; height: number };
  viewport: { width: number; height: number; dpr: number };
  system: EnvironmentSystemProfile;
  locale: string;
  timezone: string;
}): string {
  const material = JSON.stringify([
    device.deviceId,
    device.platform,
    device.screen,
    device.viewport,
    device.system.hardwareConcurrency,
    device.system.deviceMemory,
    device.system.colorDepth,
    device.system.webgl.renderer,
    device.system.fonts.set,
    device.locale,
    device.timezone,
  ]);
  return createHash('sha256').update(material).digest('hex').slice(0, 16);
}

/** 新建一台设备。一个账号只建一次，之后一直复用。 */
export function createDeviceProfile(
  country: string,
  platform: EnvironmentPlatform = 'windows',
  key?: string,
): DeviceProfile {
  const settings = countrySettings(country);
  const frame = frameFor(platform);
  const system = systemProfile(platform);
  const device: DeviceProfile = {
    ...(key ? { key } : {}),
    platform,
    deviceId: randomUUID(),
    stripeGuid: randomUUID(),
    stripeMuid: randomUUID(),
    locale: settings.locale,
    languages: settings.languages,
    timezone: settings.timezone,
    screen: frame.screen,
    viewport: frame.viewport,
    system,
    fingerprint: '',
  };
  device.fingerprint = deviceFingerprint(device);
  return device;
}

/** 从环境里取回设备层，供控制台持久化或与存档比对。 */
export function deviceProfileOf(environment: {
  deviceId: string;
  platform?: EnvironmentPlatform;
  locale?: string;
  languages?: string[];
  timezone?: string;
  screen?: { width: number; height: number; availWidth?: number; availHeight?: number };
  viewport?: { width: number; height: number; dpr: number };
  system?: EnvironmentSystemProfile;
  stripeIds: { guid: string; muid: string; sid: string };
}): DeviceProfile {
  const platform = environment.platform || 'windows';
  const screen = environment.screen ?? { width: 1920, height: 1080 };
  const viewport = environment.viewport ?? { width: 1536, height: 864, dpr: 1 };
  const system = environment.system ?? systemProfile(platform);
  const device: DeviceProfile = {
    platform,
    deviceId: environment.deviceId,
    stripeGuid: environment.stripeIds.guid,
    stripeMuid: environment.stripeIds.muid,
    locale: environment.locale || 'en-US',
    languages: environment.languages || ['en-US', 'en'],
    timezone: environment.timezone || 'UTC',
    screen: {
      width: screen.width,
      height: screen.height,
      availWidth: screen.availWidth ?? screen.width,
      availHeight: screen.availHeight ?? screen.height - (platform === 'macos' ? 25 : 40),
    },
    viewport,
    system,
    fingerprint: '',
  };
  device.fingerprint = deviceFingerprint(device);
  return device;
}

/**
 * 派发前的一致性检查：存档里的设备与这次要跑的环境必须是同一台，否则宁可
 * 不派发。这是把"设备漂移"从静默信号变成显式错误的地方。
 */
export function assertDeviceContinuity(
  device: DeviceProfile,
  environment: { platform?: EnvironmentPlatform } & Parameters<typeof deviceProfileOf>[0],
) {
  const current = deviceProfileOf(environment);
  if (current.deviceId !== device.deviceId) {
    throw Object.assign(new Error('本单环境与账号设备不符：deviceId 已漂移'), {
      code: 'ENVIRONMENT_DEVICE_DRIFT',
      expected: device.deviceId,
      actual: current.deviceId,
    });
  }
  if (current.fingerprint !== device.fingerprint) {
    throw Object.assign(new Error('本单环境与账号设备不符：设备层指纹已漂移'), {
      code: 'ENVIRONMENT_DEVICE_DRIFT',
      expected: device.fingerprint,
      actual: current.fingerprint,
    });
  }
  return current;
}

