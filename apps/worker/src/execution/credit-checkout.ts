import type { RuntimeContext } from '../../../../packages/contracts/src/execution.js';
import { creditQuantity, isCreditPaymentPlan } from '../../../../packages/rules/src/plans.js';
import { tokenClaims } from './session-refresh.js';
import type { ExecutionServices } from './services.js';

const kind = 'standalone_credit';

export function bindCreditAccount(context: RuntimeContext, demo: boolean) {
  const session = context.session;
  const claimedId = tokenClaims(session?.accessToken)['https://api.openai.com/auth']?.chatgpt_account_id;
  const accounts = [context.accountId, session?.account?.id, session?.account?.account_id];
  const accountId = claimedId ?? (demo ? accounts.find(Boolean) : undefined);
  if (
    typeof accountId !== 'string' || !accountId.trim() ||
    accounts.some((current) => current != null && current !== accountId)
  )
    throw Object.assign(new Error('登录凭证无法核对原充值账号'), { retryable: false });
  context.accountId = accountId;
}

export function assertCreditCheckout(
  value: Record<string, any>,
  binding: { checkoutId?: string; processorEntity?: string; accountId?: string; quantity: number },
) {
  const purchase = value.credit_purchase_data;
  if (
    value.plan_name || (value.checkout_kind != null && value.checkout_kind !== kind) ||
    (value.account_id != null && value.account_id !== binding.accountId) ||
    (purchase?.quantity != null && purchase.quantity !== binding.quantity) ||
    (purchase?.unit != null && purchase.unit !== 'credit') ||
    (purchase?.account_id != null && purchase.account_id !== binding.accountId) ||
    (binding.processorEntity && value.processor_entity != null && value.processor_entity !== binding.processorEntity) ||
    (binding.checkoutId && [value.id, value.checkout_session_id, value.checkout_state?.id]
      .some((id) => id != null && id !== binding.checkoutId))
  )
    throw Object.assign(new Error('商户返回的结账与本单额度、账号或会话不匹配'), { retryable: false });
}

export function creditCheckoutCurrency(snapshot: Record<string, any>): string | undefined {
  const values = [snapshot.checkout_state?.currency, snapshot.currency].filter((value) => value != null);
  if (values.length === 0 && snapshot.billing_details?.currency != null)
    values.push(snapshot.billing_details.currency);
  const currencies = new Set(values.map((value) =>
    typeof value === 'string' && /^[A-Z]{3}$/i.test(value) ? value.toUpperCase() : undefined,
  ));
  if (currencies.size > 1 || currencies.has(undefined))
    throw Object.assign(new Error('原额度结账返回的币种冲突或无效'), { retryable: false });
  return [...currencies][0];
}

export function creditConfirmationFields(snapshot: Record<string, any>) {
  const total = snapshot.checkout_state?.total;
  const due = snapshot.amount_total;
  const balance = total?.balanceAppliedToNextInvoice === true
    ? 0
    : total?.appliedBalance?.minorUnitsAmount ?? snapshot.applied_balance ?? 0;
  if (!Number.isSafeInteger(balance) || balance < 0 || balance > due)
    throw Object.assign(new Error('额度结账余额抵扣无法核验'), { retryable: false });
  const saveArm = snapshot.experiments?.saved_payment_link_arm;
  return {
    confirmed_credit_invoice_total_minor_units: due - balance,
    confirmed_credit_amount_due_minor_units: due,
    confirmed_credit_currency: snapshot.currency,
    ...(['save_default', 'save_default_link', 'save_opt_in_link'].includes(saveArm)
      ? { save_payment_method_for_reuse: false }
      : {}),
  };
}

export function assertCreditIntentQuote(context: RuntimeContext, intent: Record<string, any>) {
  const amount = context.checkoutMode === 'hosted' ? context.hostedAmount : context.snapshot?.amount_total;
  if (
    !context.checkout?.id || !/^pi_[a-zA-Z0-9]+$/.test(intent.id || '') ||
    (intent.amount != null && intent.amount !== amount) ||
    (intent.currency != null && intent.currency !== context.snapshot?.currency)
  )
    throw new Error('Stripe 付款与原额度结账的标识、金额或币种不符');
}

export function creditReturnUrl(checkout: Record<string, any>, returned?: string) {
  const url = new URL('/checkout/verify', 'https://chatgpt.com');
  url.search = new URLSearchParams({
    stripe_session_id: checkout.id,
    processor_entity: checkout.processor_entity,
    checkout_kind: kind,
  }).toString();
  if (!returned) return url.href;
  const candidate = new URL(returned, url.origin);
  const idFields = ['stripe_session_id', 'checkout_session_id'] as const;
  if (
    candidate.origin !== url.origin || candidate.pathname !== url.pathname || candidate.username || candidate.password ||
    !idFields.some((key) => candidate.searchParams.has(key)) ||
    idFields.some((key) => candidate.searchParams.has(key) &&
      (candidate.searchParams.getAll(key).length !== 1 || candidate.searchParams.get(key) !== checkout.id)) ||
    ['processor_entity', 'checkout_kind'].some((key) =>
      candidate.searchParams.getAll(key).length !== 1 || candidate.searchParams.get(key) !== url.searchParams.get(key))
  )
    throw new Error('额度付款返回地址不属于原结账');
  return candidate.href;
}

export function bindCreditMerchantReceipt(services: ExecutionServices, snapshot: Record<string, any>) {
  const { context, assignment } = services;
  const workflow = assignment.run.workflow;
  const quantity = creditQuantity(workflow.plan, workflow.creditQuantity);
  if (quantity === undefined || !context.checkout) return false;
  const { id: checkoutId, processor_entity: processorEntity } = context.checkout;
  assertCreditCheckout(snapshot, { checkoutId, processorEntity, accountId: context.accountId, quantity });
  const currency = creditCheckoutCurrency(snapshot);
  if (
    (snapshot.checkout_session_id ?? snapshot.id) !== checkoutId ||
    snapshot.processor_entity !== processorEntity ||
    (currency !== undefined && currency !== context.currency) ||
    snapshot.status !== 'complete' || snapshot.payment_status !== 'paid'
  )
    return false;
  context.creditPaymentReceipt = { checkoutId };
  return true;
}

export function recordCreditDecline(services: ExecutionServices, paymentIntentId?: string) {
  if (isCreditPaymentPlan(services.assignment.run.workflow.plan) && services.context.checkout?.id)
    services.context.creditPaymentDecline = {
      checkoutId: services.context.checkout.id,
      ...(paymentIntentId ? { paymentIntentId } : {}),
    };
}
