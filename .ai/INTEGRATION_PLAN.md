# Integrate the MVP into evo-lucky-wheel

Assessment date: 2026-12-06. Implemented locally in `C:/Users/tgy_3/Documents/Codex/evo-lucky-wheel` on `codex/integrate-worker-pages`; see HANDOFF.md for verification. No commit, push, or deployment performed. The baseline and sequence below record the approved plan.

## Verified baseline

- Target: https://github.com/izfoo0121-lab/evo-lucky-wheel, default branch `main`, inspected HEAD `cd6abfb1378f065162d232ba52df1a59f305b7a0`, 57 reachable commits after fetching full history.
- Target files: `README.md`, `index.html`, `evo lucky draw2.html`.
- Both original pages use localStorage and external Google Apps Script endpoints. Preserving files does not migrate their data or integrate them with D1.
- Source: current `init_mvp_scaffold` worktree, based on an unrelated Playground container commit, with 48 staged project files. No source project commit exists yet.
- Current Pages public directory is `apps/web/public`; `/agent` rewrites to `/agent.html`. Worker uses port 8787; Pages uses port 8788 locally.

## Recommended repository layout

Use a NEW independent full clone of evo-lucky-wheel and create `codex/integrate-worker-pages` from its current `origin/main`. Keep this source worktree unchanged as a backup. Do not replace its remote or merge unrelated Playground history.

```text
index.html                         original, unchanged
evo lucky draw2.html               original, unchanged
README.md                          retain original text, append project entry points
docs/mvp-setup.md                   source MVP README and operational instructions
.gitignore                         portable exclusions for secrets/generated files
.env.example                       development template only
package.json / package-lock.json   MVP npm workspaces
scripts/dev.mjs                    combined local runner
apps/worker/                       API, migrations, tests, seed and configuration
apps/web/                          Pages Functions and H5
  public/index.html                new H5 entry
  public/agent.html                agent console
  public/legacy/index.html         byte-identical copy of original index.html
  public/legacy/evo lucky draw2.html byte-identical copy of original second page
.ai/                               retained handoff and integration record
```

## Implementation sequence when requested

1. Refresh remote refs, clone the full target history into a separate directory, inspect its current instructions and tree, and create the integration branch. Recheck whether files changed since this assessment.
2. Record original page blob hashes and target base commit. Copy only an explicit source file manifest, excluding source `.git`, `.dev.vars`, dependencies, Wrangler state, databases, and generated files. Use working-tree versions, including the latest handoff; do not blindly export stale index contents.
3. Resolve the only existing filename collision, README.md, by keeping its original text and appending an overview. Put the source README in docs/mvp-setup.md, clarifying that commands run from repository root.
4. Keep original root HTML files byte-identical; add byte-identical copies under apps/web/public/legacy. No root HTML replacement and no automatic data migration or Apps Script changes.
5. Adapt `.gitignore`: retain secret/dependency/runtime exclusions, but remove the source-specific `!*` workaround and its container-repository comment. A normal independent clone does not need those lines.
6. Install with npm.cmd ci, run typecheck/tests, initialize only the new local D1 instance, and smoke-test npm.cmd run dev. Create local secrets separately from the template if needed; never stage them.
7. Verify original root page hashes, legacy copy hashes, ancestry from origin/main, staged file list, ignored sensitive paths, and diff whitespace. Test H5, API proxy, agent route and both legacy URLs, plus Ctrl+C port cleanup. Do not submit old-page forms to production Apps Script during verification.
8. Leave all integration edits locally reviewable and uncommitted. No push, PR, deployment, domain change, or production migration without a subsequent request.

## Routing and deployment boundary

- Existing root files and their URLs remain in the repository. Actual current hosting settings/domain were not inspected, so unchanged live hosting must be verified before any deployment change.
- A future Cloudflare Pages deployment would serve apps/web/public: `/` is new H5, `/agent` is the console, `/legacy/` is the original index, and `/legacy/evo%20lucky%20draw2.html` is the second original page.
- Keeping files at root does not automatically publish them from apps/web/public; the explicit legacy copies solve that for a future Pages deployment.
- Existing GitHub Pages/static hosting can remain as-is while the new Cloudflare app is reviewed separately. Do not switch the existing public domain in this integration task.
- If the eventual requirement is old-page appearance with new API behavior, that is a separate frontend adaptation task, with explicit mapping of prize, identity, coupon and referral flows. Existing browser records/Apps Script data do not become new system records automatically.

## Why this approach

The target's 57 commits remain ancestors of future integration commits. Original HTML remains unchanged, source work is preserved separately, and future diffs contain only the new MVP and documentation. Moving the old pages or merging the unrelated container history adds avoidable review and URL risks.
