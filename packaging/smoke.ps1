# Checks a built zip on Windows as the friend would use it: extracted to a path with spaces, run with the bundled
# node.exe only, started through "Start rankcheck.cmd". The app must serve its window, pass its preflight, stay
# single and quit cleanly. Used by CI; it leaves its extracted copy in the temp folder.
#
#   pwsh packaging/smoke.ps1 dist/rankcheck-<version>-win-x64.zip
#
# Needs the installed Chrome. Nothing leaves the machine: both Chromes get a resolver rule that answers no host
# name, and %LOCALAPPDATA% is a temporary folder with its own config.toml and a stand-in for the rank extension.
param([Parameter(Mandatory)][string]$Zip)
$ErrorActionPreference = 'Stop'

function Assert($condition, $message) {
  if (-not $condition) { throw $message }
  Write-Host "ok  $message"
}

$archive = Get-Item -LiteralPath $Zip
Assert ($archive.Length -lt 45000000) "the zip is under 45 MB ($($archive.Length) bytes)"
Assert ($archive.Name -match '^rankcheck-(.+)-win-x64\.zip$') "the zip is named $($archive.Name)"
$version = $Matches[1]

$base = Join-Path ([IO.Path]::GetTempPath()) "rankcheck smoke $([guid]::NewGuid())"
Expand-Archive -LiteralPath $archive.FullName -DestinationPath $base
$root = Join-Path $base 'rankcheck'
foreach ($file in 'Start rankcheck.cmd', 'README.txt', 'runtime\node.exe', 'app\rankcheck.mjs') {
  Assert (Test-Path -LiteralPath (Join-Path $root $file) -PathType Leaf) "extracted $file"
}

$node = Join-Path $root 'runtime\node.exe'
$app = Join-Path $root 'app\rankcheck.mjs'
$signature = Get-AuthenticodeSignature -LiteralPath $node
Assert ($signature.Status -eq 'Valid') "node.exe is signed by $($signature.SignerCertificate.Subject)"

# From here on, behave like a PC without Node.js installed.
$env:Path = "$env:SystemRoot\System32;$env:SystemRoot"
Assert (-not (Get-Command node -ErrorAction SilentlyContinue)) 'no node on PATH'

$output = & $node $app --version
Assert ($LASTEXITCODE -eq 0 -and $output -eq "rankcheck $version") "the bundled app runs and prints: $output"

# A user profile of its own. The extension is the stand-in of this checkout: the real one is not in the repository.
$unique = Split-Path $base -Leaf
$extension = Join-Path (Split-Path $PSScriptRoot) 'src\browser\testdata\test-extension'
$env:LOCALAPPDATA = Join-Path $base 'local app data'
$data = Join-Path $env:LOCALAPPDATA 'rankcheck'
New-Item -ItemType Directory -Path $data | Out-Null
@"
[output]
dir = '$(Join-Path $base 'runs')'

[extension]
path = '$extension'

[chrome]
extra_args = ["--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE localhost, EXCLUDE 127.0.0.1"]
"@ | Set-Content -LiteralPath (Join-Path $data 'config.toml') -Encoding utf8

function WaitFor($what, [scriptblock]$check, $seconds = 60) {
  $deadline = (Get-Date).AddSeconds($seconds)
  while (-not ($value = & $check)) {
    if ((Get-Date) -gt $deadline) { throw "timed out waiting for $what" }
    Start-Sleep -Milliseconds 200
  }
  $value
}

# The processes whose command line mentions this copy: by the folder's unique name, as the temp folder can be
# spelled in 8.3 form on one side.
function Ours($name) {
  @(Get-CimInstance Win32_Process -Filter "Name='$name'" | Where-Object { $_.CommandLine -like "*$unique*" })
}

function Launch {
  $launcher = Start-Process -FilePath (Join-Path $root 'Start rankcheck.cmd') -WorkingDirectory $env:SystemRoot -PassThru
  Assert ($launcher.WaitForExit(15000)) 'Start rankcheck.cmd exits at once'
}

$lockFile = Join-Path $data 'rankcheck.lock'
try {
  Launch
  $lock = WaitFor 'the app to listen' {
    if (Test-Path -LiteralPath $lockFile) {
      $content = Get-Content -LiteralPath $lockFile -Raw | ConvertFrom-Json
      if ($content.port -gt 0) { $content }
    }
  }
  Assert ($true) "the app outlives the launcher and listens on port $($lock.port)"
  $running = Get-Process -Id $lock.pid
  Assert ($running.Path -like "*$unique\rankcheck\runtime\node.exe") "it runs the bundled node: $($running.Path)"

  $url = "http://127.0.0.1:$($lock.port)"
  $headers = @{ 'x-rankcheck-token' = $lock.token }
  $page = Invoke-WebRequest -Uri "$url/" -UseBasicParsing -TimeoutSec 30
  Assert ($page.Content -like '*<title>rankcheck</title>*') 'the server serves the window'

  WaitFor 'the app window' { Ours 'chrome.exe' | Where-Object { $_.CommandLine -like "*--app=$url/*" } } | Out-Null
  Assert ($true) 'the app window opened in the installed Chrome'
  # The page holds a WebSocket open, so a connection from a Chrome means the window has loaded it. (A CI runner has no
  # desktop that would show window titles.)
  WaitFor 'the window to connect' {
    Get-NetTCPConnection -RemotePort $lock.port -State Established -ErrorAction SilentlyContinue |
      Where-Object { (Get-Process -Id $_.OwningProcess -ErrorAction SilentlyContinue).Name -eq 'chrome' }
  } | Out-Null
  Assert ($true) 'the window has loaded the page and is connected to the server'

  $checks = Invoke-RestMethod -Uri "$url/api/preflight" -Headers $headers -TimeoutSec 180
  foreach ($check in $checks) { Write-Host "      preflight $($check.id): $($check.ok) $($check.detail)" }
  Assert ($checks.Count -ge 7 -and -not ($checks | Where-Object { -not $_.ok })) 'every preflight check passes'

  Launch
  WaitFor 'the second start to end' { @(Ours 'node.exe').Count -eq 1 } | Out-Null
  Assert (@(Ours 'node.exe')[0].ProcessId -eq $lock.pid) 'a second start leaves the first one running'

  Invoke-RestMethod -Method Post -Uri "$url/api/quit" -Headers $headers -TimeoutSec 30 | Out-Null
  WaitFor 'the app to quit' { -not (Get-Process -Id $lock.pid -ErrorAction SilentlyContinue) } | Out-Null
  Assert (-not (Test-Path -LiteralPath $lockFile)) 'Quit ends the app and removes the lock'
  WaitFor 'the window to close' { @(Ours 'chrome.exe').Count -eq 0 } | Out-Null
  Assert ($true) 'no Chrome is left behind'
} catch {
  $log = Join-Path $data 'logs\rankcheck.log'
  if (Test-Path -LiteralPath $log) { Get-Content -LiteralPath $log | ForEach-Object { Write-Host "log   $_" } }
  throw
} finally {
  foreach ($process in @(Ours 'node.exe') + @(Ours 'chrome.exe')) {
    Stop-Process -Id $process.ProcessId -Force -ErrorAction SilentlyContinue
  }
}
