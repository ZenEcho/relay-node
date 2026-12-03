import type { ExecutionServices } from './services.js';

export async function cancelSubscriptionRenewal(
  chat: ExecutionServices['chat'],
  accountId: string | undefined,
  { requireKnownState = false } = {},
) {
  if (!accountId) throw new Error('缺少原 account_id');
  const path = '/backend-api/subscriptions?account_id=' + encodeURIComponent(accountId);
  const current = await chat('查询原订阅续费状态', path);
  const willRenew = (current?.subscription || current)?.will_renew;
  if (requireKnownState && typeof willRenew !== 'boolean')
    throw Object.assign(new Error('无法确认原订阅的续费状态'), { retryable: false });
  if (willRenew !== false)
    await chat('取消原账号自动续费', '/backend-api/subscriptions/cancel', { account_id: accountId });
  const check = await chat('核验自动续费已取消', path);
  if ((check?.subscription || check)?.will_renew !== false)
    throw Object.assign(new Error('取消请求未取得已关闭续费的确认'), { retryable: false });
}
