import test from 'node:test';
import assert from 'node:assert/strict';
import {
  acceptLanguage,
  acceptedClientHints,
  assertDeviceContinuity,
  browserTimezoneOffset,
  CHROME_MAJOR,
  countrySettings,
  createDeviceProfile,
  describeEnvironment,
  deviceProfileOf,
  environmentFingerprint,
  MACOS_PLATFORM_VERSION,
  paymentIssues,
  platformFor,
  STRIPE_JS_BUILD,
  stripeCookies,
  syncStripeCookies,
} from '../../packages/runtime/src/environment-profile.js';
import { createEnvironment } from '../../packages/runtime/src/environment.js';
import { PINNED_STRIPE_JS_BUILD } from '../../apps/worker/src/execution/stripe-client.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

test('the four layers are generated from one country record instead of four guesses', () => {
  const environment = createEnvironment('PH', 'http://user:pass@127.0.0.1:8080');
  const http = environment.http!;
  const system = environment.system!;
  const payment = environment.payment!;
  const stripe = environment.stripe!;

  // http：画像 id、UA 串与 UA-CH 的版本必须是同一个主版本。
  assert.equal(http.profile, 'chrome_' + CHROME_MAJOR);
  assert.equal(environment.profile, http.profile);
  assert.ok(environment.userAgent.includes('Chrome/' + CHROME_MAJOR + '.0.0.0'));
  assert.ok(http.lowEntropyHints['sec-ch-ua'].includes('"Google Chrome";v="' + CHROME_MAJOR + '"'));
  assert.ok(http.highEntropyHints['sec-ch-ua-full-version-list'].includes(http.fullVersion));
  assert.deepEqual(http.alpn, ['h2', 'http/1.1']);
  assert.equal(http.acceptEncoding, environment.headers['accept-encoding']);
  assert.equal(http.acceptLanguage, environment.headers['accept-language']);

  // system：桌面 Windows 的形状，屏幕可用区扣掉任务栏。
  assert.equal(system.platform, 'Win32');
  assert.equal(system.maxTouchPoints, 0);
  assert.equal(system.bitness, '64');
  assert.ok(system.hardwareConcurrency >= 4);
  assert.ok(system.deviceMemory >= 8);
  assert.equal(environment.screen!.availHeight, environment.screen!.height - 40);
  assert.match(system.webgl.renderer, /^ANGLE \(/);

  // payment：国家、币种、时区一起决定，PH 只能报 PHP 与 Asia/Manila。
  assert.equal(payment.country, 'PH');
  assert.equal(payment.currency, 'PHP');
  assert.equal(environment.timezone, 'Asia/Manila');
  assert.equal(browserTimezoneOffset(environment.timezone), -480);

  // stripe：build 与 Stripe.js 的常量同源，设备 Cookie 就是环境里的设备号。
  assert.equal(stripe.jsBuild, PINNED_STRIPE_JS_BUILD);
  assert.equal(stripe.jsBuild, STRIPE_JS_BUILD);
  assert.equal(stripe.cookieScope, '.stripe.com');
  const mid = environment.cookies.find((cookie) => cookie.name === '__stripe_mid')!;
  const sid = environment.cookies.find((cookie) => cookie.name === '__stripe_sid')!;
  assert.equal(mid.value, environment.stripeIds.muid);
  assert.equal(sid.value, environment.stripeIds.sid);
  assert.equal(mid.domain, '.stripe.com');
  assert.equal(mid.secure, true);
  assert.equal(mid.sameSite, 'none');
  assert.ok((sid.expires || 0) < (mid.expires || 0));
  assert.match(environment.stripeIds.guid, UUID);
});

test('a non-English market keeps its own language instead of a hardcoded en-US', () => {
  const jp = createEnvironment('JP', '');
  assert.equal(jp.locale, 'ja-JP');
  assert.deepEqual(jp.languages, ['ja-JP', 'ja', 'en-US', 'en']);
  assert.equal(jp.headers['accept-language'], 'ja-JP,ja;q=0.9,en-US;q=0.8,en;q=0.7');
  assert.equal(jp.payment!.currency, 'JPY');
  assert.equal(jp.timezone, 'Asia/Tokyo');
  assert.equal(browserTimezoneOffset(jp.timezone), -540);

  const us = createEnvironment('US', '');
  assert.equal(us.headers['accept-language'], 'en-US,en;q=0.9');
  assert.equal(us.payment!.currency, 'USD');
});

test('the order device ids never repeat across environments but the cookies follow each one', () => {
  const first = createEnvironment('PH', '');
  const second = createEnvironment('PH', '');
  assert.notDeepEqual(first.stripeIds, second.stripeIds);
  for (const environment of [first, second]) {
    assert.equal(
      environment.cookies.find((cookie) => cookie.name === '__stripe_mid')!.value,
      environment.stripeIds.muid,
    );
  }
});

test('syncing a minted device rewrites the Stripe cookies and leaves login cookies alone', () => {
  const environment = createEnvironment('PH', '');
  environment.cookies.push({ name: 'oai-did', value: environment.deviceId, domain: 'chatgpt.com' });
  const minted = {
    muid: '9a1e85d3-07b3-457e-9b94-a363e3b27e52290126',
    guid: 'c122f4d9-c690-450e-a8bd-fa05a5f4c4563ab497',
    sid: 'ebbd1f45-1735-4d9c-a2d7-83c400a7c5b3aa408d',
  };
  const synced = syncStripeCookies(environment.cookies, minted, 1_800_000_000_000);
  assert.equal(synced.filter((cookie) => cookie.name === '__stripe_mid').length, 1);
  assert.equal(synced.filter((cookie) => cookie.name === '__stripe_sid').length, 1);
  assert.equal(synced.find((cookie) => cookie.name === '__stripe_mid')!.value, minted.muid);
  assert.equal(synced.find((cookie) => cookie.name === '__stripe_sid')!.value, minted.sid);
  assert.ok(synced.some((cookie) => cookie.name === 'oai-did'));
  // 幂等：再同步一次不追加第二对。
  const again = syncStripeCookies(synced, minted, 1_800_000_000_000);
  assert.equal(again.length, synced.length);
  assert.deepEqual(
    stripeCookies(minted, 1_800_000_000_000).map((cookie) => cookie.name).sort(),
    ['__stripe_mid', '__stripe_sid'],
  );
});

test('accept-language keeps the browser shape and dedupes the language list', () => {
  assert.equal(acceptLanguage(['en-US', 'en']), 'en-US,en;q=0.9');
  assert.equal(acceptLanguage(['de-DE', 'de', 'en-US', 'en']), 'de-DE,de;q=0.9,en-US;q=0.8,en;q=0.7');
});

test('high-entropy client hints only ride a request whose origin asked for them', () => {
  const environment = createEnvironment('PH', '');
  assert.deepEqual(acceptedClientHints(environment.http, []), {});
  assert.deepEqual(
    Object.keys(acceptedClientHints(environment.http, ['Sec-CH-UA-Platform-Version', 'unknown-hint'])),
    ['sec-ch-ua-platform-version'],
  );
  // 低熵提示永远是请求的一部分，不看 Accept-CH。
  assert.equal(environment.headers['sec-ch-ua-platform'], '"Windows"');
  assert.equal(environment.headers['sec-ch-ua-mobile'], '?0');
});

test('billing that disagrees with the exit is reported per layer, not as one vague message', () => {
  const settings = countrySettings('PH');
  assert.deepEqual(
    paymentIssues(
      {
        name: 'Ana Reyes',
        country: 'PH',
        postalCode: '1000',
        phone: '+63 917 555 0100',
        state: 'Metro Manila',
      },
      settings,
    ),
    [],
  );
  const issues = paymentIssues(
    { name: '', country: 'US', postalCode: '94107', phone: '+1 415 555 0100', state: '' },
    settings,
  );
  assert.ok(issues.some((issue) => /账单国家 US/.test(issue)));
  assert.ok(issues.some((issue) => /邮编 94107/.test(issue)));
  assert.ok(issues.some((issue) => /区号不是 \+63/.test(issue)));
  assert.ok(issues.some((issue) => /持卡人姓名/.test(issue)));
  // 邮编可选的市场（HK/AE）不因缺邮编报错。
  assert.deepEqual(paymentIssues({ name: 'Chan Tai Man', country: 'HK' }, countrySettings('HK')), []);
});

test('a complete environment describes itself and fingerprints every layer', () => {
  const environment = createEnvironment('PH', '');
  const summary = describeEnvironment(environment);
  assert.equal(summary.currency, 'PHP');
  assert.equal(summary.client, 'chrome_' + CHROME_MAJOR + ' / ' + environment.http!.fullVersion);
  assert.match(summary.gpu!, /^ANGLE \(/);

  const fingerprint = environmentFingerprint(environment);
  assert.match(fingerprint, /^[0-9a-f]{16}$/);
  assert.equal(environmentFingerprint(environment), fingerprint);
  assert.notEqual(
    environmentFingerprint({ ...environment, payment: { ...environment.payment!, currency: 'USD' } }),
    fingerprint,
  );
});

test('a macOS device reports a Mac profile instead of a Windows one', () => {
  const device = createDeviceProfile('PH', 'macos', 'acct-1');
  const environment = createEnvironment('PH', 'http://proxy.invalid:8080', device);
  assert.equal(environment.platform, 'macos');
  assert.equal(environment.profile, 'chrome_' + CHROME_MAJOR);
  assert.match(environment.userAgent, /^Mozilla\/5\.0 \(Macintosh; Intel Mac OS X 10_15_7\)/);
  assert.equal(environment.headers['sec-ch-ua-platform'], '"macOS"');
  assert.equal(environment.http!.highEntropyHints['sec-ch-ua-arch'], '"arm"');
  assert.equal(environment.http!.highEntropyHints['sec-ch-ua-platform-version'], '"' + MACOS_PLATFORM_VERSION + '"');
  // macOS 不发 wow64，Windows 才发。
  assert.equal('sec-ch-ua-wow64' in environment.http!.highEntropyHints, false);
  assert.equal(environment.system!.platform, 'MacIntel');
  assert.equal(environment.system!.colorDepth, 30);
  assert.match(environment.system!.webgl.renderer, /ANGLE Metal Renderer|Intel\(R\) Iris/);
  assert.ok(environment.screen!.availHeight! < environment.screen!.height);
  // 屏幕仍是 Retina 的 CSS 像素，不是虚拟放大后的物理像素。
  assert.ok(environment.viewport!.width <= environment.screen!.width);
});

test('the same account keeps one device across orders and only the session id rotates', () => {
  const device = createDeviceProfile('PH', platformFor('acme/owner'), 'acme/owner');
  const first = createEnvironment('PH', 'http://proxy.invalid:8080', device);
  const second = createEnvironment('PH', 'http://proxy.invalid:8081', device);
  assert.equal(first.deviceId, second.deviceId);
  assert.equal(first.deviceId, device.deviceId);
  assert.equal(first.platform, second.platform);
  assert.deepEqual(first.system, second.system);
  assert.deepEqual(first.screen, second.screen);
  assert.equal(first.locale, second.locale);
  assert.equal(first.timezone, second.timezone);
  // 出口与会话仍然每次不同：换代理、换环境 id、换 __stripe_sid。
  assert.notEqual(first.id, second.id);
  assert.equal(first.stripeIds.muid, second.stripeIds.muid);
  assert.equal(first.stripeIds.guid, second.stripeIds.guid);
  assert.notEqual(first.stripeIds.sid, second.stripeIds.sid);
  assert.notEqual(
    first.cookies.find((cookie) => cookie.name === '__stripe_sid')!.value,
    second.cookies.find((cookie) => cookie.name === '__stripe_sid')!.value,
  );
  assert.equal(
    first.cookies.find((cookie) => cookie.name === '__stripe_mid')!.value,
    second.cookies.find((cookie) => cookie.name === '__stripe_mid')!.value,
  );
});

test('a device round-trips through its persisted profile and rejects drift', () => {
  const device = createDeviceProfile('PH', 'windows', 'acme');
  const environment = createEnvironment('PH', '', device);
  const stored = deviceProfileOf(environment);
  assert.equal(stored.fingerprint, device.fingerprint);
  assert.equal(stored.deviceId, environment.deviceId);
  assert.equal(stored.stripeMuid, environment.stripeIds.muid);
  assert.doesNotThrow(() => assertDeviceContinuity(device, environment));

  const drifted = createEnvironment('PH', '', createDeviceProfile('PH', 'windows'));
  assert.throws(() => assertDeviceContinuity(device, drifted), { code: 'ENVIRONMENT_DEVICE_DRIFT' });
});

test('the platform follows the account key instead of a coin flip per order', () => {
  const keys = ['acct-a', 'acct-b', 'acct-c', 'acct-d', 'acct-e', 'acme/owner', 'zmr'];
  for (const key of keys) {
    assert.equal(platformFor(key), platformFor(key));
    const device = createDeviceProfile('PH', platformFor(key), key);
    assert.equal(createEnvironment('PH', '', device).platform, platformFor(key));
  }
  assert.ok(keys.some((key) => platformFor(key) === 'macos'));
  assert.ok(keys.some((key) => platformFor(key) === 'windows'));
});

