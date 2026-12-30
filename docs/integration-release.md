# Staging 合成版发布手册

候选代码为 `local/integration-test@e89fcbe`，保留「老板」。只适用于本项目的 Staging。**建议等 2027-01-07 影子试跑总结后再发 Worker，保留现有 Pages，每周资讯保持关闭。不要直接推送合成分支。** 这里列出的是待审操作，所有云端命令（包括 `--remote`）、提交、推送和合并均未执行。2026-12-31 的本地实测见文末。

## 审批清单

每行单独授权，前一行通过不授权下一行。命令中的变量、函数和检查按下方同名步骤定义。每次只执行对应段，任一命令失败、身份不符或结果偏离预期就停。回滚、恢复业务、重试写操作也须另批。

| 编号与动作 | 命令或操作 | 影响与回退 | 建议 | 状态 |
| --- | --- | --- | --- | --- |
| G1 文档提交 | `git commit --only -m 'docs: document staged integration release' -- docs/integration-release.md docs/mvp-setup.md staging/README.md` | 仅本地三份文档，可另批反向提交 | 审稿后提交 | 待审批 |
| G2 公开内容检查与独立发布提交 | `git worktree add -b release/staging-integration $pub $base`，按 G2 复制审定差异，执行 `git -C $pub commit -m 'Integrate weekly info and redemption invoice checks for staging'` | 仅本机新增工作树和单父提交，可弃用，原分支不变 | 只发布与审定树完全相同的净改动 | 待审批 |
| G3 更新 PR #1 | `git push origin refs/heads/release/staging-integration:refs/heads/codex/integrate-worker-pages` | 公开一个提交和 20 个文件的差异，触发 PR CI。可反向提交，无法收回已公开历史 | 仅普通快进，不强推 | 待审批 |
| P 准备独立包 | `npm.cmd run check:staging -- --keep --telegram-cron --previous=offline-uuUsTE` | 仅新增本地构建目录，可弃用 | PR 通过后再组包 | 待审批 |
| S0 只读基线 | `Invoke-StageWrangler whoami`、`Invoke-StageWrangler deployments status --config $full`、`Test-StageHistory 16` 及 S0 余项 | 读取账号、版本、迁移历史和书签，无业务写入 | 先锁定实际 S7 回退版本 | 待审批 |
| S1 补 0014 | `Test-OnlyPending $to17 '0014_weekly_info.sql'` 后执行 `Invoke-StageWrangler d1 migrations apply $db --config $to17 --remote` | 新增资讯表、视图和触发器，回退代码不撤销 | 分目录执行 | 待审批 |
| S2 暂停核销并预检 | 协调停止新核销和重试，`Test-StageHistory 17`、`Test-NoDuplicate` | 暂停期间不能确认新核销。预检只返回组数，可取消窗口 | 零组且写入静默才继续 | 待审批 |
| S3 应用 0018 | `Test-OnlyPending $full '0018_redemption_invoice_key.sql'`、`Test-NoDuplicate` 后执行 `Invoke-StageWrangler d1 migrations apply $db --config $full --remote` | 新增唯一索引、删除旧普通索引。回退代码不撤销 | 不改历史数据 | 待审批 |
| S4 Worker | `Invoke-StageWrangler deploy --config $full --keep-vars --message "staging integration $release"` | 替换 Staging API 和 Bot 逻辑，可另批回到 S0 锁定版本 | 总结后发，维持 shadow 和五分钟计划 | 待审批 |
| S5 Pages | 在包的 pages 目录执行 `Invoke-StageWrangler pages deploy public --project-name evo-club-staging --branch staging --commit-hash $release` | 覆盖测试项目默认站点，可另批控制台回滚 | 本次无网页差异，建议跳过 | 待审批 |
| S6 上线核对与恢复 | `Test-StageHistory 18`、`Test-StageIndex`、`Test-StageSite`，核实队列后协调恢复核销 | 只读验证，恢复后可再次暂停。空登录可能写限流，另批 | 对照部署前后基线 | 待审批 |
| R 失败回退 | Worker 执行 `Invoke-StageWrangler rollback $workerBefore --config $full`，Pages 在控制台选 S0 的部署 | 逐项另批，均不撤销 D1 或已发消息 | 只回退失败的组件 | 待审批 |
| M 合并 main | `gh pr merge 1 --repo $repo --merge --match-head-commit $release` | 改变默认分支并触发 CI，需反向 PR 回退 | 本轮不合并，另审整份 PR | 待审批 |

## G1 至 G3 · 公开范围

