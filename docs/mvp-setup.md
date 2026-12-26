# TG + H5 Growth & Offline Redemption MVP (Cloudflare Native)

Run local setup commands from the repository root. For current EVO Club acceptance, see [salesman attribution](salesman-testing.md), [purchase spins](salesman-ticket-grants-testing.md), [redemption and reconciliation](../staging/README.md#phase-1c-b2-线下核销) and [Telegram](phase-1d-telegram.md). The original Agent, task and commission walkthrough below is historical.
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
  - REST API (`/api/*`) + Telegram Bot Webhook (`/webhook/telegram`) + Cron Trigger (`scheduled`).
- **Cloudflare D1** (`apps/worker/migrations/0001_init.sql`):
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
    │   ├── migrations/0001_init.sql  # D1 schema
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
   - In the verification modal, click **Send OTP** (in `SMS_PROVIDER=mock` + `ALLOW_MOCK_OTP=true`, debug code `123456` is auto-filled/shown) -> click **Verify SMS & Continue**.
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
   ```powershell
   curl.exe -X POST http://127.0.0.1:8787/api/admin/settle-commissions -H "X-Admin-Key: dev-admin-key-change-me"
   ```
   (In production, the `[triggers] crons = ["0 * * * *"]` handler runs `settleMatureCommissions` automatically.)

5. **Test Telegram Bot Webhook locally**:
   ```powershell
   curl.exe -X POST http://127.0.0.1:8787/webhook/telegram ^
     -H "Content-Type: application/json" ^
     -H "X-Telegram-Bot-Api-Secret-Token: dev-tg-webhook-secret" ^
     -d "{\"update_id\":1,\"message\":{\"message_id\":1,\"chat\":{\"id\":12345,\"type\":\"private\"},\"text\":\"/start ref_DEMO888\"}}"
   ```

---

## Production Deployment Notes

Production changes require explicit authorization. Keep production configuration, Pages, Worker, D1, Bot, Turnstile and secrets separate from local development and Staging.

1. Verify the intended D1 binding `DB`, back up existing data and check migration history. Apply only missing migrations in sequence through `0013` for this candidate. Keep guest admission paused during cutover. **Never import the local demo `seed.sql` into production.** Review campaign dates, stock, budgets and salesman access before opening the service.
2. Use `APP_ENV=production`, `ALLOW_MOCK_OTP=false`, `TURNSTILE_MODE=real` and `TG_API_MODE=real`. Configure an actual SMS provider (`twilio_verify` or `webhook`) and its secrets. Exclude mock and Staging OTP settings.
3. Keep `JWT_SECRET`, `ADMIN_API_KEY`, `TURNSTILE_SECRET_KEY`, `TG_BOT_TOKEN` and `TG_WEBHOOK_SECRET` in production Worker secrets. Match `TG_BOT_USERNAME`, `WEBAPP_PUBLIC_URL`, `CORS_ORIGIN`, the Mini App and webhook to the production Bot and HTTPS site.
4. Verify that the Pages Service Binding `API` targets the production Worker for both `/api/*` and `/webhook/*`. Keep the local `API_ORIGIN` fallback out of production.

### Live Turnstile and OTP verification

Set Worker `TURNSTILE_SITE_KEY` to your public widget site key and `TURNSTILE_SECRET_KEY` to its matching private secret. Register the Pages/custom hostname in the Turnstile widget settings. `/api/auth/config` exposes only the public site key. The secret stays in Worker bindings. Verify that the browser requires a successful challenge before requesting an OTP and obtains a fresh token after each attempt, including failures. Reserve `TURNSTILE_MODE=mock` for local development. Production requires a real widget.

OTP verification reserves each attempt atomically before contacting the provider. All admitted attempts, including provider errors, count toward the five-attempt cap. An exhausted challenge can remain `PENDING` while admitted requests finish: `attempts >= max_attempts` prevents further admission without prematurely rejecting an already-admitted valid response. Failed responses never rewrite terminal status, and successful responses must still be unexpired at consumption.
