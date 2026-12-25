# evo-lucky-wheel
Evo lucky

## Worker + Pages MVP

See the [EVO Club acceptance checklist](docs/mvp-acceptance.md) for the current
H5, Telegram, voucher and offline sales flows.

The original `index.html` and `evo lucky draw2.html` remain unchanged at the
repository root. They retain their existing Google Apps Script integrations.

The new application lives in `apps/web` (Cloudflare Pages H5 and agent console)
and `apps/worker` (API, Telegram webhook, and D1). It has separate data and does
not automatically import the original pages' browser or Apps Script records.

See [MVP setup and verification](docs/mvp-setup.md) for dependencies, local
environment setup, database initialization, and deployment reference.
Run all commands from this repository root. After setup, start both services:

```powershell
npm.cmd run dev
```

Local URLs:
- New H5: http://127.0.0.1:8788/
- Salesman console: http://127.0.0.1:8788/salesman
- Owner console: http://127.0.0.1:8788/admin
- Legacy Agent console: http://127.0.0.1:8788/agent
- Original page copy: http://127.0.0.1:8788/legacy/
- Second original page copy: http://127.0.0.1:8788/legacy/evo%20lucky%20draw2.html

The legacy copies are preserved snapshots. Their forms still target existing
external Apps Script services; do not submit them during local smoke tests.
This integration does not change existing hosting or public domains.
