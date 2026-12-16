# 执行环境：四层同源

> 结论先说：一次 400 "Our systems have detected unusual activity. Please try again later."
> 不是某一个头写错，而是四层环境里有两层互相矛盾。四层现在由同一份国家记录
> 生成（packages/runtime/src/environment-profile.ts），由 createEnvironment 分发，
> 由 paymentIssues / describeEnvironment / environmentFingerprint 回读校验。

## 四层是什么

| 层 | 事实 | 代码 | 被谁读 |
| --- | --- | --- | --- |
| http | TLS/H2 画像、ALPN、编码、语言、UA-CH 低/高熵提示集 | `httpProfile()`、`acceptedClientHints()` | Cloudflare / 商户网关、Stripe |
| system | 平台、内核版本、CPU/内存、色深、触点数、GPU、字体、网络 | `systemProfile()` | `m.stripe.com/6` 设备登记、页面风控 |
| payment | 账单国家、币种、邮编形状、电话区号、税区 | `paymentProfile()`、`paymentIssues()` | 商户计税、Stripe Radar |
| stripe | js build、API 版本、设备三元组、`.stripe.com` Cookie | `stripeProfile()`、`stripeCookies()` | api./m./r.stripe.com |

每一层都从 `countrySettings(country)` 这一行国家记录派生：PH 一行同时给出
`en-US` / `Asia/Manila` / `PHP` / `+63` / `^\d{4}$`。
所以"出口在 PH、浏览器报 UTC、币种 USD、邮编 94107"这种组合在生成阶段就不会出现。

## 已经闭掉的四处矛盾

1. **UA 与 UA-CH 的版本**：Chrome M110 起 UA 串的次版本被脱敏成 `146.0.0.0`，
   真实 build 只在 `sec-ch-ua-full-version-list` 里。低熵提示每源必发，高熵
   提示只在源用 `Accept-CH` 索取过才发（`acceptedClientHints()`），不会
   凭空多出来。
2. **语言头**：`Accept-Language`、`navigator.languages`、`oai-language`
   三处现在同源，都取 `environment.locale`；日语市场不会再出现
   `oai-language: en-US` 配 `Accept-Language: ja-JP`。
3. **时区参数**：`accounts/check?timezone_offset_min=` 由
   `browserTimezoneOffset(environment.timezone)` 算出（PH → -480，JP → -540，
   UTC → 0），不再写死 -480。
4. **Stripe 设备 Cookie**：m.stripe.com 铸出的 muid/sid 会写回 `.stripe.com` 上的
   `__stripe_mid` / `__stripe_sid`；确认令牌里提的设备号与 Cookie 罐里的
   设备号从此是同一个。Session 导入会整体替换 Cookie 罐，导入完成后补回这一对。

## 环境自检

- `paymentIssues(billing, settings)`：账单国家、邮编形状、电话区号、持卡人姓名
  逐项比对，返回具体哪一条不一致。preflight 只在**不一致时**记一条「账单与环境
  不一致」，一致时不产生噪声日志。
- `describeEnvironment(environment)`：日志里的一句话摘要（国家/语言/时区/客户端/
  屏幕/核数/内存/GPU/币种/build）。
- `environmentFingerprint(environment)`：四层的合成指纹，同一份环境重放两次
  必须相等；任何一层变了就变。控制台可以拿它比对两次重试是不是同一台"设备"。

## 仍然需要运维侧配合的三件事

代码只能保证单次执行内部自洽，下面三条在代码之外：

1. **同一账号的重试要复用同一台设备**。2026-12-07 那单的日志里，同一账号在 3 分钟
   内换了 3 个 `oai-device-id` 和 3 个出口，每次都是新设备在付一笔钱。
   `environmentFingerprint` 就是给控制台做这件事用的：重试沿用上一次的指纹
   与 `deviceId`，只换代理。
2. **出口国家、Cf-Ray 机房与账单国家三者一致**。抓包期间出现过 `loc=PH` 而
   `CF-Ray` 落在 HKG。节点已经在 preflight 记录出口，控制台需要按这个记录挑
   代理，而不是按订单地区挑完就算。
3. **Stripe 设备登记的时序**：`m.stripe.com/6` 必须在确认令牌之前调用（现在
   `issueStripeDevice` 在选卡阶段做）。登记失败或返回的标识无效时，节点不再回退到
   环境内置的占位三元组——那是一个 Stripe 从未发行过的设备号，风险模型会按
   "陌生设备 + 已知卡"打分。节点会在上下文写入 `environmentRewriteRequired`
   并在取卡前终止；控制台重试时重写账号设备档案、重新提取代理并新建环境。

## 平台：Windows 与 macOS

一台设备的平台由账号键决定（`platformFor(key)`，Windows 为主、Mac 占少数），
不会一单 Windows、一单 Mac。两个平台在四层里各自自洽：

| 事实 | Windows 11 | macOS 15 |
| --- | --- | --- |
| UA | `Windows NT 10.0; Win64; x64` | `Macintosh; Intel Mac OS X 10_15_7`（Chrome 冻结的写法） |
| `sec-ch-ua-platform` | `"Windows"` | `"macOS"` |
| `sec-ch-ua-arch` | `"x86"` | `"arm"`（Apple Silicon） |
| `platform-version` | `15.0.0`（23H2） | `15.3.0` |
| `wow64` | `?0` | 不发这一枚 |
| `navigator.platform` | `Win32` | `MacIntel` |
| 色深 | 24 | 30（Retina 面板） |
| GPU | ANGLE / D3D11（NVIDIA、Intel、AMD） | `ANGLE Metal Renderer: Apple M1/M2/M3` |
| 字体 | `windows-11` / 52 | `macos-15` / 38 |
| 屏幕 | 1536×864 … 2560×1440，dpr 1–1.25 | 1512×982、1440×900、1728×1117（dpr 2） |

## 设备层按账号冻结

```
createDeviceProfile(country, platform, key)   // 账号第一次出现时建一台
createEnvironment(country, proxyUrl, device)  // 每次派发都用这一台
deviceProfileOf(environment)                  // 抽出来持久化
assertDeviceContinuity(device, environment)   // 漂移就抛 ENVIRONMENT_DEVICE_DRIFT
```

冻结的是设备层：`deviceId`、Stripe 的 `muid/guid`、平台、UA-CH、屏幕、GPU、
语言、时区。每次重算的是三类东西：环境 id（日志与 proxy session 的主键）、
`__stripe_sid`（30 分钟会话号）、出口 IP。一个真人被拒付后打开的是同一台笔记本、
换的是网络；"3 分钟换 4 台笔记本"才是风控读到的异常。

语言与时区跟设备走，不跟订单国家走——一台马尼拉的笔记本不会因为买了一张美国单就
变成纽约时间。订单国家与设备市场不一致时，控制台的订单详情会直接标出来。
