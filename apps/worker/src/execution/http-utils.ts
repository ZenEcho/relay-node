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
