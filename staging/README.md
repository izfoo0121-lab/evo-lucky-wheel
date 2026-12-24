# EVO Club 独立 Staging

本目录的配置是离线组装模板。仓库里的本地开发配置、旧 Pages 项目及已有 D1 保持独立。不要直接用本地开发配置建立公网服务。

## 本地检查

在仓库根目录运行以下命令。依赖沿用现有 npm workspace。

```sh
npm run typecheck
npm test
npm run check:staging
```

最后一条命令会在 Git 忽略的 .wrangler 临时目录内组装两个项目，使用 Wrangler 的 Worker dry-run 与 Pages Functions build。默认结束后清理临时目录。需要审阅构建文件时可使用 `npm run check:staging -- --keep`，只会保留本地副本。两个目录内的 wrangler.json 分别来自 worker.json 和 pages.json。不得把模板直接用作线上配置。打包成功只说明本地代码可构建。

## 严格就绪检查

为当前进程设置预期测试账号 ID 对应的 EVO_STAGING_ACCOUNT_ID，并填好测试 D1 ID 与 Turnstile site key。运行 `npm run check:staging:ready`。缺少本地条件时退出码为 1，不连接云端。

本地构建和配置通过后，使用 Wrangler 浏览器 OAuth，只读核对指定账号、D1 名称和 ID、Pages 主域名与 production 环境的 API 绑定、Worker 变量和 DB 绑定、五个 Secret 名称与类型、workers.dev 和预览开关、Turnstile 专属域名。这里的 production 指独立测试 Pages 项目的默认环境。读取失败、权限不足和配置不匹配都会阻止通过。只使用默认 Worker 和 Pages 环境。

严格检查还要求测试 Worker 没有 Custom Domains、Workers Routes 或 Cron Triggers。使用能查看目标账号全部 Zone 的 Wrangler OAuth 身份，并具备读取路由、域名及定时任务的权限。按账号分页列出可见 Zone，逐个检查 Worker 路由，忽略其他 Worker 和未绑定的路由。权限错误、分页不完整或返回格式异常会阻止通过。如果账号只授予部分 Zone 的可见权限，接口可能不会列出其余 Zone，发布前须确认授权范围。

严格检查用于已有测试环境的发布前核对。首次准备资源之前预期无法通过。它不会创建项目、应用迁移或部署，也不能确认 Secret 内容、白名单有效性或数据库表状态。仍须在独立测试环境验收申请、老板取码、手机号验证和领奖流程。

## 资源和隔离

- 以已选定的浏览器 OAuth 账号为目标。后续如获授权操作云资源，先在该进程排除另一个账号的 CLOUDFLARE_API_TOKEN 并核对账号。不要改全局环境变量。
- Pages 项目 evo-club-staging。API 绑定指向 evo-club-api-staging，覆盖 /api/* 与 /webhook/*。Staging 缺少绑定时返回 503。测试包只包含顾客、销售员和老板页面及其资源。原版页面、旧门店页面和本地变量文件不打包。
- Worker 关闭 workers.dev、版本预览及定时任务，无自定义路由。仅通过 Pages Service Binding 调用。注意同源代理仍会转发现有 Worker API，测试环境不得接入生产数据。
- 独立 D1 名称 evo_club_staging，绑定 DB。将模板中的占位 ID 替换为目标测试库 ID。新库需顺序应用 0001 至 0006，单独初始化测试奖品和销售员。不要导入旧 seed.sql 中的会员、门店或钱包。未初始化奖品时只能验证注册等流程。
- 将正式取得的测试 Pages HTTPS 域名同步到 WEBAPP_PUBLIC_URL、CORS_ORIGIN 和 Turnstile 主机名，配置测试 Widget 的 TURNSTILE_SITE_KEY。默认页面名称尚未确认可用。禁用 Mock，使用真实 Turnstile。若另启 Pages Preview 分支，需要独立核对其绑定与域名。
- Telegram 可延后。联调时配置独立测试 Bot 的 TG_BOT_USERNAME、TG_BOT_TOKEN、TG_WEBHOOK_SECRET，Mini App 指向测试 Pages，Webhook 路径为 /webhook/telegram。频道链接可选。不要复用线上 Bot。

## 内部 OTP

以下名称对应测试 Worker 的独立 Secrets。请勿放进前端、Git、截图或日志。

| 名称 | 用途 |
| --- | --- |
| JWT_SECRET | 仅用于测试环境的会话签名 |
| ADMIN_API_KEY | 仅供测试环境老板后台登录 |
| TURNSTILE_SECRET_KEY | 与测试 Widget 匹配 |
| STAGING_OTP_SECRET | 单独生成的高强度随机值，至少 32 个字符，不复用其他密钥 |
| STAGING_OTP_PHONES | JSON 字符串数组，每项为带 + 号和国家码的规范 E.164 号码，8 至 15 位数字。只填受控的测试号码，禁止通配符 |

未提供白名单或配置无效时拒绝申请和验证。公开申请统一经过 Turnstile 和限流，返回相同格式的申请回执。未获准的号码不会生成有效申请。验证码错误、过期、耗尽、已用及非白名单号码的验证失败响应一致。仅 APP_ENV=staging 与 SMS_PROVIDER=staging_owner 组合可用。测试码用于内部流程演练，不证明用户拥有该手机号。移除号码会阻止后续 OTP 验证，不会注销已签发会话或解除已绑定 Telegram。

1. 测试员从销售员邀请链接进入顾客页，抽奖后填写获准的号码并完成 Turnstile，点击 Minta kod ujian。
2. 将申请编号告知老板。老板通过 /admin 的「内部测试验证码」输入测试号码，核对申请编号和测试员身份，私下提供本次验证码。不要分享管理密钥。
3. 验证码是按每次随机申请单独生成的六位码，5 分钟有效，最多尝试 5 次，成功后不可重用。成功重发会在同一事务中作废同号旧测试申请，写入失败会回滚。后台仅显示最新申请，最多展示 30 秒。不会发送短信，客户接口不返回验证码。
4. 核对会员、领奖和销售员拉新只计一次。测试号码不能用于真实促销或支付。

## 当前限制

离线检查不验证真实 Cloudflare 账号、域名、远程绑定、Turnstile、Telegram、D1 及 Workers CPU 配额。Staging 当前未创建。配置模板不包含真实手机号或密钥。
