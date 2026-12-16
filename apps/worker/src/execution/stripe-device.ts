import { syncStripeCookies } from '../../../../packages/runtime/src/environment-profile.js';
import { UpstreamError } from './http-utils.js';
import { stripeDeviceEnvelope } from './stripe-client.js';
import type { ExecutionServices } from './services.js';

// m.stripe.com mints the identifiers Stripe.js normally writes into
// __stripe_mid/__stripe_sid. The response is server-generated, so a payment
// method built from it names a device Stripe actually issued instead of a UUID
// nobody has ever seen. The body carries the browser signals that describe this
// order's exit; the endpoint also answers an empty object, so a schema change
// costs the signals, never the device. If no real device can be minted we stop
// before card selection and ask the controller to rewrite the environment — a
// locally generated placeholder identity is worse than no attempt at all.
const DEVICE_ENDPOINT = 'https://m.stripe.com/6';
// Observed shape: canonical UUID plus an 8-hex suffix (44 characters).
const DEVICE_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}[0-9a-f]{0,24}$/i;

export async function issueStripeDevice(services: ExecutionServices) {
  const context = services.context;
  if (context.stripeDevice) return context.stripeDevice;
  // Demo runs have no upstream; the placeholder identity stays in place.
  if (services.assignment.demo) return;
  const register = (body: string) =>
    services.request('取得 Stripe 设备标识', {
      method: 'POST',
      url: DEVICE_ENDPOINT,
      headers: {
        accept: 'application/json',
        'content-type': 'application/json',
        origin: 'https://js.stripe.com',
        referer: 'https://js.stripe.com/',
        'sec-fetch-site': 'same-site',
        'sec-fetch-mode': 'cors',
        'sec-fetch-dest': 'empty',
      },
      body,
    });
  let payload: any;
  try {
    let response;
    try {
      response = await register(JSON.stringify(stripeDeviceEnvelope(context)));
    } catch (error) {
      // A rejected envelope is a schema difference, not a dead endpoint: the
      // mint still has to happen before the payment can name a device.
      if (!(error instanceof UpstreamError) || error.status < 400 || error.status >= 500) throw error;
      await services.log({
        name: '登记本单 Stripe 设备',
        status: 'pending',
        category: 'event',
        response: { envelope: 'rejected' },
        error: '设备信封被 m.stripe.com 拒绝，改用空对象重新登记',
      });
      response = await register('{}');
    }
    payload = response.data;
  } catch (error) {
    context.environmentRewriteRequired = {
      reason: 'stripe_device',
      at: new Date().toISOString(),
    };
    await services.log({
      name: '登记本单 Stripe 设备',
      status: 'failed',
      category: 'event',
      response: { registered: false },
      error: '未能向 m.stripe.com 登记本单设备，停止付款并重写环境',
    });
    throw error;
  }
  const device = {
    muid: String(payload?.muid ?? ''),
    guid: String(payload?.guid ?? ''),
    sid: String(payload?.sid ?? ''),
  };
  if (![device.muid, device.guid, device.sid].every((id) => DEVICE_ID.test(id))) {
    context.environmentRewriteRequired = {
      reason: 'stripe_device',
      at: new Date().toISOString(),
    };
    await services.log({
      name: '登记本单 Stripe 设备',
      status: 'failed',
      category: 'event',
      response: { registered: false },
      error: 'm.stripe.com 未返回有效的设备标识，停止付款并重写环境',
    });
    throw Object.assign(new Error('m.stripe.com 未返回有效的设备标识，停止付款并重写环境'), {
      code: 'STRIPE_DEVICE_UNREGISTERED',
    });
  }
  context.stripeDevice = device;
  // 铸出来的三元组必须同时落到 .stripe.com 的两个设备 Cookie 上：token 里提
  // 一个设备号、Cookie 罐里是另一个，正是 Radar 读到的"陌生设备 + 已知卡"。
  if (context.environment)
    context.environment.cookies = syncStripeCookies(context.environment.cookies || [], device);
  await services.log({
    name: '登记本单 Stripe 设备',
    status: 'succeeded',
    category: 'event',
    response: { registered: true },
  });
  return device;
}
