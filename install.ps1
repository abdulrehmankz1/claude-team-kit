# Copies this kit into a project. Never overwrites existing files.
# Usage: powershell -ExecutionPolicy Bypass -File install.ps1 -Target C:\path\to\new-project [-Design yes|no] [-Office yes|no]
# -Design adds the optional 17-agent Figma design studio; -Office turns on the optional live office for you.
# Without them the installer asks. Re-run with -Design yes later to add the studio; existing files are kept.
param(
  [Parameter(Mandatory = $true)][string]$Target,
  [ValidateSet('ask', 'yes', 'no')][string]$Design = 'ask',
  [ValidateSet('ask', 'yes', 'no')][string]$Office = 'ask'
)

$kit = $PSScriptRoot
if (-not (Test-Path $Target)) { Write-Error "Target not found: $Target"; exit 1 }
$skip = @('install.ps1', 'README.md', 'CLAUDE.kit.md', 'docs/index.html', 'docs/office.html', 'docs/office-demo.gif')

# Optional design studio: 17 agents, their docs, the work-claims script and the Figma MCP server.
if ($Design -eq 'ask') { $Design = if ((Read-Host "Add the 17-agent Figma design studio? Only needed if you design in Figma. (y/N)") -match '^(y|yes)$') { 'yes' } else { 'no' } }
$designAgents = @('design-director', 'ux-researcher', 'information-architect', 'ux-writer', 'design-system-designer', 'mobile-designer',
  'localisation-designer', 'data-viz-designer', 'design-handoff-specialist', 'product-designer', 'ui-designer', 'motion-designer',
  'edge-case-specialist', 'qa-usability-lead', 'design-system-auditor', 'accessibility-localisation-auditor', 'product-logic-compliance-auditor')
$designFiles = @($designAgents | ForEach-Object { ".claude/agents/$_.md" }) + @(
  '.claude/team/DESIGN-PLAYBOOK.md', '.claude/team/DESIGN-STANDARDS.md', '.claude/team/DESIGN-STUDIO.md',
  '.claude/team/references/FIGMA-BUILD.md', 'scripts/claude-team/design-claims.mjs', 'scripts/claude-team/design-claims.test.mjs', '.mcp.json')
function Test-DesignFile([string]$rel) { ($designFiles -contains $rel) -or $rel -like 'docs/design/*' }

Get-ChildItem -Path $kit -Recurse -File -Force | ForEach-Object {
  # Compare with forward slashes so the lists above match on Windows too.
  $rel = $_.FullName.Substring($kit.Length + 1) -replace '\\', '/'
  # Never copy the kit's own repository (or local installs): the target would inherit its history and remote.
  if ($rel -eq '.git' -or $rel -like '.git/*' -or $rel -like 'node_modules/*') { return }
  if ($skip -contains $rel) { return }
  if ($Design -eq 'no' -and (Test-DesignFile $rel)) { return }
  $dest = Join-Path $Target $rel
  if (Test-Path $dest) { Write-Host "skip (exists) $rel"; return }
  New-Item -ItemType Directory -Force (Split-Path $dest) | Out-Null
  Copy-Item $_.FullName $dest
  Write-Host "added $rel"
}

# Point CLAUDE.md at the team docs. Design lines go in only with the studio.
$claude = Join-Path $Target 'CLAUDE.md'
$lines = Get-Content (Join-Path $kit 'CLAUDE.kit.md')
$designLines = @($lines | Where-Object { $_ -match 'DESIGN-PLAYBOOK|docs/design/' })
if ($Design -eq 'no') { $lines = @($lines | Where-Object { $_ -notmatch 'DESIGN-PLAYBOOK|docs/design/' }) }
$block = $lines -join "`n"
if (-not (Test-Path $claude)) { Set-Content $claude $block -NoNewline; Write-Host 'added CLAUDE.md' }
elseif (-not (Select-String -Path $claude -Pattern '## Claude team' -Quiet)) { Add-Content $claude "`n$block"; Write-Host 'appended team section to CLAUDE.md' }
elseif ($Design -eq 'yes' -and -not (Select-String -Path $claude -Pattern 'DESIGN-PLAYBOOK' -SimpleMatch -Quiet)) {
  Add-Content $claude ($designLines -join "`n"); Write-Host 'added design studio lines to CLAUDE.md'
}

# Keep secrets and Figma downloads out of git.
$gi = Join-Path $Target '.gitignore'
foreach ($line in '.env', '.figma/', '.claude/settings.local.json', '*.xlsx', '*.xls', 'private/', '.claude/agent-memory-local/', 'docs/design/_smoke/', '.playwright-mcp/', '.claude/agent-memory/', 'docs/design/claims.json', '.claude/office/') {
  if (-not ((Test-Path $gi) -and ((Get-Content $gi) -contains $line))) { Add-Content $gi $line }
}

# Optional live office: watch the agents work in a browser. Off unless chosen; only affects your settings.local.json.
if ($Office -eq 'ask') { $Office = if ((Read-Host "`nWatch your agents work in the live office? (y/N)") -match '^(y|yes)$') { 'yes' } else { 'no' } }
if ($Office -eq 'yes') { node (Join-Path $Target 'scripts\claude-team\office.mjs') enable --root $Target }
else { Write-Host 'Live office skipped. Turn it on any time with: node scripts/claude-team/office.mjs enable' }
if ($Design -eq 'no') { Write-Host 'Design studio skipped. Add it any time by running this installer again with -Design yes.' }
Write-Host "`nDone. Next: fill .claude/team/PROJECT-PROFILE.md, put FIGMA_TOKEN/FIGMA_FILE_KEY in .env if you use Figma, then brief Claude."
