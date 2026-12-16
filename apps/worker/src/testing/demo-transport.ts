import { setTimeout } from 'node:timers/promises';
import type { Environment } from '../../../../packages/contracts/src/execution.js';
import type { HttpInput, HttpOutput, Transport } from '../transport/native.js';
export class DemoTransport implements Transport {
  private environment!: Environment;
  private willRenew = true;
  private checkoutId = '';
  private creditPurchase: Record<string, unknown> | undefined;
  private currency = 'php';
  private customConfirmed = false;
  private hostedConfirmed = false;
  private hostedApproved = false;
  constructor(private delay = 180, private creditCurrency = 'clp') {}
  async initialize(environment: Environment) {
    this.environment = environment;
  }
  async request(input: HttpInput): Promise<HttpOutput> {
    await setTimeout(this.delay);
    const u = new URL(input.url);
    let data: any = {};
    const suffix = this.environment.id.replaceAll('-', '').slice(0, 16);
    if (u.pathname === '/cdn-cgi/trace')
      return {
        status: 200,
        headers: {},
        body: [
          'fl=demo',
          'h=' + u.hostname,
          'ip=192.0.2.' + (10 + (parseInt(suffix.slice(0, 2), 16) % 100)),
          'loc=' + (this.environment.country || 'US'),
          'ts=0',
        ].join('\n') + '\n',
        data: null,
      };
    else if (u.pathname === '/api/auth/session')
      data = { accessToken: 'demo-refreshed-session', account: { id: 'demo-account' } };
    else if (u.pathname === '/')
      return {
        status: 200,
        headers: {},
        body: '<html data-build="demo" data-seq="1"></html>',
        data: null,
      };
    else if (u.pathname.includes('/accounts/check/'))
      data = {
        accounts: {
          default: {
            account: { account_id: 'demo-account' },
            entitlement: { has_active_subscription: false, subscription_plan: 'free' },
          },
        },
        user: { email: 'demo@example.com' },
      };
    else if (u.pathname.includes('pricing_config'))
      data = {
        currency_config: {
          symbol_code: ({ US: 'USD', PH: 'PHP', EG: 'EGP', CL: 'CLP' } as any)[this.environment.country],
        },
      };
    else if (u.pathname.includes('/sentinel/')) {
      const request = JSON.parse(input.body || '{}');
      const common = { c: 'demo-sentinel', id: this.environment.deviceId, flow: request.flow };
      data = {
        ...request,
        token: JSON.stringify({ p: 'demo-proof', t: 'demo-auth', ...common }),
        soToken: JSON.stringify({
          so: 'demo-observer',
          ...common,
          c: 'demo-observer-challenge',
          flow: request.observerFlow,
        }),
        issuedAt: new Date().toISOString(),
        expiresAt: new Date(Date.now() + 60000).toISOString(),
      };
    } else if (u.pathname.endsWith('/checkout')) {
      const request = JSON.parse(input.body || '{}');
      const mode = request.checkout_ui_mode;
      this.creditPurchase = request.credit_purchase_data;
      this.currency = (this.creditPurchase ? this.creditCurrency : String(request.billing_details?.currency || 'php')).toLowerCase();
      this.checkoutId = (mode === 'hosted' ? 'cs_live_demo' : 'oaics_demo') + suffix;
      data = {
        internal_checkout_session_id: this.checkoutId,
        ...(this.creditPurchase ? {
          checkout_kind: 'standalone_credit',
          checkout_ui_mode: mode,
          processor_entity: 'openai_llc',
          credit_purchase_data: this.creditPurchase,
        } : {}),
      };
    } else if (u.pathname.endsWith('/taxes'))
      data = {
        checkout_session: {
          id: this.checkoutId || 'oaics_demo' + suffix,
          publishable_key: 'pk_test_demo',
          amount_total: 2000,
          currency: this.creditPurchase ? this.currency : String(JSON.parse(input.body || '{}').currency || 'usd').toLowerCase(),
          mode: this.creditPurchase ? 'payment' : 'subscription',
          processor_entity: 'openai_llc',
          ...(this.creditPurchase ? { checkout_kind: 'standalone_credit', credit_purchase_data: this.creditPurchase } : {}),
        },
      };
    else if (u.pathname.endsWith('/stripe_client_bootstrap')) data = { publishable_key: 'pk_test_demo' };
    else if (u.hostname === 'm.stripe.com' && u.pathname === '/6')
      data = {
        muid: '11111111-2222-4333-8444-555555555555aaaaaaaa',
        guid: '66666666-7777-4888-9999-aaaaaaaaaaaabbbbbbbb',
        sid: 'cccccccc-dddd-4eee-8fff-00000000000011111111',
      };
    else if (u.pathname.startsWith('/v1/payment_pages/')) {
      if (u.pathname.endsWith('/confirm')) this.hostedConfirmed = true;
      data = {
        id: this.checkoutId,
        checkout_session_id: this.checkoutId,
        status: this.hostedConfirmed && this.hostedApproved ? 'complete' : 'open',
        payment_status: this.hostedConfirmed && this.hostedApproved ? 'paid' : 'unpaid',
        amount_total: 2000,
        currency: this.currency,
        ...(this.creditPurchase ? {
          total_summary: { due: 2000 },
          ...(this.hostedConfirmed && !this.hostedApproved ? { submission_attempt: { state: 'requires_approval' } } : {}),
        } : {}),
        elements_session: { id: 'elements_session_demo' + suffix, config_id: 'cfg_demo' + suffix },
      };
    } else if (u.pathname.endsWith('/checkout/approve')) {
      this.hostedApproved = true;
      data = { status: 'approved' };
    } else if (u.pathname.endsWith('/elements/sessions'))
      data = { id: 'elements_session_demo' + suffix, config_id: 'cfg_demo' + suffix };
    else if (u.pathname.endsWith('/confirmation_tokens')) data = { id: 'ctoken_demo' + suffix };
    else if (u.pathname.endsWith('/checkout/confirm'))
      data = {
        status: 'success',
        client_secret: 'pi_demo' + suffix + '_secret_demo',
        ...(this.creditPurchase ? {} : { confirm_return_url: 'https://chatgpt.com/' }),
      };
    else if (u.pathname.includes('/payment_intents/')) {
      if (u.pathname.endsWith('/confirm')) this.customConfirmed = true;
      data = { id: 'pi_demo' + suffix, status: 'succeeded' };
    } else if (u.pathname.includes('/checkout/openai_llc/')) {
      const paid = !this.creditPurchase || this.customConfirmed || (this.hostedConfirmed && this.hostedApproved);
      data = {
        checkout_session: {
          id: this.checkoutId || 'oaics_demo' + suffix,
          status: paid ? 'complete' : 'open',
          payment_status: paid ? 'paid' : 'unpaid',
          ...(this.creditPurchase ? {
            processor_entity: 'openai_llc',
            publishable_key: 'pk_test_demo',
            checkout_kind: 'standalone_credit',
            credit_purchase_data: this.creditPurchase,
            currency: this.currency,
          } : {}),
        },
      };
    } else if (u.pathname.endsWith('/subscriptions/cancel')) {
      this.willRenew = false;
      data = { success: true };
    } else if (u.pathname.endsWith('/subscriptions')) data = { will_renew: this.willRenew };
    else if (u.pathname.endsWith('/invoices'))
      data = { invoices: [{ hosted_invoice_url: 'https://example.com/demo-invoice/' + suffix }] };
    else data = { success: true };
    return { status: 200, headers: {}, body: JSON.stringify(data), data };
  }
  close() {}
}
