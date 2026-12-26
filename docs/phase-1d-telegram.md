# Phase 1D · EVO Club Telegram

## 顾客怎么用

- 从销售员链接进入时，在 `/start sales_EVO01` 返回的同一条消息里点「Buka EVO Club」、转盘、优惠券或会员按钮。四个入口都带该次销售员参数。普通分享和单独发送的 `/menu` 不带个人或销售员编号。
- 顾客可以先抽奖，领奖时再验证手机号。优惠券和会员页需要登录。未处理的抽奖和领奖优先。H5 不要求安装 Telegram，绑定、订阅和加入频道都自愿。
- 会员完成手机号验证并绑定 Telegram 后，在 Bot 私聊发 `/notify` 开启交易提醒。发 `/stop` 关闭。仅绑定、打开菜单、转发命令或加入频道均不会订阅。请在绑定成功后亲自发送命令。若绑定和命令发生在同一秒，按提示再发一次即可。顾客端仍可三语切换，Bot 统一用马来文。
- 官方频道用于运营方发布活动。系统仅提供入口，不自动发帖、群发私信或发放关注奖励。分享只发送公开 Bot 链接。

## 菜单与可选链接

Webhook 返回带按钮的消息。Telegram 原生斜杠菜单需在获准更新测试 Bot 后单独通过 BotFather 的 `/setcommands` 设置。原有 Mini App 按钮可保留。

```text
start - Buka EVO Club
menu - Lihat menu utama
wheel - Putar dan menang
vouchers - Lihat baucar saya
member - Lihat kod ahli dan baki putaran
notify - Aktifkan peringatan
stop - Hentikan peringatan
help - Bantuan EVO Club
```

- 频道尚未建立，留空 `TG_CHANNEL_URL`。建立后在相应环境的 Worker 配置完整 HTTPS 频道链接，如 `https://t.me/<username>`。可再加一行 `channel - Ikuti saluran rasmi EVO`。仅显示链接无需 `TG_CHANNEL_ID`。邀请链接只出现在 Bot 私聊中，任何能与 Bot 私聊的人都能获取，不能用于限制入群资格。
- 客服入口默认隐藏，`/help` 提供文字帮助。将来如需开启，可将 `TG_SUPPORT_URL` 设为 `https://wa.me/<带国家码的纯数字号码>`。
- 测试环境需保留原有 `TG_API_MODE=real`、`TG_BOT_USERNAME`、`WEBAPP_PUBLIC_URL` 和受保护的 `TG_BOT_TOKEN`、`TG_WEBHOOK_SECRET`。Webhook 路径为 `/webhook/telegram`。若使用 `allowed_updates`，需要包括 `message` 和 `my_chat_member` 才能及时接收私聊屏蔽事件。只接收可信的私聊命令，不在仓库、截图、日志或命令历史中保存凭据。

## 提醒规则

| 事件 | 何时发送 | 入口 |
| --- | --- | --- |
| 销售员发放机会 | 成功入账后一小时内尝试投递 | Putar & Menang |
| 欢迎或购买奖池发券 | 发券后一小时内尝试投递，券须未过期 | Baucar Saya |
| 优惠券即将到期 | 到期前 24 小时内，最早为生效时间且距发券至少一小时 | Baucar Saya |

- 只处理订阅后发生的新事件，旧会员、余额、奖品和已发放记录不补发。日期按马来西亚时间展示。通知不包含验证码、核销码、手机号、会员编号或 Invoice。
- D1 触发器随业务写入创建 `telegram_alerts`，同一来源每种提醒只有一条。顾客请求结束后由 Worker 异步投递，Telegram 故障不会撤销已到账的奖励。退订、账号停用、换绑或变更手机号会取消尚未发送的任务。已核销或失效的券不再提醒。已交给 Telegram 的消息无法撤回。
- Worker 优先投递已到发送时间且截止时间较近的提醒，以免大量到期提醒挡住新券和抽奖机会。每次相关请求最多投递 2 条，每轮定时任务最多 8 条。积压或网络故障仍可能影响送达，超时不补发。
- 绑定、换绑、换手机号及账号重新启用后，旧的订阅命令无效。私聊屏蔽事件或 Telegram 返回 403 会关闭对应订阅，解除屏蔽后须重新发送 `/notify`。收到 403 时按实际发送前的订阅状态处理。即使原命令迟到，拒收也会关闭当时的订阅。若请求发出后顾客已重新订阅，迟到的拒收响应不会关闭新订阅。
- 每条提醒保存入队时的订阅命令时间和 Telegram 更新编号。退订晚于重新订阅送达时，仍取消退订前尚未发出的旧提醒，保留新订阅和新提醒。仅重复发送 `/notify` 不会取消已排队的提醒。
- Telegram 返回 429 后，同一私聊的命令回复和交易提醒均遵守 `retry_after`。等待期间收到的 `/stop` 立即生效，回复可能延后。命令回复依赖 Telegram 再次投递 Webhook，若不再重投，顾客可能收不到这条确认。定时任务只处理交易提醒。
- 明确可重试的拒绝最多尝试三次。交易提醒的响应丢失标为 `unknown`，避免重复打扰。定时清理超过投递截止时间七天的任务。排查可以只看汇总 `SELECT kind,state,count(*) FROM telegram_alerts GROUP BY kind,state`。

## 发布前验证

1. 在仓库根目录执行 `npm test`、`npm run typecheck`、`node scripts/check-staging.mjs` 和 `node scripts/check-staging.mjs --telegram-cron`。这两种离线构建均不访问部署目标，也不改变线上配置。
2. 后续获准更新 Staging 时，先备份测试 D1，确认已应用至 0010，再应用 `0011_telegram_alerts.sql`，再更新 Worker 和 Pages。核对会员数、余额、优惠券和历史发放记录没有变化。
3. Staging 模板默认无定时任务。若需要无人访问时也及时处理到期提醒、重试和清理，需在获准的独立配置中启用唯一的 `*/5 * * * *`。该分支只处理提醒，不执行佣金结算。使用 `--telegram-cron` 生成对应的临时配置，启用后用同一参数配合 `--ready` 检查远程设置。默认检查仍要求零定时任务。离线构建不会启用定时任务。
4. 在测试 Bot 私聊核对销售员入口、游客抽奖、手机号领奖、登录后直达优惠券、订阅后新发放与到账消息。重复提交同一测试单应只收到一次，核销后不再收到到期提醒。退订后重新发放，会员余额应增加且无私信。从转盘和券包入口用原手机号重新登录，核对已领取结果可见、切号后清除旧提示。最后用普通手机浏览器验证无 Telegram 也能抽奖领奖。
