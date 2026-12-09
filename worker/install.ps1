# Content Studio worker installer for Windows (PowerShell).
#   Install / update:  irm https://raw.githubusercontent.com/sinreiko/reiko-content-studio/main/worker/install.ps1 | iex
#   Sign in again:     $env:RELOGIN=1; irm https://raw.githubusercontent.com/sinreiko/reiko-content-studio/main/worker/install.ps1 | iex
#   Remove:            $env:UNINSTALL=1; irm https://raw.githubusercontent.com/sinreiko/reiko-content-studio/main/worker/install.ps1 | iex
#
# Sets the worker up as a Scheduled Task for your Windows account: it starts when you sign in to
# Windows, runs hidden in the background, and is started again within 5 minutes if it stops.

& {
$ErrorActionPreference = "Stop"
$ProgressPreference = "SilentlyContinue"

$RepoRaw  = "https://raw.githubusercontent.com/sinreiko/reiko-content-studio/main/worker"
$Dir      = Join-Path $HOME "content-studio-worker"
$DataDir  = Join-Path $HOME ".content-studio"
$LogDir   = Join-Path $env:LOCALAPPDATA "ContentStudio"
$Log      = Join-Path $LogDir "worker.log"
$Launcher = Join-Path $Dir "run-hidden.vbs"
$Task     = "Content Studio worker"

function Say($m)  { Write-Host $m -ForegroundColor Cyan }
function Fail($m) { Write-Host $m -ForegroundColor Red; throw "Content Studio setup stopped." }

if ($env:UNINSTALL -eq "1") {
  Remove-Item Env:UNINSTALL -ErrorAction SilentlyContinue
  Stop-ScheduledTask -TaskName $Task -ErrorAction SilentlyContinue
  Unregister-ScheduledTask -TaskName $Task -Confirm:$false -ErrorAction SilentlyContinue
  Get-CimInstance Win32_Process -Filter "Name='node.exe'" -ErrorAction SilentlyContinue |
    Where-Object { $_.CommandLine -like "*content-studio-worker*studio-worker.mjs*" } |
    ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
  Remove-Item -Recurse -Force $Dir, $DataDir, $LogDir -ErrorAction SilentlyContinue  # includes saved Instagram/TikTok tokens
  Say "Removed the Content Studio worker."
  return
}

# --- what it needs ---------------------------------------------------------
$Node = (Get-Command node.exe -ErrorAction SilentlyContinue).Source
if (-not $Node) { Fail "Node.js isn't installed. Get the LTS version from https://nodejs.org, then open a new PowerShell window and run this again." }
& $Node -e 'const [a,b]=process.versions.node.split(".").map(Number);process.exit(a>18||(a===18&&b>=17)?0:1)'
if ($LASTEXITCODE -ne 0) { Fail "Node.js $(& $Node -v) is too old. Install the LTS version from https://nodejs.org." }
$Npm = Join-Path (Split-Path $Node) "npm.cmd"
if (-not (Test-Path $Npm)) { $Npm = (Get-Command npm.cmd -ErrorAction SilentlyContinue).Source }
if (-not $Npm) { Fail "npm wasn't found next to Node.js. Reinstall Node.js LTS from https://nodejs.org." }

$Claude = $null
foreach ($c in @((Join-Path $HOME ".local\bin\claude.exe"), (Get-Command claude.exe -ErrorAction SilentlyContinue).Source, (Get-Command claude.cmd -ErrorAction SilentlyContinue).Source, (Join-Path $env:APPDATA "npm\claude.cmd"))) {
  if ($c -and (Test-Path $c)) { $Claude = $c; break }
}
if (-not $Claude) { Fail "Claude Code isn't installed. In PowerShell run: irm https://claude.ai/install.ps1 | iex   Then run 'claude' once to log in with your Claude account, and run this again." }

# --- files -------------------------------------------------------------------
Say "Installing into $Dir"
New-Item -ItemType Directory -Force -Path $Dir, $LogDir | Out-Null
# Stop a running copy first, so the files can be replaced.
Stop-ScheduledTask -TaskName $Task -ErrorAction SilentlyContinue
Get-CimInstance Win32_Process -Filter "Name='node.exe'" -ErrorAction SilentlyContinue |
  Where-Object { $_.CommandLine -like "*content-studio-worker*studio-worker.mjs*run*" } |
  ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
foreach ($f in "studio-worker.mjs", "package.json", "post.mjs", "formats.mjs") {
  Invoke-WebRequest -UseBasicParsing -Uri "$RepoRaw/$f" -OutFile (Join-Path $Dir $f)
}
Push-Location $Dir
try {
  & $Npm install --omit=dev --no-audit --no-fund --loglevel=error
  if ($LASTEXITCODE -ne 0) { Fail "Installing the worker's packages failed (see above)." }
} finally { Pop-Location }

# --- sign in once (password is used once and not saved) ---------------------
$Session = Join-Path $DataDir "session.json"
if (-not (Test-Path $Session) -or (Get-Item $Session).Length -eq 0 -or $env:RELOGIN -eq "1") {
  Remove-Item Env:RELOGIN -ErrorAction SilentlyContinue
  Say "Sign in with your Content Studio email and password (the same as on the website)."
  $env:STUDIO_EMAIL = Read-Host "Email"
  $sec = Read-Host "Password (hidden)" -AsSecureString
  $bstr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($sec)
  try {
    $env:STUDIO_PASSWORD = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($bstr)
    & $Node (Join-Path $Dir "studio-worker.mjs") login
    $ok = $LASTEXITCODE -eq 0
  } finally {
    [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($bstr)
    Remove-Item Env:STUDIO_PASSWORD, Env:STUDIO_EMAIL -ErrorAction SilentlyContinue
  }
  if (-not $ok) { Fail "Sign-in didn't work. Run the installer again." }
}

# --- keep it running in the background ---------------------------------------
# A tiny launcher runs Node with no window and appends its output to the log
# (the log starts fresh once it passes 5 MB).
$q = '"'
$cmdLine = "cmd.exe /c " + $q + $q + $Node + $q + " " + $q + (Join-Path $Dir "studio-worker.mjs") + $q + " run >> " + $q + $Log + $q + " 2>&1" + $q
$vbs = @"
Set fso = CreateObject("Scripting.FileSystemObject")
logFile = "$Log"
If fso.FileExists(logFile) Then
  If fso.GetFile(logFile).Size > 5242880 Then fso.CopyFile logFile, logFile & ".old", True : fso.DeleteFile logFile
End If
Set sh = CreateObject("WScript.Shell")
sh.CurrentDirectory = "$Dir"
sh.Environment("Process")("CLAUDE_BIN") = "$Claude"
WScript.Quit sh.Run("$($cmdLine.Replace('"', '""'))", 0, True)
"@
Set-Content -Path $Launcher -Value $vbs -Encoding Unicode  # UTF-16, so wscript reads any user-folder name

$action   = New-ScheduledTaskAction -Execute "wscript.exe" -Argument ("//B //Nologo " + $q + $Launcher + $q) -WorkingDirectory $Dir
$atLogon  = New-ScheduledTaskTrigger -AtLogOn -User "$env:USERDOMAIN\$env:USERNAME"
$every5   = New-ScheduledTaskTrigger -Once -At (Get-Date).AddMinutes(1) -RepetitionInterval (New-TimeSpan -Minutes 5)
$settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable `
  -ExecutionTimeLimit ([TimeSpan]::Zero) -MultipleInstances IgnoreNew `
  -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1)
$principal = New-ScheduledTaskPrincipal -UserId "$env:USERDOMAIN\$env:USERNAME" -LogonType Interactive -RunLevel Limited
Register-ScheduledTask -TaskName $Task -Action $action -Trigger @($atLogon, $every5) -Settings $settings -Principal $principal `
  -Description "Drafts and posts Content Studio posts with Claude Code. Installed by worker/install.ps1." -Force | Out-Null
Start-ScheduledTask -TaskName $Task

Say "Done. This PC now drafts Content Studio posts with Claude Code."
Write-Host "  - The site shows 'Windows online' within a minute."
Write-Host "  - It runs whenever you're signed in to Windows and the PC is awake."
Write-Host "  - Log: $Log   (open it with: notepad `"$Log`")"
Write-Host "  - To post from this PC too, connect Instagram: cd ~\content-studio-worker; node studio-worker.mjs connect-instagram"
Write-Host "    (without that, this PC only drafts, and your Mac keeps posting)"
Write-Host "  - Remove: `$env:UNINSTALL=1; irm $RepoRaw/install.ps1 | iex"
}