2026-12-31 用 `gh pr view` 和 `git ls-remote` 核实 [PR #1](https://github.com/izfoo0121-lab/evo-lucky-wheel/pull/1) 为同仓库开放 PR，源为 `codex/integrate-worker-pages@576955b`，目标 `main@cd6abfb`。origin 的推拉地址一致，仅这两个远端分支。下次执行仍需重新核实。

**直接推送会带出四个提交**，即 `b105655`（每周资讯）、`912150e`（核销判重）、`097b219`、`e89fcbe`（两笔合并）。逐提交检查首父差异、提交说明和作者元数据发现，`b105655` 另改了 `.ai/HANDOFF.md`，含 8 行交接和本机路径。合并时恢复文件无法移除祖先历史。四笔提交都有非 GitHub 隐私邮箱元数据，另有署名尾注。禁止直接推送这些历史。公开树中只保留源分支原有的交接版本，不新增任何交接内容。

扫描覆盖四笔首父新增行、提交说明、净差异及本轮文档。按私钥头、常见凭证前缀、令牌格式、字面密钥赋值、邮箱、电话、长数字、本机路径、单号样式与禁入路径检查。净差异中长数字和单号命中为测试时间、测试常量与虚构样例，未发现真实凭据或真实单据。规则匹配不能证明零泄露。公开前仍须在本机审阅每个新增文件和最终提交的署名、正文、差异，不导出命中原文。

**建议只公开一个新的单父提交**，父节点固定为 `576955b`。新 SHA 待生成后登记。相对 PR 当前源，原有 19 项加本手册共 20 项。下列清单同时作为 G2 的精确路径白名单。不会新增 `apps/web`、`.wrangler`、`CLAUDE.md`、`docs/invoice-shadow-rollout.md`、交接、配置副本或截图。PR 相对 main 的旧差异另外审阅。

### G1 · 仅文档

在仓库根目录的新 PowerShell 窗口逐段执行。先确认用户已批准三份文档，分支、代码基线和暂存区无漂移。不要暂存原有本地文件。只在本地提交，不通过本步骤推送。

```powershell
$ErrorActionPreference = 'Stop'
$root = (git rev-parse --show-toplevel).Trim()
Set-Location -LiteralPath $root
$repo = 'izfoo0121-lab/evo-lucky-wheel'
$base = '576955b9019c0ae14224e0ce3f8563b56ea48b21'
$code = 'e89fcbe2dfbb8267276ad5abb3fc0c78019dc70b'
if ((git branch --show-current) -ne 'local/integration-test' -or (git rev-parse HEAD) -ne $code) { throw 'Wrong checkout' }
git status --short --untracked-files=all
git diff --cached --quiet
if ($LASTEXITCODE) { throw 'Index not empty' }
git add -- docs/integration-release.md docs/mvp-setup.md staging/README.md
if ($LASTEXITCODE) { throw 'Staging failed' }
git diff --cached --check
if ($LASTEXITCODE) { throw 'Whitespace error' }
git diff --cached --name-status
```

只允许上述三项，逐项看完再提交。若取消，仅对刚暂存的三项执行 `git restore --staged -- docs/integration-release.md docs/mvp-setup.md staging/README.md`。若已提交，保留原提交，另批纠正。

```powershell
git commit --only -m 'docs: document staged integration release' -- docs/integration-release.md docs/mvp-setup.md staging/README.md
if ($LASTEXITCODE) { throw 'Commit failed' }
$approved = (git rev-parse HEAD).Trim()
git diff --exit-code $code $approved -- apps scripts staging/worker.json staging/pages.json
if ($LASTEXITCODE) { throw 'Code drift' }
```

### G2 · 生成干净的发布提交

前提是 G1 的 SHA 已审定。只在新工作树生成发布提交，不变基、不改写历史。目录或分支已存在就停，不能覆盖。使用经批准的公开署名和 GitHub 隐私邮箱，仅本次进程生效。

```powershell
$paths = @(
  'apps/worker/migrations/0014_weekly_info.sql'
  'apps/worker/migrations/0018_redemption_invoice_key.sql'
  'apps/worker/src/index.ts'
  'apps/worker/src/lib/telegram-menu.ts'
  'apps/worker/src/routes/telegram-webhook.ts'
  'apps/worker/src/services/club-redemptions.ts'
  'apps/worker/src/services/weekly-callback.ts'
  'apps/worker/src/services/weekly-data.ts'
  'apps/worker/src/services/weekly-dispatch.ts'
  'apps/worker/src/services/weekly-issue.ts'
  'apps/worker/src/types.ts'
  'apps/worker/test/telegram-dispatch.test.ts'
  'apps/worker/test/ticket-grant-integrity.test.ts'
  'apps/worker/test/webhook-merge.test.ts'
  'apps/worker/test/weekly-info.test.ts'
  'docs/integration-release.md'
  'docs/mvp-acceptance.md'
  'docs/mvp-setup.md'
  'docs/phase-1d-telegram.md'
  'staging/README.md'
)
$changed = @(git diff --name-only $base $approved)
if ($LASTEXITCODE -or (Compare-Object $paths $changed -CaseSensitive)) { throw 'Unexpected public files' }
$pub = Join-Path (Split-Path $root -Parent) 'evo-lucky-wheel-release-staging'
git worktree add -b release/staging-integration $pub $base
if ($LASTEXITCODE) { throw 'Worktree creation failed' }
git -C $pub restore --source=$approved --staged --worktree -- $paths
if ($LASTEXITCODE) { throw 'Restore failed' }
git -C $pub diff --cached --check
if ($LASTEXITCODE) { throw 'Invalid diff' }
git -C $pub diff --cached --exit-code $approved
if ($LASTEXITCODE) { throw 'Trees differ' }
git -C $pub diff --cached --stat
git -C $pub diff --cached
```

确认无敏感信息、签名符合公开要求后，在同一窗口执行。失败可弃用新工作树，不触碰原工作树或 stash。

```powershell
$publicName = 'izfoo0121-lab'
$account = gh api user --jq '{login,id}' | ConvertFrom-Json
if ($LASTEXITCODE -or $account.login -cne $publicName -or [string]$account.id -notmatch '^[1-9][0-9]*$') { throw 'Cannot verify GitHub identity' }
$publicMail = "$($account.id)+$publicName@users.noreply.github.com"
if (!$publicName -or $publicMail -notmatch '^[^@\s]+@users\.noreply\.github\.com$') { throw 'Public identity required' }
$env:GIT_AUTHOR_NAME = $env:GIT_COMMITTER_NAME = $publicName
$env:GIT_AUTHOR_EMAIL = $env:GIT_COMMITTER_EMAIL = $publicMail
git -C $pub commit -m 'Integrate weekly info and redemption invoice checks for staging'
if ($LASTEXITCODE) { throw 'Release commit failed' }
$release = (git -C $pub rev-parse HEAD).Trim()
if ((git show -s --format=%P $release) -ne $base) { throw 'Incorrect parent' }
git diff --exit-code $approved $release
if ($LASTEXITCODE) { throw 'Release tree mismatch' }
git show -s --format=fuller $release
git diff --check $base $release
if ($LASTEXITCODE) { throw 'Invalid release diff' }
```

### G3 · 仅更新原 PR

重新确认 origin 的读写目标都是本仓库，发布树、单父历史和身份已受审。以下只读核对与推送分开，任一分支、SHA、PR 状态变化就停。若已推送后发现错误，先停发布，另批在发布分支创建反向提交并普通快进，不能用强推清除公开历史。

```powershell
gh pr view 1 --repo $repo --json state,baseRefName,baseRefOid,headRefName,headRefOid,isCrossRepository,isDraft
git ls-remote --heads origin
if ((git remote get-url origin) -ne (git remote get-url --push origin)) { throw 'Push URL differs' }
if ((git remote get-url origin) -notmatch '^((https://github\.com/)|(git@github\.com:))izfoo0121-lab/evo-lucky-wheel(\.git)?$') { throw 'Wrong origin' }
$dst = 'refs/heads/codex/integrate-worker-pages'
$src = 'refs/heads/release/staging-integration'
$tip = git ls-remote --heads origin $dst
if ($LASTEXITCODE -or ($tip -split '\s+')[0] -ne $base -or (git rev-parse $src) -ne $release) { throw 'Ref changed' }
```

仅获 G3 推送授权后执行。预期 PR #1 新头为 `$release`，Worker CI 对应同一 SHA 通过。失败或待定时不发布。

```powershell
git push origin refs/heads/release/staging-integration:refs/heads/codex/integrate-worker-pages
if ($LASTEXITCODE) { throw 'Push failed' }
gh pr view 1 --repo $repo --json headRefOid,state
gh pr checks 1 --repo $repo
```

## P · 生成两份独立配置

仅在批准本地组包后继续。使用 G1 的主目录及已审定的依赖，主目录 `HEAD` 的树必须等于 `$release`。P 只生成隔离副本，不覆盖既有 `.wrangler` 内容。先执行公共设置。以后在新窗口操作也要先做进程级清理，重新载入已审定的路径和 SHA。使用交互式终端，先移除当前进程的 CI 自动确认设置。只用仓库锁定的 Wrangler 4.171.0 和预先选定的 Staging OAuth 账号。

```powershell
Set-Location -LiteralPath $root
Remove-Item Env:CLOUDFLARE_API_TOKEN,Env:CLOUDFLARE_ACCOUNT_ID,Env:CF_API_TOKEN,Env:CF_ACCOUNT_ID,Env:CI -ErrorAction SilentlyContinue
$env:WRANGLER_SEND_METRICS = 'false'
$env:CLOUDFLARE_LOAD_DEV_VARS_FROM_DOT_ENV = 'false'
$env:CLOUDFLARE_INCLUDE_PROCESS_ENV = 'false'
$cli = Join-Path $root 'node_modules/wrangler/bin/wrangler.js'
function Invoke-StageWrangler {
  if ($env:CLOUDFLARE_API_TOKEN -or $env:CLOUDFLARE_ACCOUNT_ID) { throw 'Unexpected account override' }
  node $cli @args
  if ($LASTEXITCODE) { throw 'Wrangler failed' }
}
git diff --exit-code $release HEAD
if ($LASTEXITCODE) { throw 'Unexpected HEAD' }
if (git status --porcelain --untracked-files=all -- apps scripts staging package.json package-lock.json) { throw 'Build inputs changed' }
npm.cmd run typecheck
if ($LASTEXITCODE) { throw 'Typecheck failed' }
npm.cmd test
if ($LASTEXITCODE) { throw 'Tests failed' }
npm.cmd run check:staging -- --keep --telegram-cron --previous=offline-uuUsTE
if ($LASTEXITCODE) { throw 'Offline build failed' }
```

`offline-uuUsTE` 仅供脚本校验固定的历史静态摘要，不是当前部署或回滚目标。必须使用刚输出的独立包，禁止选“最新目录”或把仓库模板、开发配置直接部署。脚本会生成占位配置。只读取 S7 已审核的本机 Worker 配置副本，不复制源代码、历史库或变量文件。若副本缺失、包含明文密钥、与当前配置不同，停下重审。以下操作只改新包内的配置，保留 S7 运行参数和实际绑定。不要把配置或账号值贴到报告。

```powershell
$name = Read-Host 'New offline-XXXXXX directory name from this build'
if ($name -cnotmatch '^offline-[A-Za-z0-9]{6}$' -or $name -in 'offline-uuUsTE','offline-ZvReDs') { throw 'Wrong package' }
$pkg = Join-Path $root ".wrangler/$name"
$api = Join-Path $pkg 'worker'
$site = Join-Path $pkg 'pages'
$full = Join-Path $api 'wrangler.json'
$s7 = Join-Path $root '.wrangler/offline-ZvReDs/worker/wrangler.json'
$db = 'evo_club_staging'
$cfg = Get-Content -Raw -LiteralPath $s7 -Encoding UTF8 | ConvertFrom-Json
$varNames = @($cfg.vars.PSObject.Properties.Name)
if ($cfg.name -ne 'evo-club-api-staging' -or $cfg.vars.APP_ENV -ne 'staging' -or
    $cfg.vars.INVOICE_CHECK_MODE -ne 'shadow' -or $cfg.vars.TG_API_MODE -ne 'real' -or
    $cfg.workers_dev -ne $false -or $cfg.preview_urls -ne $false -or $cfg.routes -or $cfg.route -or
    ($cfg.triggers.crons -join ',') -ne '*/5 * * * *' -or
    $cfg.d1_databases.Count -ne 1 -or $cfg.d1_databases[0].binding -ne 'DB' -or
    $cfg.d1_databases[0].database_name -ne $db -or $cfg.d1_databases[0].migrations_dir -ne 'migrations' -or
    $cfg.d1_databases[0].database_id -notmatch '^[0-9a-f-]{36}$' -or
    ($varNames -match 'SECRET|TOKEN|ADMIN_API_KEY|STAGING_OTP|MOCK_OTP_CODE|TG_OWNER_IDS|TG_WEEKLY_OWNER_IDS|INVOICE_CHECKER_KEY')) { throw 'Invalid S7 configuration' }
$manifest = @(git ls-tree -r --name-only $release -- apps/worker/migrations | ForEach-Object { Split-Path $_ -Leaf } | Sort-Object)
if (($manifest -join ',') -cne ((Get-ChildItem -LiteralPath "$api/migrations" -File | Sort-Object Name).Name -join ',') -or $manifest.Count -ne 18) { throw 'Invalid migration set' }
for ($i=0; $i -lt 18; $i++) {
  $file = $manifest[$i]
  if (!$file.StartsWith(('{0:D4}_' -f ($i+1))) -or
      (Get-FileHash -LiteralPath "$api/migrations/$file").Hash -ne (Get-FileHash -LiteralPath "$root/apps/worker/migrations/$file").Hash) { throw 'Migration mismatch' }
}
if ($manifest[13] -cne '0014_weekly_info.sql' -or $manifest[17] -cne '0018_redemption_invoice_key.sql') { throw 'Unexpected names' }
$first = Join-Path $pkg 'only-through-0017'
$to17 = Join-Path $first 'wrangler.json'
if (Test-Path -LiteralPath $first) { throw 'Use a new package' }
New-Item -ItemType Directory -Path "$first/migrations" | Out-Null
foreach ($file in $manifest[0..16]) {
  Copy-Item -LiteralPath "$api/migrations/$file" -Destination "$first/migrations"
}
Copy-Item -LiteralPath $s7 -Destination $full
$d1cfg = [ordered]@{ name=$cfg.name; compatibility_date=$cfg.compatibility_date; d1_databases=$cfg.d1_databases }
if ($cfg.account_id) { $d1cfg.account_id = $cfg.account_id }
[IO.File]::WriteAllText($to17, ($d1cfg | ConvertTo-Json -Depth 10), [Text.UTF8Encoding]::new($false))
if (((Get-ChildItem -LiteralPath "$first/migrations" -File | Sort-Object Name).Name -join ',') -cne ($manifest[0..16] -join ',')) { throw 'Wrong first directory' }
Set-Location -LiteralPath $api
```

完整配置 `$full` 指向自身目录下 18 个文件，`$to17` 只带同一数据库绑定及自身目录下的 17 个文件。两份配置的相对 `migrations_dir` 均为 `migrations`。若上一步验证失败，弃用本次副本，不改原包。不要加入 `--yes` 或以 CI 模式自动确认迁移。

## S0 · 只读核对

只在授权读取 Staging 元数据、迁移记录和恢复书签后执行。下列辅助函数仅在调用时运行。SQL 输出只核对迁移名、结构和数量。错误时停止，不拉取明细。后续所有 D1 步骤使用同一 `$db`，同一个 PowerShell 窗口。

```powershell
function Get-StageRows([string]$sql) {
  $raw = Invoke-StageWrangler d1 execute $db --config $full --remote --command $sql --json
  $res = @(($raw -join "`n") | ConvertFrom-Json)
  if ($res.Count -ne 1 -or $res[0].success -ne $true) { throw 'Unexpected D1 response' }
  $res[0].results
}
function Test-StageHistory([int]$count) {
  $rows = @(Get-StageRows 'SELECT name FROM d1_migrations ORDER BY name')
  $expected = switch ($count) {
    16 { $manifest[0..12] + $manifest[14..16] }
    17 { $manifest[0..16] }
    18 { $manifest }
    default { throw 'Unknown baseline' }
  }
  if ($rows.Count -ne $count -or ($rows.name -join ',') -cne ($expected -join ',')) { throw 'Wrong migration history' }
  $rows.name
}
function Test-OnlyPending([string]$configPath,[string]$fileName) {
  $output = Invoke-StageWrangler d1 migrations list $db --config $configPath --remote
  $output
  $listed = [regex]::Matches(($output -join "`n"),'(?i)[a-z0-9_.-]+\.sql')
  if ($listed.Count -ne 1 -or $listed[0].Value -cne $fileName) { throw 'Unexpected pending migrations' }
}
function Test-NoDuplicate {
  $q = 'SELECT COUNT(*) AS duplicate_groups FROM (SELECT 1 FROM club_redemption_invoices GROUP BY reference_key HAVING COUNT(*) > 1)'
  $rows = @(Get-StageRows $q)
  if ($rows.Count -ne 1 -or $null -eq $rows[0].duplicate_groups) { throw 'No count' }
  $rows[0].duplicate_groups
  if ([string]$rows[0].duplicate_groups -cne '0') { throw 'Stop before 0018' }
}
function Test-StageIndex {
  $ix = @(Get-StageRows "PRAGMA index_list('club_redemptions')")
  $hit = @($ix | Where-Object { $_.name -ceq 'club_redemptions_invoice_key_unique' -and $_.unique -eq 1 })
  if ($hit.Count -ne 1 -or $ix.name -contains 'club_redemptions_invoice_key') { throw 'Wrong invoice index' }
  Get-StageRows "SELECT sql FROM sqlite_master WHERE type='index' AND name='club_redemptions_invoice_key_unique'" | Select-Object -ExpandProperty sql
  if (@(Get-StageRows 'PRAGMA foreign_key_check').Count) { throw 'Foreign key errors' }
}
```

先在受控终端核对 OAuth 身份和账号，不保存个人信息。确认 D1 的实际名称、ID 同时匹配两份配置，只有一个 Staging DB 绑定。查看 Cloudflare 控制台相同账号下 Worker 的版本历史和触发器、Pages 的部署及服务绑定。不读取任何密钥值。

```powershell
Invoke-StageWrangler whoami
Invoke-StageWrangler d1 info $db --config $full
Invoke-StageWrangler deployments status --config $full
$workerBefore = Read-Host 'Verified active S7 Worker version UUID at 100 percent'
if ($workerBefore -notmatch '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$') { throw 'Need complete version UUID' }
Invoke-StageWrangler versions view $workerBefore --config $full
Invoke-StageWrangler secret list --config $full
Invoke-StageWrangler pages project list
Invoke-StageWrangler pages deployment list --project-name evo-club-staging
Test-StageHistory 16
Invoke-StageWrangler d1 time-travel info $db --config $full
```

**通过条件**

- 唯一目标为 Worker `evo-club-api-staging`、Pages `evo-club-staging`（默认分支 `staging`，服务绑定 `API` 指向该 Worker）和 D1 `evo_club_staging`。Pages 默认部署应是 `f87e72a9-d06d-4837-a824-daa8bdc77564`。Worker 为来自 `576955b` 的 S7 影子版本，100% 流量，保留 S7 的 10 个密钥名称及类型、普通变量、DB 和唯一的 `*/5 * * * *`。对照本机 `.wrangler/rollout-record.md`，**S7 条目没有完整 Worker UUID**。从实时版本历史核实并私下记录 `$workerBefore`、Pages 部署、配置、时间与书签。无法确认、发生漂移、存在其他流量或绑定不符就停。
- `APP_ENV=staging`、`INVOICE_CHECK_MODE=shadow`、`TG_API_MODE=real`，保留 HTTPS 地址、CORS、短信、Turnstile、Bot 及员工登录配置。核对 `TG_OWNER_IDS`、`TG_BOT_TOKEN`、`TG_WEBHOOK_SECRET`、`INVOICE_CHECKER_KEY` 等现有密钥名。`TG_WEEKLY_OWNER_IDS` 在普通变量和密钥中都必须不存在。`--keep-vars` 会保留既有变量，省略键不能关闭已配置的功能。发现已设置就停，不能在本次操作中删除。
- 迁移历史恰为 `0001–0013、0015–0017`，共 16 个完整文件名，每项一次。仅缺 `0014` 和 `0018`。先用查询核实历史，第一次不要对完整目录直接执行 apply。与预期不符或无恢复点就停。只读阶段无需回退。

## S1 · 只补 0014

单独批准 D1 写入后，确认 S0 仍成立，执行以下只读检查。Wrangler 会连续处理所有待应用项，不能指定只应用第一个，也不会在两项之间等待预检。

```powershell
Test-StageHistory 16
Test-OnlyPending $to17 '0014_weekly_info.sql'
```

列表必须恰好一行 `0014_weekly_info.sql`。核对配置路径和实际确认提示均为一项再确认。若出现 `0018` 或额外文件，取消。

```powershell
Invoke-StageWrangler d1 migrations apply $db --config $to17 --remote
Test-StageHistory 17
Get-StageRows "SELECT type, name FROM sqlite_master WHERE name GLOB 'weekly_*' ORDER BY type,name"
```

预期 `0014` 登记一次，4 表、1 视图、5 个触发器和 4 个具名索引。无自动订阅。失败或中断时先只读核实历史及结构，禁止自动重跑、删除表或手填迁移记录。若暂停发布，保留已成功的 0014，旧 Worker 可继续运行。

## S2 · 核销静默窗口和重复预检

单独批准短时暂停新核销、人工重试与外部写入。通知所有核销端停止确认，等待在途请求结束，与操作人确认没有其他写入者。只暂停核销，保持影子收单和比对。游客试玩开关不能阻止核销，不能把它当写锁。不能建立静默窗口就延期。取新书签，确认 17 项后运行只读预检。

```powershell
Invoke-StageWrangler d1 time-travel info $db --config $full
Test-StageHistory 17
Get-StageRows "SELECT sql FROM sqlite_master WHERE type='view' AND name='club_redemption_invoices'" | Select-Object -ExpandProperty sql
Test-NoDuplicate
```

对照 `0016_ticket_grant_integrity.sql` 的视图和 `0018_redemption_invoice_key.sql`。视图须对全量核销按以下表达式生成 `reference_key`，不按销售员、会员或日期分组。预检只返回重复键的组数，保留前导零。

```sql
replace(replace(replace(replace(replace(upper(trim(sale_reference)), '-', ''), '_', ''), '.', ''), '/', ''), ' ', '')
```

只接受一行 `duplicate_groups = 0`。非零、查询失败、视图不一致或发生新写入，立即停在 0018 前，保留记录，另行核对。不得自动删改数据。若取消窗口，先确认迁移和在途状态，再单独批准恢复核销。重新排期需重新预检。

## S3 · 只应用 0018

单独批准后维持静默，换回完整配置。先取得清单，必须仅有 `0018_redemption_invoice_key.sql`。确认不变后，在执行前再次核对重复数为零。

```powershell
Test-StageHistory 17
Test-OnlyPending $full '0018_redemption_invoice_key.sql'
Test-NoDuplicate
```

列表、重复数和提示都符合才执行。

```powershell
Invoke-StageWrangler d1 migrations apply $db --config $full --remote
Test-StageHistory 18
Test-StageIndex
Invoke-StageWrangler d1 migrations list $db --config $full --remote
```

预期 `0001–0018` 完整、无待应用项、外键检查为空，新索引 `club_redemptions_invoice_key_unique` 唯一且表达式与 S2 一致，原普通索引 `club_redemptions_invoice_key` 消失。清单与预检不能锁表，竞态仍可能存在。0018 先建唯一索引，再删旧索引。并发写入导致重复时建索引会失败。立即停止部署，核实迁移历史、原索引、新索引和重复组数，保留全部凭据与回执，不手工补删。任何结果不明时按失败处理。成功后即使代码回退也保留唯一约束。

## S4 · Worker

### 兼容性与上线顺序

先 0014，再预检，再 0018，确认数据库后发 Worker，Worker 验收通过才考虑 Pages。新旧版本比较依据为 `apps/worker/src/services/club-redemptions.ts` 的 `confirmVoucher`、`migrations/0014_weekly_info.sql`、`0016_ticket_grant_integrity.sql`、`0018_redemption_invoice_key.sql` 和下节所列 Telegram 路径。

| 组合 | 实际行为与限制 |
| --- | --- |
| 旧版 576955b + 0014 | 原查询和写入仍可运行。新表、视图不要求旧代码提供新字段。交易提醒被关闭或换绑时，数据库触发器会撤销相应资讯订阅及排队任务。 |
| 旧版 + 0018 | 旧版使用无冲突目标的 `ON CONFLICT DO NOTHING`，新索引拦住重复插入，不触发第二笔扣券。原写法重复可报 409，但仅分隔符不同且无其他冲突时，旧版按原单号查不到重复，可能回 400 `INVALID_REDEMPTION`。新版本会按归一化键报 409 `INVOICE_CONFLICT`。回退到旧版也会恢复较窄的临时单号拦截。 |
| 新版缺 0014 | 没有审核名单时，资讯路径提前返回，交易提醒可继续工作。启用后查询、入队和回调会因缺表或视图失败，`/stop` 在交易提醒写入后还可能因资讯写入失败而无法确认。不能以健康检查成功作为迁移证明。 |
| 新版缺 0018 | 若 0016 已在，应用通过同一 INSERT 内的 `NOT EXISTS` 和冲突复查保护正常核销。旧代码和其他写入者仍可绕过应用层检查，数据库没有归一化唯一约束。缺 0016 则依赖的视图也不存在。 |
| 页面 | `git diff --exit-code 576955b e89fcbe -- apps/web` 无差异。现有 Pages 可继续使用，先稳住 Worker 再决定是否更新静态站。 |

### 每周资讯实际关闭范围

`weekly-issue.ts` 的 `configured` 要求解析后的审核名单非空、Bot API 为 real 且有 Bot 与 Webhook 凭据。老板登录的 `TG_OWNER_IDS` 不能代替 `TG_WEEKLY_OWNER_IDS`。本次不设置后者。关闭范围是抓取、审批、订阅命令和投递，数据库触发器和定时入口仍存在。

| 入口 | 不配置审核名单时 |
| --- | --- |
| `src/index.ts`、`weekly-dispatch.ts`、`telegram-alerts.ts` | 五分钟和整点事件仍向 `waitUntil` 注册 `weeklyTick`，它立即返回，不抓取数据、不读写资讯队列、不发消息。五分钟任务仍清理超时交易提醒、过期限流和旧记录，按原配置每轮最多处理 8 条交易提醒，随后返回。 |
| `telegram-webhook.ts`、`telegram-menu.ts` | 通过 Webhook 鉴权及私聊校验后，`/weekly`、`/mingguan`、`/hentimingguan` 直接返回 200，无回复、无资讯偏好写入，菜单隐藏资讯提示。`/id`、员工私聊、PDF 和普通菜单保留。`/notify` 不会自动订阅资讯。`/stop` 仍关闭交易提醒，跳过显式 `weeklyPreference`，0014 的 `weekly_disable` 可同时撤销已有资讯及待发任务。 |
| `weekly-callback.ts` | 回调在密钥、更新编号校验后优先分流，配置检查直接返回，外层响应 200。不会执行审批、调用 `answerCallbackQuery` 或启动投递。历史按钮可能显示等待。 |
| 以后新增整点计划 | `0 * * * *` 在启用时处理队列，并于马来西亚时间星期四 09:00 至 12:00 前尝试每周一次准备草稿。Staging 在该分支之后返回，不回收游客预留、不结算佣金，也不运行五分钟交易提醒。若 `APP_ENV` 不是 staging，整点还会调用 `reclaimExpiredGuestHolds` 和 `settleMatureCommissions`，环境不符必须停。 |

以后启用是另一项发布。逐项批准并核对 Webhook 的 `allowed_updates` 含 `message`、`my_chat_member`、`callback_query`，保留五分钟并配置整点计划，确认独立审核名单已安全设置。现有 Staging 就绪检查只接受零计划或单一五分钟计划，双计划需要先单独评审验证方案。先用隔离 Bot 和少量虚构成员核对自愿订阅、草稿、复核、二次确认、取消和退订。审核名单不限制顾客范围，确认时会冻结全部符合条件的订阅者。若不能证明受众仅含获准的小范围测试者，不点发送。检查遗留队列后再考虑放量。

### 影子试跑与发布

| 选项 | 影响 |
| --- | --- |
| 现在上 | 提早建立核销唯一保护。中途切换可能造成短时请求重试、跨版本回执与积压，核销失败分类也会改变。在受控记录中标注切换时间、Worker 版本、队列积压和错误计数，按收件与完成时间分段，重复投递不当成新样本，不能把未完成任务归为失败。 |
| 试跑总结后上（推荐） | 保持当前收单、比对和提醒配置直到预计 2027-01-07 总结，降低跨版本解释成本。等待期仍有旧版单号不同写法的重复风险。若必须提前消除风险，先批准静默窗口和分段统计。 |

必须保持 `INVOICE_CHECK_MODE=shadow`、检查接口密钥、原有销售员绑定、Bot 和 Webhook 配置、同一 D1、`*/5 * * * *` 和试跑端处理流程。不得重置队列或导入样例库。核对试跑前后时只看另获授权的汇总，不读取明细。下列汇总可在切换前后各运行一次，禁止保存真实数据到仓库。

```powershell
Get-StageRows 'SELECT COUNT(*) AS total, COUNT(*) - COUNT(checked_at) AS pending, COUNT(checked_at) AS finished FROM invoice_checks'
```

前提是 S3 通过、当前版本仍等于 S0、已获 Worker 授权。先核对新包配置和预演结果，特别是 `shadow`、原有密钥名、DB、五分钟计划和无每周名单。模板本身不包含完整的线上变量。`--keep-vars` 不保证触发器、绑定及配置文件中显式声明的值保持不变。任何漂移或预演警告先停。

```powershell
Set-Location -LiteralPath $api
Test-StageHistory 18
Test-StageIndex
Invoke-StageWrangler deployments status --config $full
Invoke-StageWrangler secret list --config $full
Invoke-StageWrangler deploy --dry-run --keep-vars --config $full
```

确认预演与当前配置相符，才在同一包上执行一次。

```powershell
Invoke-StageWrangler deploy --config $full --keep-vars --message "staging integration $release"
Invoke-StageWrangler deployments status --config $full
Invoke-StageWrangler secret list --config $full
```

记录新版本和切换时间。核实 100% 流量、S0 配置和密钥名不变，先单独批准并按 S6 核对接口，再考虑 S5。失败就暂停 Pages，按 R 申请回退，不重复发布。

## S5 · Pages（建议跳过）

仅在 Worker 核验通过且用户另外要求重发时执行。核对 `pages/wrangler.json` 的项目、服务绑定和 `APP_ENV`，当前默认部署须仍与 S0 一致。`scripts/staging-assets.mjs` 只打包 `/`、`/salesman`、`/admin` 及对应资源，**不包含本机的 `/daily-wheel`**。若目标包含每日转盘，停下另审打包范围。不要上传原始开发站。

```powershell
Set-Location -LiteralPath $site
Invoke-StageWrangler pages project list
Invoke-StageWrangler pages deployment list --project-name evo-club-staging
Get-ChildItem -LiteralPath ./public -File -Recurse | Measure-Object
```

确认三份 HTML、版本资源和兼容资源共 43 项，默认分支为 staging，才执行下列发布。预期新部署成功且是该项目默认部署，记录 ID 和资源版本。失败不回退 D1，单独申请 Pages 回退。

```powershell
Invoke-StageWrangler pages deploy public --project-name evo-club-staging --branch staging --commit-hash $release
Invoke-StageWrangler pages deployment list --project-name evo-club-staging
```

## S6 · 上线后核对

只有核对授权后才请求测试站。S4 后先核实 API，S5 后或确认跳过时复核三页。以下函数不带任何凭证，使用 Node 24 检查状态、响应内容、三份 HTML 和 20 个版本化文件，禁止跟随跳转。当前站与本次包应具有相同的静态版本。若不符就停，不允许以 200 代替内容核对。

```powershell
function Test-StageSite {
  Push-Location -LiteralPath $site
  try {
    @'
const fs = require('node:fs');
const assert = require('node:assert/strict');
const origin = 'https://evo-club-staging.pages.dev';
async function request(path, status) {
  const r = await fetch(origin + path, {redirect:'error', signal:AbortSignal.timeout(12000)});
  assert.equal(r.status, status, path);
  return r;
}
(async () => {
  const h = await (await request('/api/health',200)).json();
  assert.ok(h.ok === true && h.env === 'staging');
  for (const [path,code] of [['/api/invoice-checker/jobs','CHECKER_FORBIDDEN'],['/api/admin/salesmen','ADMIN_FORBIDDEN']]) {
    assert.equal((await (await request(path,403)).json()).error.code,code);
  }
  const versions = fs.readdirSync('public/assets');
  assert.equal(versions.length,1);
  const prefix = 'assets/' + versions[0] + '/';
  const files = fs.readdirSync('public/' + prefix,{recursive:true,withFileTypes:true}).filter(f=>f.isFile());
  assert.equal(files.length,20);
  const pairs = [['/','index.html'],['/admin','admin.html'],['/salesman','salesman.html']];
  for (const f of files) {
    const name = require('node:path').relative('public',require('node:path').join(f.parentPath,f.name)).split(require('node:path').sep).join('/');
    pairs.push(['/' + name,name]);
  }
  for (const [url,name] of pairs) {
    const data = Buffer.from(await (await request(url,200)).arrayBuffer());
    assert.ok(data.equals(fs.readFileSync('public/' + name)),url);
  }
  console.log('Staging API, three entries and 20 resources verified');
})().catch(e=>{ console.error(e.message); process.exitCode=1; });
'@ | node -
    if ($LASTEXITCODE) { throw 'Site check failed' }
  } finally { Pop-Location }
}
Test-StageHistory 18
Test-StageIndex
Test-StageSite
Invoke-StageWrangler deployments status --config $full
Invoke-StageWrangler secret list --config $full
Invoke-StageWrangler pages deployment list --project-name evo-club-staging
```

确认与 S0 相同的配置、`shadow` 和五分钟计划。浏览器无会话检查两个后台仅显示登录，检查资源无 404 和控制台异常。核对试跑汇总连续、无异常积压。额外获准写限流计数后，才可各发一次空登录，预期 401 `UNAVAILABLE`。未授权则不执行并注明覆盖缺口。

```powershell
foreach ($role in 'admin','salesman') {
  $url = "https://evo-club-staging.pages.dev/api/$role/telegram-login"
  $answer = curl.exe -sS -X POST -H 'Content-Type: application/json' --data '{}' -w '\n%{http_code}' $url
  if ($LASTEXITCODE -or $answer[-1] -ne '401' -or (($answer[0] | ConvertFrom-Json).error.code -ne 'UNAVAILABLE')) { throw 'Unexpected login result' }
}
```

全部获批检查通过才协调恢复核销。任何异常先停，核实版本、流量和写入状态，另批回退。不要通过重发交易来验证。

## R · 回退与停止

- S0、S2 的检查无需数据回退。S1、S3 的迁移不会随代码回滚。先核实实际历史与索引，不删迁移行、不删回执、不降级表结构。D1 书签只供另行审批的灾难恢复评估，整库恢复会丢失书签后的收单及其他写入。
- Worker 只选 S0 记录、验证含完整密钥且 `shadow` 已开启的 S7 版本。若期间变更过密钥、缺版本号或绑定不再兼容，停止回退。单独批准后在 `$api` 执行下列命令。回退后重新核对实际触发器、变量、服务绑定、密钥名和流量，重复 S6。旧版对新索引的错误码差异见 S4。
- 发布记录的 `0fe76323-afc5-4ce8-ae21-a393a6ce6adc` 是 **S7 之前** 含老板登录的关闭收单版本，只在另批停收时考虑。`8d3aa406-bc06-40cc-bb2e-39387a67088b` 还缺老板登记，不能替代 S7。均不可当作继续试跑的默认目标。
- Pages 若已更新，另批后在 Cloudflare 控制台 → Workers & Pages → evo-club-staging → Deployments → 默认环境，选回 `f87e72a9-d06d-4837-a824-daa8bdc77564` 并确认回滚。先核实它与 S0 一致，若不同就停。不要用 `rollback-public` 代替历史部署。复验三个页面和资源，提示用户重开旧标签。若跳过 Pages，无需回退它。

```powershell
Set-Location -LiteralPath $api
Invoke-StageWrangler versions view $workerBefore --config $full
Invoke-StageWrangler rollback $workerBefore --config $full
Invoke-StageWrangler deployments status --config $full
Invoke-StageWrangler secret list --config $full
Test-StageSite
```

## M · main 单独评审

本手册只发布到 Staging。仅在用户另批合并、保护规则允许、整份 PR 相对 main 的差异及 CI 均通过且头提交仍为 `$release` 时使用审批表 M 的命令。若 main 已移动，先重新评审。合并后用 `gh pr view 1 --repo $repo --json state,mergeCommit` 核对。需要撤销时走另一份审定的反向 PR，不回写分支历史。

## 本地演练证据 · 2026-12-31

- 实测只使用隔离库、虚构数据和 `--local --persist-to`。Wrangler 4.171.0 在两个新目录各先应用 `0001–0013、0015–0017`。第一轮独立配置均只列出 `0014_weekly_info.sql`，应用后历史均为 17 项。通过组预检 0，完整目录只列出 `0018_redemption_invoice_key.sql`，再次预检 0 后应用，18 项齐全，唯一索引成立，复查无待办。重复组第一次只读调用报 `fetch failed`，重新核对历史再查得到 1 组重复，未应用 0018，旧索引保留。两个库外键检查为空，5 个资讯触发器齐全。
- 本地快照 96 个运行文件与代码基线逐字节相符。两处健康检查和四页请求均 200。Chrome 在 1440×900 和 390×844 实际渲染每日转盘、老板和销售员页，56 个请求均 200，未出现 401、503、404、控制台异常或横向溢出。两个后台只显示登录区，未发业务请求。未在真实 Telegram 内登录、抽奖或核销。未查询 Staging 或验证在线版本、密钥值、实际重复组数、迁移或部署结果。
