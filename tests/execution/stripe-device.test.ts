import test from 'node:test';
import assert from 'node:assert/strict';
import { UpstreamError } from '../../apps/worker/src/execution/http-utils.js';
import { issueStripeDevice } from '../../apps/worker/src/execution/stripe-device.js';
import { createEnvironment } from '../../packages/runtime/src/environment.js';

const ISSUED = {
  muid: '9a1e85d3-07b3-457e-9b94-a363e3b27e52290126',
  guid: 'c122f4d9-c690-450e-a8bd-fa05a5f4c4563ab497',
  sid: 'ebbd1f45-1735-4d9c-a2d7-83c400a7c5b3aa408d',
};

function fixture(overrides: Record<string, any> = {}) {
  const logs: any[] = [];
  const requests: any[] = [];
  const context: any = {};
  const services = {
    context,
    assignment: { demo: false },
    log: async (event: any) => {
      logs.push(event);
    },
    request: async (name: string, input: any) => {
      requests.push({ name, input });
      return { status: 200, headers: {}, body: JSON.stringify(ISSUED), data: ISSUED };
    },
    ...overrides,
  };
  return { services: services as any, context, logs, requests };
}

test('the device identity comes from m.stripe.com and is kept on the context', async () => {
  const f = fixture();
  const device = await issueStripeDevice(f.services);
  assert.deepEqual(device, ISSUED);
  assert.deepEqual(f.context.stripeDevice, ISSUED);
  assert.equal(f.requests.length, 1);
  assert.equal(f.requests[0].name, '取得 Stripe 设备标识');
  assert.equal(f.requests[0].input.url, 'https://m.stripe.com/6');
  assert.equal(f.requests[0].input.method, 'POST');
  const envelope = JSON.parse(f.requests[0].input.body);
  assert.equal(envelope.v, '2');
  assert.equal(envelope.url, 'https://chatgpt.com/');
  assert.equal(envelope.referrer, 'https://chatgpt.com/');
  assert.equal(envelope.lang, 'en-US');
  assert.deepEqual(envelope.sr, [1920, 1080]);
  assert.equal(f.logs.at(-1).status, 'succeeded');
});

test('a rejected envelope is retried with the empty object that still mints ids', async () => {
  const logged: any[] = [];
  const f = fixture({
    request: async (name: string, input: any) => {
      if (input.body === '{}') {
        return { status: 200, headers: {}, body: JSON.stringify(ISSUED), data: ISSUED };
      }
      throw new UpstreamError('HTTP 400：bad request', 400, {});
    },
  });
  const device = await issueStripeDevice(f.services);
  assert.deepEqual(device, ISSUED);
  assert.equal(f.logs.some((event: any) => event.status === 'pending'), true);
});

test('a registered device is never reissued for the same context', async () => {
  const f = fixture();
  await issueStripeDevice(f.services);
  const again = await issueStripeDevice(f.services);
  assert.deepEqual(again, ISSUED);
  assert.equal(f.requests.length, 1);
});

test('demo executions never call the upstream', async () => {
  const f = fixture({ assignment: { demo: true } });
  const device = await issueStripeDevice(f.services);
  assert.equal(device, undefined);
  assert.equal(f.requests.length, 0);
  assert.equal(f.context.stripeDevice, undefined);
});

test('an unusable payload is audited and stops for an environment rewrite', async () => {
  const f = fixture({
    request: async () => ({ status: 200, headers: {}, body: '{}', data: { muid: 'short' } }),
  });
  await assert.rejects(issueStripeDevice(f.services), (error: any) => {
    assert.equal(error.code, 'STRIPE_DEVICE_UNREGISTERED');
    assert.match(error.message, /停止付款并重写环境/);
    return true;
  });
  assert.equal(f.context.stripeDevice, undefined);
  assert.equal(f.context.environmentRewriteRequired.reason, 'stripe_device');
  assert.ok(Number.isFinite(Date.parse(f.context.environmentRewriteRequired.at)));
  assert.equal(f.logs.at(-1).status, 'failed');
  assert.match(f.logs.at(-1).error, /停止付款并重写环境/);
});

test('a transport failure never continues to payment with placeholder identifiers', async () => {
  const f = fixture({
    request: async () => {
      throw new Error('upstream transport failed');
    },
  });
  await assert.rejects(issueStripeDevice(f.services), /upstream transport failed/);
  assert.equal(f.context.stripeDevice, undefined);
  assert.equal(f.context.environmentRewriteRequired.reason, 'stripe_device');
  assert.equal(f.logs.at(-1).status, 'failed');
  assert.match(f.logs.at(-1).error, /停止付款并重写环境/);
});

test('a rejected envelope that still cannot mint also stops for an environment rewrite', async () => {
  const f = fixture({
    request: async () => {
      throw new UpstreamError('HTTP 400：bad request', 400, {});
    },
  });
  await assert.rejects(issueStripeDevice(f.services), /HTTP 400/);
  assert.equal(f.context.stripeDevice, undefined);
  assert.equal(f.context.environmentRewriteRequired.reason, 'stripe_device');
  assert.equal(f.logs.at(-1).status, 'failed');
});

test('the minted device rewrites the Stripe cookies the confirmation token will name', async () => {
  const f = fixture();
  f.context.environment = createEnvironment('PH', '');
  const before = f.context.environment.stripeIds.muid;
  const device = await issueStripeDevice(f.services);
  assert.deepEqual(device, ISSUED);
  const mid = f.context.environment.cookies.find((cookie: any) => cookie.name === '__stripe_mid');
  const sid = f.context.environment.cookies.find((cookie: any) => cookie.name === '__stripe_sid');
  assert.equal(mid.value, ISSUED.muid);
  assert.notEqual(mid.value, before);
  assert.equal(sid.value, ISSUED.sid);
  assert.equal(
    f.context.environment.cookies.filter((cookie: any) => cookie.name === '__stripe_mid').length,
    1,
  );
});
