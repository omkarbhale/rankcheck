# Checks a built zip on Windows as the friend would use it: extracted to a path with spaces, run with the bundled
# node.exe only, started through "Start rankcheck.cmd". Used by CI; it leaves its extracted copy in the temp folder.
#
#   pwsh packaging/smoke.ps1 dist/rankcheck-<version>-win-x64.zip
#
# It expects the stub src/main.ts, which prints the version and exits. When WP11 replaces it, the "bundled app runs"
# step becomes: start the app, wait for the server to answer, and run the preflight check.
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

$output = & $node $app
Assert ($LASTEXITCODE -eq 0 -and $output -eq "rankcheck $version") "the bundled app runs and prints: $output"

# The launcher, with the app swapped for a probe that stays alive, to see what the launcher starts and that it does
# not wait for it.
@'
import { renameSync, writeFileSync } from 'node:fs';
const partial = new URL('./started.tmp', import.meta.url);
writeFileSync(partial, JSON.stringify({ pid: process.pid, exe: process.execPath, script: process.argv[1] }));
renameSync(partial, new URL('./started.json', import.meta.url));
setTimeout(() => {}, 60000);
'@ | Set-Content -LiteralPath $app -Encoding utf8

$launcher = Start-Process -FilePath (Join-Path $root 'Start rankcheck.cmd') -WorkingDirectory $env:SystemRoot -PassThru
Assert ($launcher.WaitForExit(15000)) 'Start rankcheck.cmd exits at once'

$marker = Join-Path $root 'app\started.json'
for ($i = 0; $i -lt 100 -and -not (Test-Path -LiteralPath $marker); $i++) { Start-Sleep -Milliseconds 200 }
Assert (Test-Path -LiteralPath $marker) 'Start rankcheck.cmd started the app'
$started = Get-Content -LiteralPath $marker -Raw | ConvertFrom-Json
try {
  Assert ($null -ne (Get-Process -Id $started.pid -ErrorAction SilentlyContinue)) 'the app outlives the launcher'
  # Compared by the unique folder name: the temp folder can be spelled in 8.3 form on one side.
  $unique = Split-Path $base -Leaf
  Assert ($started.exe.EndsWith("$unique\rankcheck\runtime\node.exe")) "it runs the bundled node: $($started.exe)"
  Assert ($started.script.EndsWith("$unique\rankcheck\app\rankcheck.mjs")) "it runs the bundled app: $($started.script)"
} finally {
  Stop-Process -Id $started.pid -ErrorAction SilentlyContinue
}
