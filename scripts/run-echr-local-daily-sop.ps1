[CmdletBinding()]
param([switch]$Preflight, [switch]$RecoverToday, [ValidateRange(15,240)][int]$RecoveryMinutes = 120,
    [string]$PanelUrl, [switch]$WaitForWriter, [guid]$ExistingRunId = [guid]::Empty)

$ErrorActionPreference = 'Stop'
$repoRoot = Split-Path -Parent $PSScriptRoot
$panelRoot = Join-Path (Split-Path -Parent $repoRoot) 'hukuki-is-dosya-yonetim-paneli'
$panelEnv = Join-Path $panelRoot '.env.local'
$runtimeDir = Join-Path $repoRoot 'local-data'
$logDir = Join-Path $runtimeDir 'logs'
New-Item -ItemType Directory -Force -Path $logDir | Out-Null
$runnerLog = Join-Path $logDir ("echr-daily-launcher-{0}.log" -f (Get-Date -Format 'yyyy-MM-dd'))
trap {
    ($_ | Format-List * -Force | Out-String) | Add-Content -LiteralPath $runnerLog -Encoding UTF8
    exit 1
}

$allowedNames = @('CLOUDFLARE_API_TOKEN','CLOUDFLARE_ACCOUNT_ID','CLOUDFLARE_D1_DATABASE_ID',
    'ECHR_STAGE_NOTIFICATION_URL','ECHR_STAGE_NOTIFICATION_CRON_SECRET',
    'HUMAN_RIGHTS_DAILY_UPDATE_URL','HUMAN_RIGHTS_DAILY_UPDATE_CRON_SECRET')
foreach ($line in [System.IO.File]::ReadAllLines($panelEnv, [System.Text.Encoding]::UTF8)) {
    $separator = $line.IndexOf('=')
    if ($separator -lt 1) { continue }
    $settingName = $line.Substring(0, $separator).Trim()
    if ($allowedNames -contains $settingName) {
        $settingValue = $line.Substring($separator + 1).Trim().Trim('"').Trim("'")
        [Environment]::SetEnvironmentVariable($settingName, $settingValue, 'Process')
    }
}
if ($PanelUrl) {
    $panelUri = [uri]$PanelUrl
    if ($panelUri.Scheme -ne 'http' -or $panelUri.Host -notin @('localhost','127.0.0.1') -or $panelUri.Port -ne 3000) {
        throw 'Yerel bildirim devami yalniz dogrulanmis 3000 numarali paneli kullanabilir.'
    }
    $env:HUMAN_RIGHTS_DAILY_UPDATE_URL = $PanelUrl.TrimEnd('/')
}
$nodePath = if (Test-Path -LiteralPath 'C:\Program Files\nodejs\node.exe') { 'C:\Program Files\nodejs\node.exe' } else { (Get-Command node -ErrorAction Stop).Source }
# Use Playwright's version-matched headless browser, not auto-updating desktop Chrome.
$env:PLAYWRIGHT_BROWSERS_PATH = Join-Path $runtimeDir 'playwright-browsers'
$supervisor = Join-Path $PSScriptRoot 'echr-daily-supervisor.cjs'
if ($Preflight) { & $nodePath $supervisor --preflight; exit $LASTEXITCODE }
if ($WaitForWriter -and (-not $RecoverToday -or $ExistingRunId -eq [guid]::Empty)) {
    throw 'Beklemeli kurtarma bugune ve mevcut bildirim turunun kimligine bagli olmalidir.'
}
if ($ExistingRunId -ne [guid]::Empty) { $env:DAILY_SOP_EXISTING_PANEL_RUN_ID = $ExistingRunId.ToString() }
$istanbulNow = [TimeZoneInfo]::ConvertTimeBySystemTimeZoneId([DateTimeOffset]::UtcNow, 'Turkey Standard Time')
$nextMidnight = [DateTimeOffset]::new($istanbulNow.Date.AddDays(1), [TimeSpan]::FromHours(3))
$deadline = [DateTimeOffset]::new($istanbulNow.Date.AddHours(3).AddMinutes(57), [TimeSpan]::FromHours(3))
if (-not $RecoverToday -and $istanbulNow -ge $deadline) {
    throw 'Gece suresi doldu. Bugunun ayni kaydini surdurmek icin acikca -RecoverToday kullanin.'
}
$mutex = New-Object System.Threading.Mutex($false, 'Local\EchrMonthlyScraper')
$ownsMutex = $false
try {
    try { $ownsMutex = $mutex.WaitOne(0) }
    catch [System.Threading.AbandonedMutexException] { $ownsMutex = $true }
    if (-not $ownsMutex -and $WaitForWriter) {
        $remainingWait = $nextMidnight.AddMinutes(-12) - [DateTimeOffset]::UtcNow
        if ($remainingWait.TotalMilliseconds -gt 0) {
            "[$(Get-Date -Format o)] Waiting for the shared writer for the same-day daily recovery; no scanner or notification started." | Add-Content -LiteralPath $runnerLog -Encoding UTF8
            try { $ownsMutex = $mutex.WaitOne($remainingWait) }
            catch [System.Threading.AbandonedMutexException] { $ownsMutex = $true }
        }
    }
    if (-not $ownsMutex) {
        "[$(Get-Date -Format o)] Browser/D1 writer busy; task must retry, not report success." | Add-Content -LiteralPath $runnerLog -Encoding UTF8
        exit 75
    }
    if ($RecoverToday) {
        $recoveryNow = [TimeZoneInfo]::ConvertTimeBySystemTimeZoneId([DateTimeOffset]::UtcNow, 'Turkey Standard Time')
        if ($recoveryNow.Date -ne $istanbulNow.Date -or ($WaitForWriter -and $recoveryNow -ge $nextMidnight.AddMinutes(-12))) {
            throw 'Bugunku SOP kurtarmasi icin guvenli zaman kalmadi.'
        }
        $deadline = $recoveryNow.AddMinutes($RecoveryMinutes)
        if ($deadline -gt $nextMidnight) { $deadline = $nextMidnight }
        # Revalidate the live D1 quota only after taking the shared lock.
        & $nodePath (Join-Path $panelRoot 'scripts\echr-local-scan-guard.cjs') $repoRoot daily
        if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
    }
    $env:DAILY_SOP_DEADLINE = $deadline.ToString('o')
    $completed = $false
    $statePath = Join-Path $runtimeDir 'daily-sop-supervisor-state.json'
    if (Test-Path -LiteralPath $statePath) {
        $stateRaw = [System.IO.File]::ReadAllText($statePath)
        try {
            $state = $stateRaw | ConvertFrom-Json -ErrorAction Stop
            $completed = $ExistingRunId -eq [guid]::Empty -and $state.date -eq $istanbulNow.ToString('yyyy-MM-dd') -and $state.status -eq 'completed'
        } catch {
            "[$(Get-Date -Format o)] Invalid supervisor status; panel run will be verified." | Add-Content -LiteralPath $runnerLog -Encoding UTF8
        }
    }
    if (-not $completed) {
        & $nodePath (Join-Path $PSScriptRoot 'echr-browser-runtime.cjs')
        if ($LASTEXITCODE -ne 0) { throw 'Gunluk tarayici saglik kontrolu basarisiz. Tarama/e-posta baslatilmadi.' }
    }
    # The supervisor owns stdout/stderr files; no PowerShell native-output pipeline.
    & $nodePath $supervisor
    exit $LASTEXITCODE
}
finally {
    if ($ownsMutex) { $mutex.ReleaseMutex() | Out-Null }
    $mutex.Dispose()
}
