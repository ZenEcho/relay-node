// chatgpt_add_card 是账单页"添加付款方式"的流：
// POST /backend-api/payments/payment_method/confirm 必须带这一流的 openai-sentinel-token。
export type SentinelFlow = 'chatgpt_checkout' | 'checkout_session_approval' | 'chatgpt_add_card';
export type SentinelRequest = {
  flow: SentinelFlow;
  observerFlow: 'chatgpt_checkout';
  pageUrl: string;
  deviceId: string;
  environmentId: string;
  accountId?: string;
};
export type SentinelAuthorization = SentinelRequest & {
  token: string;
  soToken?: string;
  soRequired?: boolean;
  issuedAt: string;
  expiresAt: string;
  runtime?: 'reference' | 'official';
  sdkVersion?: string;
};
export type SentinelAuthorizer = (request: SentinelRequest) => Promise<SentinelAuthorization>;
