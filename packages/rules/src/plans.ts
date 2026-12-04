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

// 账号授权里读到的订阅套餐类型。planName 是官方 checkout 的套餐 id，plan_type 是
// /backend-api/subscriptions 返回的那一列；两者必须成对，免得升级时把套餐名当类型。
export const subscriptionPlanTypes: Record<string, string> = {
  chatgptgoplan: 'go',
  chatgptplusplan: 'plus',
  chatgptprolite: 'prolite',
  chatgptpro: 'pro',
  chatgptpromax: 'promax',
};

// 升级只做这几档；新购仍走原有 checkout。go/plus 只能作为升级来源。
const upgradePlans = new Set(['gpt_pro_5x', 'gpt_pro_20x', 'gpt_pro_max']);

// 套餐档位：升级方向只允许严格递增。
export const subscriptionPlanRank: Record<string, number> = {
  plus: 0,
  prolite: 1,
  pro: 2,
  promax: 3,
};

export function isUpgradePlan(plan: string) {
  return upgradePlans.has(normalizeType(plan));
}

export function upgradeTarget(plan: string) {
  const id = normalizeType(plan);
  if (!upgradePlans.has(id)) return;
  const entry = plans.find((item) => item.id === id);
  if (!entry?.planName) return;
  const planType = subscriptionPlanTypes[entry.planName];
  if (!planType) return;
  return { plan: id, planName: entry.planName, planType };
}

// 官方两种写法都认："plus" 这种 plan_type，和 "chatgptplusplan" 这种 package id。
export function subscriptionPlanType(value: unknown): string | undefined {
  const token = String(value ?? '').trim().toLowerCase();
  if (!token) return;
  return Object.hasOwn(subscriptionPlanRank, token) ? token : subscriptionPlanTypes[token];
}

// 返回给用户看的拒绝原因；undefined 表示这个方向可以升级。
export function upgradeSourceProblem(source: unknown, target: string): string | undefined {
  const sourcePlanType = subscriptionPlanType(source);
  if (!sourcePlanType) return '当前套餐无法识别，请核对账号订阅后再试';
  if (!Object.hasOwn(subscriptionPlanRank, target)) return '升级目标套餐不受支持';
  if (sourcePlanType === target) return '当前已是目标套餐，禁止重复付款';
  if (!['plus', 'prolite', 'pro'].includes(sourcePlanType))
    return '当前套餐不支持升级，请核对账号订阅';
  const sourceRank = subscriptionPlanRank[sourcePlanType];
  const targetRank = subscriptionPlanRank[target];
  if (!(targetRank > sourceRank)) return '当前套餐不符合所选升级方向';
  return;
}
