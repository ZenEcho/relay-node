# 建单请求的抓包底稿

节点发往 `chatgpt.com/backend-api/payments/*` 的每个请求都自称是「web 客户端契约的回放」。
凡是在代码注释里写「capture 里是这样的」，就必须有一份可以复核的底稿放在这个目录，
否则那条 header/字段只是一次猜测，改动它的人无法判断自己是在修正还是在下注。

## 目录约定

    docs/captures/chatgpt.com-YYYYMMDD-<场景>.har
    docs/captures/chatgpt.com-YYYYMMDD-<场景>.manifest.json

- `<场景>`：`pricing-modal-plus`、`credit-modal`、`hosted-checkout` 等，用连字符。
- `.har`：浏览器「保存全部为 HAR」的原始导出，**保留** `payments/checkout`、`checkout/taxes`、
  `checkout/confirm`、`sentinel/*` 这几条。
- `.manifest.json`：

      {
        "capturedAt": "2026-12-04T15:11:16Z",
        "account": "有订阅/无订阅，不要写邮箱",
        "country": "PH",
        "currency": "PHP",
        "uiMode": "custom",
        "result": "paid",
        "notes": "从 pricing modal 直接付款，未经过 rate-limit 弹窗"
      }

## 脱敏与入库

1. 先删 `cookie`、`authorization`、`openai-sentinel-token`、`openai-sentinel-so-token`、
   `oai-telemetry` 之外的一切令牌类 header 值，用 `[REDACTED]` 占位；
2. 卡号、CVC、确认令牌、`client_secret` 一律删除，不要截断保留；
3. 保留 header **名字与顺序**、body 结构、状态码、响应体（响应体里的 id 可以替换成 `[ID]`）。

## 已入库的底稿

| 文件 | 场景 | 地位 |
| --- | --- | --- |
| `create-reference-20261205.json` | 生产建单请求原文（copy as fetch）、200 回包及会话回读 | custom 订阅建单 |
| `chatgpt-20261204-pricing-modal-plus.har` | 同一形状的另一份 HAR（23:48，200） | 佐证 |
| `chatgpt-20261204-hosted-vs-custom.har` | hosted 返回 `cs_live_`，custom 返回 `oaics_` | hosted 订阅建单与模式判定 |
| `chatgpt-20261205-web-create-hosted.har` | 设置页建单及后续会话回读 | hosted 订阅建单与回读 |
| `chatgpt-20261205-web-create-custom.har` | 普通网页的 custom 建单变体 | 仅作对照 |

## 一、custom 订阅建单

`create-reference-20261205.json` 就是节点要复刻的形状：

- **建单（写）**：`accept: */*`、五个前端标记 + `originator: Codex Browser`、
  `oai-device-id`＋`oai-did`、`chatgpt-account-id`、`oai-telemetry: [1,null]`、
  **没有** `cache-control` / `pragma` / `dnt`、**没有** `x-openai-codex-checkout-view`。
- **会话回读（读）**：与写只差两枚 —— 多 `x-openai-codex-checkout-view: 1`、少 `oai-telemetry`。
- **请求体 8 键**：`plan_name`、`checkout_source`、`entry_point`、`billing_details`、
  `supports_saved_payment_link`、`checkout_appearance`、`cancel_url`、`purchase_attempt_id`；
  **不含** `checkout_ui_mode`（自定义模式由官方回）、**不含** `processor_entity`（从响应读）。
- **referer / cancel_url**：都带 pricing CTA 的 query
  （`cta_tab=personal&highlight_plan=plus&(codex_upgrade_location=…&)promo_campaign=plus-1-month-free`）。

## 二、hosted 订阅建单

12 月 4 日和 5 日的两份 hosted 抓包中，创建请求都只发 `cancel_url`（`https://chatgpt.com/#pricing`）、`plan_name`、`billing_details` 和 `checkout_ui_mode: "hosted"`。12 月 14 日的两单在 custom 请求体上追加 hosted 模式，均只返回了 `oaics_`。日志无法据此判断账号永久限定为 custom。

直接建单和互备均按当次请求选择协议。hosted 使用站点根路径作 referer，发送 `accept: application/json`、`cache-control: no-cache` 和 `pragma: no-cache`，不附带定价弹窗的前端、设备及账号标记。登录凭据和逐次写入授权仍由本单提供。节点沿用现有的 `[1,null]` 遥测值，不复制浏览器采样数据。

后续会话回读、税费、确认与审批仍使用结账视图请求头。额度单沿用额度购买流程。

## 三、模式真相：看会话前缀，不看 `checkout_ui_mode`

| 请求 `checkout_ui_mode` | 返回会话号 | 响应 `checkout_ui_mode` | 真实模式 |
| --- | --- | --- | --- |
| 不带（custom 参考请求） | `oaics_…` | `custom` | custom |
| `hosted` | `cs_live_…` | **`custom`**（tag 也是 `custom_checkout_session`） | hosted |
| `custom` | `oaics_…` | `custom` | custom |

`adoptCheckoutMode` 的顺序是 `checkoutModeFromId(id) → returned → requested`；
任何按响应标签判模式的新代码都是错的。

## 四、仍然没动的

| 项目 | 原因 |
| --- | --- |
| `taxes` / `update_tax_id` / `confirm` / `approve` | 你明确说先不管（问题在建单） |
| `oai-language`（参考请求是 `zh-CN`） | 节点按环境 locale 发 `en-US`，属环境层 |
| `user-agent` / `sec-ch-ua` / `accept-language` | 参考请求是 macOS Edge 156；节点是 Windows Chrome 146 构建指纹，属环境层 |
| `x-openai-trial-urgency-pill` / `x-openai-home-intent` / `x-openai-pricing-country-only` | 页面 UI 状态位，节点没有对应界面 |
| `sentinel/req` 挑战交换 | 每设备载荷，未入库、形状未核 |

补底稿时同样入库 + 更新断言；不要把「看起来像真的」的数值写进代码——2026-12-04 的
「unusual activity」400 就是因为没人能复核而一路带到了生产。
