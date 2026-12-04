export type BillingEmailProvider = 'chatgpt' | 'grok';
export type BillingEmailBinding = {
  provider: BillingEmailProvider;
  email: string;
  source: 'session' | 'request' | 'default' | 'none';
};

export type Billing = {
  name: string;
  email?: string;
  phone?: string;
  line1: string;
  line2?: string;
  city: string;
  state: string;
  postalCode: string;
  country: string;
};
export type Cleanup = Record<
  string,
  { status: 'pending' | 'succeeded' | 'failed' | 'skipped'; error?: string }
>;
export type Cookie = {
  name: string;
  value: string;
  domain: string;
  path?: string;
  secure?: boolean;
  httpOnly?: boolean;
  sameSite?: string;
  expires?: number;
};
export type Environment = {
  id: string;
  profile: string;
  userAgent: string;
  headers: Record<string, string>;
  proxyUrl: string;
  networkMode?: 'direct' | 'proxy';
  country: string;
  deviceId: string;
  stripeIds: { guid: string; muid: string; sid: string };
  // Browser-side facts every request in this order has to agree on. Stripe's
  // device registration scores them against the exit, so they live on the
  // environment instead of being re-invented per call site.
  locale?: string;
  languages?: string[];
  timezone?: string;
  screen?: { width: number; height: number };
  viewport?: { width: number; height: number; dpr: number };
  cookies: Cookie[];
};
// 升级单的报价与绑卡状态。控制台凭 amountMinor/currency 计算开卡额度，所以
// upgrade_quote_ready 检查点必须晚于这些字段落盘、早于请求卡片。
export type UpgradeState = {
  baseline: { id: string; planType: string };
  sourcePlanType?: string;
  targetPlan: string;
  planName: string;
  targetPlanType: string;
  amountMinor: number;
  currency: string;
  quotedAt: string;
  attemptId: string;
  paymentMethodId?: string;
  setupIntentId?: string;
  paymentRequestSent?: boolean;
  paymentDecline?: { attemptId: string; status: 'failed' | 'payment_method_failed'; observedAt: string };
  confirmedAt?: string;
};
// This is the per-execution checkpoint, never a console database record.
export type RuntimeContext = {
  environment: Environment;
  credential?: string;
  accountId?: string;
  userId?: string;
  checkout?: Record<string, any>;
  intent?: Record<string, any>;
  paymentPage?: Record<string, any>;
  key?: string;
  confirmationToken?: string;
  session?: Record<string, any>;
  phase?: string;
  challenge?: Record<string, any>;
  cleanup?: Cleanup;
  billingExternalUrls?: string[];
  renewalStatus?: string;
  latestSession?: string;
  proxyVerified?: boolean;
  exitIp?: string;
  exitCountry?: string;
  exitFingerprint?: string;
  exitProbe?: {
    observedAt: string;
    source: 'chatgpt.com' | 'cloudflare.com';
    simulated: boolean;
  };
  originalSubscription?: Record<string, any>;
  preCheckoutRenewalCancelled?: boolean;
  // Device identity minted by m.stripe.com through the order's own exit. It is
  // absent until the node registers it, and then it outranks the placeholder
  // UUIDs baked into the environment at creation time.
  stripeDevice?: { muid: string; guid: string; sid: string };
  billing?: Billing | null;
  billingEmailBinding?: BillingEmailBinding;
  // The mode this checkout actually runs in. gpt 官方建单接口可以覆盖工作流的
  // 偏好，所以这个值以官方返回为准，不总是等于 workflow.checkoutMode。
  checkoutMode?: 'custom' | 'hosted';
  // Set when the official response picked a mode other than the one requested.
  officialCheckoutMode?: 'custom' | 'hosted';
  // Hosted 支付页的应付金额（含税）。更新账单地区会重算税额，expected_amount
  // 必须用它，而不是 /taxes 快照上的 amount_total。
  hostedAmount?: number;
  creditPaymentReceipt?: { checkoutId: string; paymentIntentId?: string };
  creditPaymentDecline?: { checkoutId: string; paymentIntentId?: string };
  // When the Stripe Elements session was opened. `time_on_page` on the
  // confirmation token is milliseconds since the bundle loaded; a value that
  // cannot come from this clock is a signal rather than a detail.
  elementsAt?: number;
  checkoutResume?: {
    sourceRunId: string;
    checkoutId: string;
    kind: 'card_replacement' | 'prepayment_retry';
    intentId?: string;
  };
  // 普通订单转为升级时，控制台在报价前锁定原订阅。
  upgradeBaseline?: UpgradeState['baseline'];
  // 升级单的报价、订阅基线与绑卡结果。
  upgrade?: UpgradeState;
  [key: string]: any;
};
export type ExecutionSnapshot = {
  id: string;
  workerLease: string;
  paymentSubmitted: boolean;
  challengeId?: string;
  dispatches: Record<string, string>;
  executionExhausted?: boolean;
  order: { cdkPaymentCurrency?: string };
  workflow: {
    plan: string;
    // 老单没有该字段 = purchase。升级单由节点自行从 plan 推导 planName/plan_type。
    operation?: 'purchase' | 'upgrade';
    allowUpgrade?: boolean;
    creditQuantity?: number;
    checkoutMode?: 'custom' | 'hosted';
    // Set on a card-decline mode-fallback attempt: the mode that already
    // declined for this order. Official mode wins, so a fallback that comes
    // back pinned to this mode must stop instead of opening another card.
    checkoutModeFallbackFrom?: 'custom' | 'hosted';
    billingCountry?: string;
    cleanup: { refresh: boolean; cancel: boolean; invoices: boolean };
  };
};
export type ExecutionAssignment = {
  run: ExecutionSnapshot;
  context: RuntimeContext;
  mode: 'execute' | 'reconcile' | 'cleanup';
  billing?: Billing;
  paymentEnabled: boolean;
  demo: boolean;
};
export type Assignment = ExecutionAssignment;
export interface Control {
  signal?: AbortSignal;
  assertActive?(stage?: string): Promise<void>;
  request(action: string, body?: any): Promise<any>;
}
export type Step = {
  id: string;
  ordinal?: number;
  runId: string;
  name: string;
  status: string;
  at: string;
  request?: unknown;
  response?: unknown;
  httpStatus?: number;
  durationMs?: number;
  error?: string;
  traceId?: string;
  source?: 'controller' | 'worker';
  category?: 'http' | 'operation' | 'event';
  startedAt?: string;
  completedAt?: string;
  errorDetail?: unknown;
  nodeId?: string;
  orderId?: string;
};
