# 每日转盘

迁移 `0015_daily_wheel.sql` 新增独立表，默认关闭，每人每天上限为 1。按 UTC+8 自然日计数。复用 `TG_BOT_TOKEN`，无新增环境变量。两个接口均返回 `Cache-Control: no-store`。

## 本地测试页

独立页面仅供本地测试。现有页面没有入口，Staging 发布包仍只包含原白名单的 23 个文件。启动本地 Web 服务（根目录 `npm.cmd run dev:web`），访问 [模拟抽奖](http://127.0.0.1:8788/daily-wheel?mock=success)。仅 `localhost`、`127.0.0.1`、`[::1]` 支持下列 `mock` 参数，页面会显示“模拟模式”。

| mock | 操作与预期 |
| --- | --- |
| `success` | 每日可抽 3 次，依次返回 Prize_1、Prize_2、Prize_3 |
| `limit` | 点击后提示今日次数已用完 |
| `disabled` | 转盘关闭，禁止新抽 |
| `empty` | 奖品列表为空，禁止新抽 |
| `expired` | 点击后提示凭证已过期，保留请求键 |
| `offline` | 首次抽奖已入账但响应丢失。同一标签页刷新也不会自动抽奖，点击“继续上次抽奖”取回原结果，剩余 2 次 |

模拟记录存放在当前标签页的 sessionStorage。未决请求键优先存入 localStorage，按模式和用户分开。存储不可用时退回内存，刷新后可能无法恢复。等分扇区只用于展示。配置不含个人次数，抽奖前显示“待确认”。

点击后两个按钮立即锁定。收到有效结果后，转盘从当前角度顺时针转至少 5 圈，3.6 秒后停在奖品中心。停稳时高亮中奖扇区，等待 1200 毫秒后弹出结果卡片，彩纸约 2 秒后消失。按 Esc 或“知道了”关闭，页面保留结果和高亮，直到下次抽奖或重新加载。开启系统“减少动态效果”后直接显示静态结果。奖品已不在列表时直接显示卡片，不转动或高亮。

请求超时、断网或响应异常时不播放中奖反馈。点击“继续上次抽奖”用原键确认，凭证过期时需先重新登录。跨日找回时显示原抽奖日期，今日剩余次数显示“待确认”。

本地接口联调时启动 Web 和 Worker（`npm.cmd run dev`），访问 [真实接口模式](http://127.0.0.1:8788/daily-wheel)。需要已有相应表的本地 D1 和 Telegram 提供的有效启动数据。缺少启动数据时不能抽奖。其他域名和未知场景忽略模拟参数，真实请求失败也不会切换到模拟模式。

## 接口

- `GET /api/daily-wheel/config` 公开返回 `enabled`（布尔值）、`daily_limit` 和 `prizes`。仅列出 `is_active = 1` 的奖品，按 `sort_order` 升序，每项仅含 `prize_id`。
- `POST /api/daily-wheel/spin` 接收 JSON 对象 `{ "initData": "..." }`，请求头 `Idempotency-Key` 必填，长度 8–128，仅允许英文字母、数字、下划线和连字符。所有环境均验签。用户身份取自验签结果，服务端在启用、有库存、权重大于零的奖品中按权重抽取。
- 成功返回 `prize_id`、`spin_id`、`spin_date`（`YYYY-MM-DD`）和 `remaining_today`。每次新抽使用新键。重试须携带有效的 `initData` 和原键。同一用户跨日或关闭后仍可重放原结果，剩余次数按当前上限减去原日期已用次数计算，最低为 0。不同用户的键互相独立。

## D1 配置示例

```sql
-- 开启并设置每日上限，允许 0 到 100
UPDATE daily_wheel_config SET enabled = 1, daily_limit = 3, updated_at = unixepoch() WHERE id = 1;

-- NULL 表示不限库存，有限库存不得低于已用数
UPDATE daily_wheel_prizes SET weight = 70, stock_total = NULL, is_active = 1, sort_order = 1
WHERE prize_id = 'Prize_1';

-- 关闭新抽
UPDATE daily_wheel_config SET enabled = 0, updated_at = unixepoch() WHERE id = 1;
```

## 错误

| HTTP | `error.code` | 含义 |
| --- | --- | --- |
| 400 | `INVALID_BODY` / `INVALID_IDEMPOTENCY_KEY` | JSON、字段类型或请求键不合法 |
| 401 | `INVALID_TG_PROOF` / `TG_PROOF_EXPIRED` | 凭证缺失、无效、身份不合法或已过期 |
| 403 | `CAMPAIGN_DISABLED` | 未开启 |
| 409 | `DAILY_LIMIT_REACHED` | 当日次数已用完，含上限为 0 |
| 503 | `TG_CONFIG_MISSING` | 未配置验签所需的环境变量 |
| 503 | `NO_PRIZES_AVAILABLE` | 无可抽奖品，不扣次数 |
| 503 | `STOCK_CONTENTION` | 竞争后连续 4 次未成功，可用原键重试 |
| 500 | `INTERNAL_ERROR` | 服务异常，保留原键重试 |
