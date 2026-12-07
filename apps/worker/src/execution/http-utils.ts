import { browserTimezoneOffset } from '../../../../packages/runtime/src/environment-profile.js';

/**
 * accounts/check 的时区参数来自本单环境，不是常量：出口在 PH 的浏览器报
 * -480（Asia/Manila），写死 -480 只对这一个国家碰巧成立，US 单会自报 -480
 * 而浏览器时区是 America/New_York。
 */
export function accountCheckPath(timezone?: string): string {
  return (
    '/backend-api/accounts/check/v4-2023-04-27?timezone_offset_min=' + browserTimezoneOffset(timezone)
  );
}

export class UpstreamError extends Error {
  /**
   * Set when the upstream stated whether the same request may be replayed
   * (Stripe: `Stripe-Should-Retry`). `false` is authoritative: repeating a
   * request the API already refused cannot succeed, so the order must not be
   * retried automatically.
   */
  retryable?: boolean;
  constructor(
    message: string,
    readonly status: number,
    readonly data: any,
  ) {
    super(message);
  }
}

export const form = (values: Record<string, any>) =>
  new URLSearchParams(
    Object.fromEntries(
      Object.entries(values)
        .filter(([, v]) => v !== undefined && v !== null && v !== '')
        .map(([k, v]) => [k, String(v)]),
    ),
  ).toString();
