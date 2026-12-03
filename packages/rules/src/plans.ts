export const plans = [
  { id: 'gpt_go', label: 'Go', planName: 'chatgptgoplan' },
  { id: 'gpt_plus', label: 'Plus', planName: 'chatgptplusplan' },
  { id: 'gpt_pro_5x', label: 'Pro 5x', planName: 'chatgptprolite' },
  { id: 'gpt_pro_20x', label: 'Pro 20x', planName: 'chatgptpro' },
  { id: 'gpt_pro_max', label: 'Pro 500', planName: 'chatgptpromax' },
  { id: 'gpt_credits_custom', label: '额度充值', planName: undefined },
] as const;

import { AppError } from './errors.js';
export function normalizeType(type: string) {
  return type === 'gpt_rro_5x' ? 'gpt_pro_5x' : type;
}

export function isCreditPaymentPlan(plan: string) {
  return plan === 'gpt_credits_custom' || plan === 'gpt_credits_2500' || plan === 'gpt_credits_5000';
}

export function creditQuantity(plan: string, quantity: number | undefined): number | undefined {
  if (!isCreditPaymentPlan(plan)) return;
  const fixed = plan === 'gpt_credits_2500' ? 2500 : plan === 'gpt_credits_5000' ? 5000 : undefined;
  const amount = quantity ?? fixed;
  if (
    typeof amount !== 'number' || !Number.isSafeInteger(amount) || amount < 1 || amount > 1_000_000_000 ||
    (fixed !== undefined && fixed !== amount)
  )
    throw Object.assign(new AppError(422, '充值额度无效或与固定额度不一致'), { retryable: false });
  return amount;
}

export function paymentPlan(id: string) {
  const plan = plans.find((p) => p.id === normalizeType(id));
  if (!plan?.planName) throw new AppError(422, '暂不支持此套餐');
  return plan;
}
