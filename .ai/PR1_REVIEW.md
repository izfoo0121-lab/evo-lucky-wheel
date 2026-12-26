# PR #1 review — 2026-12-06

Reviewed head: 695af9e617dd3755226b31194036b3535ee0dd40.
PR: https://github.com/izfoo0121-lab/evo-lucky-wheel/pull/1

## GitHub status

- OPEN, not draft; MERGEABLE / CLEAN; no merge conflicts reported.
- Vercel and Vercel Preview Comments both SUCCESS. These are not the Worker typecheck/unit/E2E test suite. No GitHub Actions runs were returned by the repository API; no code-review approvals recorded.
- The pre-existing Vercel integration automatically deployed a preview after the previous push. This review did not trigger deployment, merge, comments, or code changes.

## Findings

### P1 — Withdrawal can debit twice for one idempotent request

Location: apps/worker/src/services/wallet.service.ts:207–229.
The balance UPDATE runs independently before the unique withdrawal INSERT. Concurrent identical requests both pass the initial lookup and debit; one INSERT fails. Actual-service reproduction with in-memory SQLite: $20 available, two $5 requests with one key -> $10 available/$10 withdrawn, only one $5 withdrawal record. Make the idempotency claim, debit, withdrawal and ledger writes one atomic operation, with rollback on failure and deterministic replay.

### P1 — Coupon state can commit without redemption/commission records

Location: apps/worker/src/services/agent.service.ts:174–180, 200–218.
The coupon becomes REDEEMED before dependent records are written. Reproduced concurrent requests for two coupons using the same key: both coupons REDEEMED, only one redemption record. A failure during later accrual can also leave incomplete commissions; retry returns an existing redemption rather than repairing it. Atomically commit the coupon transition, redemption, commission, wallet and ledger records, and reject mismatched replay inputs before mutation.

### P1 — Withdrawal replay lacks ownership validation

Location: apps/worker/src/services/wallet.service.ts:196–201.
The query filters only caller-supplied idempotency_key and returns the entire withdrawal, including payout_account. Another authenticated user who knows/reuses a key can receive someone else's payout details. Scope replay to user identity and operation, and validate matching request parameters; keys must not act as authorization. Similar actor checks are missing in spin and redemption replay paths. This is source-confirmed; no production account/key was used.

### P1 — Concurrent wrong OTP submissions bypass attempt limit

Location: apps/worker/src/services/auth.service.ts:200–205.
Attempts are calculated from an earlier read and written as an absolute value. Actual-service reproduction using in-memory SQLite: ten simultaneous wrong codes all rejected, but final attempts=1, max_attempts=5, status=PENDING. Reserve/increment attempts atomically with a status/expiry/limit predicate; only admitted attempts may verify, and completion must not reopen or overwrite a terminal challenge state.

### P1 — Live SMS authentication always sends a mock Turnstile token

Location: apps/web/public/js/app.js:505–510.
The request always sends mock-pass; no live widget is rendered or real challenge token collected. Backend lib/turnstile.ts sends this token to siteverify outside local mock mode, so switching to production/live settings breaks the main browser SMS authentication flow. Render the live widget with configured site key, send its issued token and handle expiry/reset. Static source proof; no external SMS or Turnstile request made.

### P2 — Concurrent authenticated spin retries consume extra tickets and stock

Location: apps/worker/src/services/wheel.service.ts:394–436 (unique INSERT at 431–436).
Ticket and stock mutations precede the unique spin insert. Reproduced five tickets becoming three after two same-key requests, but only one spin/reward and one uniqueness failure. Use an atomic idempotency reservation and transaction for ticket, stock, spin and reward creation.

### P2 — No eligible prizes still costs a ticket

Location: apps/worker/src/services/wheel.service.ts:404–407.
pickWeightedPrize throws after ticket debit when the eligible list is empty, bypassing the later refund branch. Reproduced NO_PRIZES_AVAILABLE with tickets decreasing from three to two. Check availability before charging and ensure all failure paths roll back the debit.

### P2 — Concurrent guest spins bypass one-trial check

Location: apps/worker/src/services/wheel.service.ts:251–265.
The fingerprint lookup and claim insertion are separate, without an atomic uniqueness guard. Reproduced two requests with one fingerprint producing different claim tokens, both claimable by the same user. Enforce the intended trial scope atomically before reserving stock, accounting for expiry/retry behavior.

## Evidence and limits

- Transaction findings were independently reviewed and reproduced with actual service imports and an isolated Node SQLite D1 adapter using the project schema/seed. OTP used actual verification code with an isolated SQLite challenge table. These demonstrate interleaving/partial-write defects; they were not production Cloudflare load tests.
- Previous seven passing tests primarily cover happy paths; they do not rule out the above concurrency failures. Add regression tests for each atomicity/ownership/limit failure when fixing.
- No application files were edited, no external review comments posted, and no commit/push/merge/deployment performed. This report and the handoff remain local and uncommitted.
- Recommendation: fix P1 findings before merge; fix the three P2 spin defects before exposing the MVP to users. Add CI running npm ci, typecheck and tests so Vercel checks are not mistaken for backend validation.

## 2026-12-06 — Local remediation completed

The findings above document the original PR head; their line numbers and reproductions describe the pre-fix code. All eight have now been addressed in the local working tree, with no commit or remote PR update.

| Original finding | Fix and regression evidence |
| --- | --- |
| Withdrawal duplicate debit | Atomic conditional D1 batch; money-regression covers same-key replay, competing withdrawals, rollback and balance/ledger consistency. |
| Partial coupon redemption/commission | Single atomic redemption/commission batch; money-regression injects failures at redemption, commission and ledger writes, including referrals. |
| Replay authorization leak | Owner and normalized business parameter validation for withdrawal/redemption, owner and operation validation for spins; regression conflicts return 409. |
| OTP concurrent attempts | Atomic bounded attempt admission before verification, fresh success expiry/status checks; auth-regression covers concurrency and late replies. |
| Hardcoded Turnstile mock token | Live widget with public site key, actual issued token, expiry/error/reset handling; mock token restricted to explicit local mock configuration. turnstile.test covers lifecycle. |
| Concurrent authenticated spin debit | Atomic admission, ticket/inventory mutation and reward creation; wheel-regression covers concurrent replay and last-ticket behavior. |
| No prizes costs ticket | Availability validated before debit and writes transactional; wheel-regression verifies unchanged balance and rollback. |
| Multiple guest trials | Atomic fingerprint admission and reservation, including claim/reclaim; wheel-regression verifies concurrent requests share one claim. |

Validation: typecheck passed, all 47 tests passed, npm audit found zero vulnerabilities. Real local Wrangler/D1 HTTP smoke independently passed concurrent guest/spin/redemption/settlement/withdrawal and OTP admission checks, with owner/parameter rejection and balances verified. Original and legacy HTML files are unchanged. Services stopped; ports released. Live external Turnstile and real SMS remain untested; configure the public site key and intended provider credentials before live validation. See the appended HANDOFF entry for file scope and execution limits.
