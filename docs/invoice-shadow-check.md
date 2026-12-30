# PDF 单据影子比对

Worker 接收销售员私聊发送或转发的 PDF，在 D1 登记待查任务和本机检查结果。顾客仍由销售员在销售页手动发放抽奖机会。任何核对结果都不会发放、冲正、改次数或触发 Telegram 通知。本机脚本尚未实现，影子阶段须用独立历史库，避免影响正式查重。

## 上线与绑定

上线顺序为 0016 → 0017 → 密钥 → Worker → 绑定 → 开关。本次均未执行。

1. 依次应用两次迁移。在目标 Worker 项目中通过 `npx wrangler secret put INVOICE_CHECKER_KEY` 交互设置独立随机密钥（至少 32 字符），安全同步给本机检查程序。沿用 `TG_WEBHOOK_SECRET`、`TG_BOT_TOKEN` 和 `ADMIN_API_KEY`，如需配置也用 `npx wrangler secret put <名称>`。下载要求 `TG_API_MODE=real`。密钥不要写入仓库或日志。
2. 部署后，管理员用 `X-Admin-Key` 请求 `GET /api/admin/salesmen`，核实销售员及本人的 Telegram 数字 ID。对 `PUT /api/admin/salesmen/SELLER_A/telegram` 发送 `{"telegramUserId":"<本人数字ID>"}`。必须是无前导零、最多 16 位的正安全整数字符串。重复绑定同一人有效，传 `{"telegramUserId":null}` 解绑。返回的 `salesman.telegramUserId` 仅管理员可见。错误为 403 `ADMIN_FORBIDDEN`、400 `INVALID_TELEGRAM_ID`、404 `SALESMAN_NOT_FOUND`、409 `TELEGRAM_ID_IN_USE`。
3. 将 Worker 变量 `INVOICE_CHECK_MODE` 设为 `shadow` 开始收件。仅登记已绑定且启用的销售员，已知大小超过 20 MiB 的文件不入队，大小未知可入队。未匹配时仅回复中性提示。请本人私聊 Bot 发送 `/id` 获取数字 ID，勿用 PDF 查号。绑定也会开通启用中销售员的 Telegram 工作台，详见[私聊登记和撤销](phase-1d-telegram.md#私聊登记和撤销)。清除开关或改为其他值即停止收件，仍可处理存量任务。

## 本机接口

前缀为 `/api/invoice-checker`。仅用 `X-Checker-Key` 鉴权，不接受管理员头或 Bearer 替代。未配置或密钥过短返回 503 `CHECKER_NOT_CONFIGURED`，缺少或不匹配返回 403 `CHECKER_FORBIDDEN`。所有响应均为 `Cache-Control: private, no-store`，错误码在 `error.code`。下载和提交找不到记录时返回 404 `CHECK_NOT_FOUND`。

- `GET /jobs?limit=20` 只读，按 `received_at,id` 升序返回 `{"jobs":[{"id":"CHECK_A","salesman_code":"SELLER_A","received_at":1,"file_size":null}]}`。时间为 Unix 秒，大小为字节。仅列出 `check_status IS NULL` 的任务，不加锁。默认 20，超出 1–50 或非整数返回 400 `INVALID_PAGINATION`。
- `GET /jobs/:id/file` 流式返回 PDF 附件，文件名为检查 ID 加 `.pdf`，已完成的记录也可下载。机器人配置不符返回 503 `TG_CONFIG_MISSING`，上游失败返回 502 `TELEGRAM_FILE_UNAVAILABLE`。若响应已开始后传输中断，应丢弃残件并重新下载。
- `POST /jobs/:id/result` 提交不超过 16 KiB 的 JSON。下面所有字段都必填，各层不得添加字段。格式错误或超限返回 400 `INVALID_CHECK_RESULT`。首次成功返回 200 `{"id":"CHECK_A","check_status":"PASS","checked_at":1,"replayed":false}`。对象键序和单号首尾空格规范化后，相同内容重传保留原时间并返回 `replayed:true`，数组顺序保留。不同内容返回 409 `CHECK_ALREADY_RECORDED`。

```json
{
  "check_status": "PASS",
  "invoice_number": "INV-001",
  "invoice_date": "2026-12-27",
  "quantities": [{"uom": "UOM_A", "quantity": "10"}],
  "issue_codes": [],
  "file_sha256": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
  "checker_version": "CHECKER_A"
}
```

单号去首尾空格后 1–80 字符，日期为有效的 `YYYY-MM-DD`，哈希为 64 位小写十六进制，三者均可为 null。数量最多 50 项，单位 1–20 字符且不重复，单号与单位禁用控制字符。数量为最多 64 字符的普通十进制字符串，可有负号和小数部分，不接受指数。问题码最多 30 个，不重复且匹配 `^[A-Z][A-Z0-9_]{1,63}$`，版本匹配 `^[A-Za-z0-9._-]{1,64}$`。

`PASS` 要求正式非 TMP 单号（与销售页发放规则一致）、日期、哈希、至少一项数量且每项大于零，问题码为空。其他状态至少有一个问题码。本机按下表从上到下取第一个符合的状态。

| 优先级从高到低 | 情形 |
| --- | --- |
| REJECTED | 无效 PDF、有密码或损坏、无文字、TMP 临时单号 |
| MANUAL_REVIEW | 同号内容不同、疑似重复、金额不符、缺字段、两次提取不一致、一个 PDF 多张单、检查程序出错 |
| DUPLICATE | 同一文件，或同号且内容相同 |
| PASS | 没有问题 |

## 人工发放比对（只读）

只列已核对记录，按规范化单号匹配。已冲正的发放视为未发放。无可用单号时也无法匹配，需人工复核。历史同号的有效发放逐条列出。单位换算规则未定，仅并排展示数量，不自动判定数量差异。

```sql
SELECT c.id AS check_id, c.check_status, c.reference_key,
       c.salesman_id AS check_salesman, g.salesman_id AS grant_salesman,
       g.id AS grant_id,
       CASE WHEN g.id IS NULL THEN '未发放'
            WHEN g.salesman_id <> c.salesman_id THEN '销售员不一致'
            ELSE '已发放' END AS grant_status,
       json_extract(c.result_json, '$.quantities') AS invoice_quantities,
       g.purchase_quantity AS granted_quantity
FROM invoice_checks c
LEFT JOIN active_ticket_grant_invoices g ON g.reference_key = c.reference_key
WHERE c.check_status IS NOT NULL
ORDER BY c.received_at, c.id, g.id;
```
