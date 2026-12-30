# TG + H5 Growth & Offline Redemption MVP (Cloudflare Native)

Run local setup commands from the repository root. For current EVO Club acceptance, see [salesman attribution](salesman-testing.md), [purchase spins](salesman-ticket-grants-testing.md), [redemption and reconciliation](../staging/README.md#phase-1c-b2-线下核销) and [Telegram](phase-1d-telegram.md). The original Agent, task and commission walkthrough below is historical.

For the Staging integration release, follow the [approval and migration runbook](integration-release.md). Confirm the exact migration history, apply only `0014`, pause redemptions and check duplicate groups before applying only `0018`. The local setup commands below are for development.

Before local startup, create a local-only development configuration:

```powershell
if (-not (Test-Path apps/worker/.dev.vars)) { Copy-Item .env.example apps/worker/.dev.vars }
```

The template uses development placeholders and mock services. `.dev.vars` is
ignored by Git; never add real credentials to tracked files.

Original **Plan 1** scaffold
- **Cloudflare Pages** (`apps/web`):
  - C-end H5 WebApp (`/`) — primary entry for offline QR / WhatsApp / social links, compatible with Telegram Mini App auto-login.
  - Offline Agent Redemption Console (`/agent` or `/agent.html`) — camera QR scan + manual coupon lookup + deal amount input + commission trigger.
  - Pages Functions (`functions/api/[[path]].ts`, `functions/webhook/[[path]].ts`) proxy `/api/*` and `/webhook/*` to the Worker (via Service Binding in production or `API_ORIGIN` locally), exposing **zero origin server IP**.
- **Cloudflare Workers** (`apps/worker`):
  - REST API (`/api/*`) + Telegram Bot Webhook (`/webhook/telegram`) + Cron Triggers (`scheduled`).
- **Cloudflare D1** (`apps/worker/migrations/`):
  - Relational SQLite schema with atomic stock locks, immutable financial ledger (`ledger_entries`), Level-1 commission rules (Level-2 reserved), idempotency constraints, and D1-backed OTP rate limits.

---

## Project Structure

```text
.
├── .env.example
├── package.json
└── apps/
    ├── worker/
    │   ├── wrangler.toml
    │   ├── .dev.vars                 # Local dev secrets (gitignored)
    │   ├── migrations/               # D1 migrations through 0018
    │   ├── seed.sql                  # Demo prizes, L1/L2 rules, AGENT01, DEMO888
    │   ├── src/
    │   │   ├── index.ts
    │   │   ├── lib/                  # crypto/JWT, Turnstile, rate-limit, SMS adapters, Telegram HMAC
    │   │   ├── services/             # auth, wheel, task, agent, wallet
    │   │   └── routes/               # auth, wheel, tasks, wallet, agent, admin, telegram-webhook
    │   └── test/                     # Node unit tests
    └── web/
        ├── wrangler.toml
        ├── functions/                # Pages Functions proxy to Worker
        └── public/
            ├── index.html            # C-end H5 WebApp
            ├── agent.html            # Agent QR Scan & Redemption Console
            ├── css/app.css
            └── js/                   # app.js, agent.js, api.js, qr.js
```

---

## Local `wrangler` Setup & End-to-End Testing

### 1. Install dependencies
Use Node.js 22.12.0 or newer supported LTS (verified with Node.js 24.15.0).
Wrangler is pinned to 4.171.0 with its matching Workers type package; use the
lockfile for reproducible installs:

```powershell
npm.cmd ci
```

Wrangler 4 migration reference:
https://developers.cloudflare.com/workers/wrangler/migration/update-v3-to-v4/

### 2. Initialize local D1
```powershell
npm.cmd run db:migrate:local
```

Migration 0013 starts with new guest trials paused. For a fresh local demo,
open the owner panel under 奖品与预算 → 新游客试玩, check the current state
and enable trials after verifying the local Worker and Pages versions.
Existing legacy claims must settle normally. See the [cutover guide](../staging/README.md).

Only for an isolated local demo of the legacy flow, seed sample data with

```powershell
npm.cmd run db:seed:local
```
Seeded demo data includes:
- **Wheel Prizes**: `VIP20` (20% off), `OFF10` ($10 off), `OFF5` ($5 off), `EXTRA1` (+1 ticket), `THANKS` (5% off).
- **Commission Rules**: Level-1 active (`8%` of offline deal amount, `settle_delay_hours = 0`), Level-2 reserved (`is_active = 0`).
- **Demo Offline Agent**: Code `AGENT01`, PIN `888888`.
- **Demo Referrer**: Referral code `DEMO888`.

### 3. Start Worker & Pages locally

Start both services in one terminal:
```powershell
npm.cmd run dev
```

Open `http://127.0.0.1:8788`. Worker runs on `http://127.0.0.1:8787`.
Press **Ctrl+C** to stop both services and their child processes. If either service
exits, the runner stops the other and returns a nonzero exit code.
Database initialization remains a separate step above.

You can also start each service separately in two terminals:

Terminal 1 — Cloudflare Worker + local D1 (`http://127.0.0.1:8787`):
```powershell
npm.cmd run dev:worker
```

Terminal 2 — Cloudflare Pages (`http://127.0.0.1:8788`):
```powershell
npm.cmd run dev:web
```

> Note on Windows PowerShell: if execution policy blocks `npm` or `npx`, invoke `npm.cmd` and `npx.cmd` directly.

### 4. Historical Plan 1 walkthrough

The old Tasks, wallet and Agent steps describe the original demo. In EVO Club use `/salesman` for offline redemption and `/admin` for manual reconciliation. Redeeming a Club voucher does not pay a commission.

1. **Attribution + Spin First, Verify Later**:
   - Open `http://127.0.0.1:8788/?ref=DEMO888&utm_source=whatsapp` in your browser.
   - Click **Spin Now** without signing in -> Worker runs weighted draw + reserves 1 prize unit (`stock_reserved`) and issues a 30-min `claimToken`.
   - In the verification modal, click **Send OTP**. With local mock SMS and debugging enabled, use the displayed code and click **Verify SMS & Continue**.
   - Or click **Local Mock: Telegram 1-Click Login**.
   - Check the **Coupons** tab: your won voucher is now `ISSUED` with a scannable QR code (`TG-XXXX-XXXX`).

2. **Tasks & Channel Boost**:
   - Open the **Tasks** tab -> click **Check In (+1)** to earn a daily spin ticket.
   - Click **Bind Telegram** (if signed in via SMS) -> enter any mock TG ID (e.g. `777001`; prefix `nonmember_` simulates a user who has not joined the channel) -> click **Verify (+2)** to test `getChatMember` validation.

3. **Agent Scan & Offline Redemption (Triggers Commission)**:
   - Open `http://127.0.0.1:8788/agent` (or `/agent.html`).
   - Sign in with `AGENT01` / `888888`.
   - Scan the customer's QR code via camera or paste the coupon code (e.g. `TG-XXXX-XXXX`) -> click **Lookup**.
   - Enter the offline deal amount (e.g. `100.00`) -> click **Confirm Offline Redemption**.
   - Coupon transitions atomically to `REDEEMED`; Level-1 commission (`8%` = `$8.00`) is credited to referrer `DEMO888` as `PENDING` with an immutable `ledger_entries` row.

4. **Settle Pending Commissions -> Available**:
   Send a local `POST /api/admin/settle-commissions` with the `X-Admin-Key` header from the local `ADMIN_API_KEY` secret. In production, the hourly trigger runs `settleMatureCommissions`.

5. **Test Telegram Bot Webhook locally**:
   Send a local `POST /webhook/telegram` with a synthetic private-chat update and the `X-Telegram-Bot-Api-Secret-Token` header from the local `TG_WEBHOOK_SECRET` secret.

---

## Production Deployment Notes

Production changes require explicit authorization. Keep production configuration, Pages, Worker, D1, Bot, Turnstile and secrets separate from local development and Staging.

1. **D1 migrations.** Verify the target `DB`, backup and migration history. Keep guest admission paused during cutover. On a new database apply `0001`–`0018` in order. On a database through `0017` missing `0014`, apply `0014` first. In both cases use a migration directory ending at `0017` for the first pass. Run the [duplicate check](#redemption-preflight) and proceed with `0018` only on zero. Wrangler applies all pending files without pausing for this check. Never import local demo `seed.sql` into production.
2. **Worker.** After verifying the migrations, deploy the compatible Worker. Verify its bindings, real OTP and Turnstile providers, Bot and both production cron triggers below. Check health and access controls before switching Pages.
3. **Pages.** Verify the `API` service binding points to that Worker for `/api/*` and `/webhook/*`. Keep the local `API_ORIGIN` fallback out of production. Deploy Pages last. Verify campaign dates, stock, budgets, staff access and receipt recovery before reopening.

| Required production cron | Work performed |
| --- | --- |
| `0 * * * *` | Reclaim expired guest holds without a pending member claim and settle mature legacy commissions. When weekly info is enabled, prepare the draft during the Thursday morning window and process the weekly queue. |
| `*/5 * * * *` | Process Telegram alerts and the weekly queue when enabled. Skip hold cleanup and commission settlement. |

Check deployed triggers separately from the local development template. Staging skips hold cleanup and settlement, even on an hourly event. Its optional five-minute schedule can dispatch queued weekly messages. Automatic draft preparation requires an hourly event.

### Redemption preflight

After `0017`, run this authorized read-only check against the target database. It returns only the number of normalized invoice keys shared by multiple redemptions.

```sql
SELECT COUNT(*) AS duplicate_groups
FROM (
  SELECT 1 FROM club_redemption_invoices
  GROUP BY reference_key HAVING COUNT(*) > 1
);
```

Proceed only on zero. If duplicates exist or index creation fails, stop the rollout and request reconciliation. Never delete or rewrite receipts to force the migration. `0018` builds a unique index using the expression from `0016` before dropping the redundant lookup index. A failed uniqueness check leaves the old index intact. The new index also serves lookups by `reference_key`.

Each invoice can redeem one Club voucher. Receipts retain the trimmed, uppercased spelling. Uniqueness ignores spaces, `-`, `_`, `.` and `/` and preserves leading zeros. A second locked voucher for the same key gets HTTP 409 `INVOICE_CONFLICT`. A separate grant can share the key if the member, salesman and quantity match. New temporary references are rejected. To recover a receipt, including a historical temporary one, retry the original request with the same lock ID and invoice spelling.

### Worker configuration

The following list covers [Worker Env](../apps/worker/src/types.ts). Required settings target the deployed Club site. Conditional settings apply only to the named feature or environment. Use separate secrets per environment and keep credential-bearing URLs in secrets. Review names and binding types only.

| Ordinary variable or binding | Requirement | Use |
| --- | --- | --- |
| `DB` | Required binding | Environment-specific D1 database |
| `APP_ENV`, `SMS_PROVIDER` | Required | Environment and OTP provider selection |
| `WEBAPP_PUBLIC_URL`, `CORS_ORIGIN` | Required for deployment | Public HTTPS site for invites and Mini App links, and its allowed browser origin. Omitting the origin enables the request-origin fallback. |
| `TURNSTILE_MODE`, `TURNSTILE_SITE_KEY` | Required for non-local OTP | Real challenge and public widget key |
| `ALLOW_MOCK_OTP` | Required in Staging, optional elsewhere | Explicitly disable mock OTP in Staging. Never enable it in production. |
| `MOCK_OTP_CODE` | Optional, local only | Fixed mock code. Omit from Staging and production. |
| `TWILIO_ACCOUNT_SID`, `TWILIO_VERIFY_SERVICE_SID` | Conditional | Twilio Verify identifiers |
| `SMS_WEBHOOK_URL` | Conditional | Generic SMS webhook endpoint |
| `WHATSAPP_PHONE_NUMBER_ID` | Conditional | WhatsApp Cloud OTP adapter |
| `WHATSAPP_OTP_TEMPLATE_NAME` | Optional | Override the WhatsApp template |
| `TG_API_MODE` | Conditional | Real Bot messaging, alerts and file downloads |
| `TG_BOT_USERNAME` | Conditional | Bot links and commands addressed to the Bot |
| `TG_CHANNEL_ID` | Conditional | Channel membership verification only |
| `TG_CHANNEL_URL`, `TG_SUPPORT_URL` | Optional | Channel and support links. Store a private invitation as a secret. |
| `INVOICE_CHECK_MODE` | Optional | Enable PDF shadow intake. Omission disables new intake. |
| `COMMISSION_SETTLE_DELAY_HOURS` | Optional | Override the legacy commission rule delay |

| Worker secret | Requirement | Use |
| --- | --- | --- |
| `JWT_SECRET` | Required | Sessions and voucher credentials |
| `ADMIN_API_KEY` | Conditional | Browser admin key login and Staging owner-issued OTP |
| `TURNSTILE_SECRET_KEY` | Required for non-local OTP | Verify the matching widget |
| `STAGING_OTP_PHONES`, `STAGING_OTP_SECRET` | Conditional, Staging only | Owner-issued OTP allowlist and independent secret of at least 32 characters |
| `TWILIO_AUTH_TOKEN` | Conditional | Twilio Verify |
| `SMS_WEBHOOK_SECRET` | Optional | Sign outgoing SMS webhook requests when configured |
| `WHATSAPP_CLOUD_TOKEN` | Conditional | WhatsApp Cloud OTP adapter |
| `TG_BOT_TOKEN` | Conditional | Telegram sign-in, Bot API, reminders, channel checks and PDF downloads |
| `TG_WEBHOOK_SECRET` | Conditional | Telegram webhook authentication |
| `TG_OWNER_IDS` | Optional | Required for Telegram owner login. Salesman bindings live in D1. |
| `TG_WEEKLY_OWNER_IDS` | Optional | Required for weekly info reviewers and dispatch. Independent of owner login. Enable `callback_query` if the webhook filters updates. |
| `INVOICE_CHECKER_KEY` | Conditional | Checker API access, including pending jobs with intake disabled. Use an independent secret of at least 32 characters. |

### Live Turnstile and OTP verification

Register the Pages/custom hostname in the Turnstile widget settings. Of the two Turnstile keys, `/api/auth/config` exposes only the public site key. Verify that the browser requires a successful challenge before requesting an OTP and obtains a fresh token after each attempt, including failures. Reserve mock verification for local development.

OTP verification reserves each attempt atomically before contacting the provider. All admitted attempts, including provider errors, count toward the five-attempt cap. An exhausted challenge can remain `PENDING` while admitted requests finish: `attempts >= max_attempts` prevents further admission without prematurely rejecting an already-admitted valid response. Failed responses never rewrite terminal status, and successful responses must still be unexpired at consumption.
