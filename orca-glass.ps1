$ErrorActionPreference = 'Stop'
$baseDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$nodeBin = $null

if ($env:ORCA_GLASS_NODE -and (Test-Path -LiteralPath $env:ORCA_GLASS_NODE)) {
  $nodeBin = $env:ORCA_GLASS_NODE
}

if (-not $nodeBin) {
  $nodeCmd = Get-Command node.exe -ErrorAction SilentlyContinue
  if ($nodeCmd) {
    $nodeBin = $nodeCmd.Source
  }
}

if (-not $nodeBin) {
  $candidates = @(
    $(if ($env:ProgramFiles) { Join-Path $env:ProgramFiles 'nodejs\node.exe' }),
    $(if ($env:LOCALAPPDATA) { Join-Path $env:LOCALAPPDATA 'Programs\nodejs\node.exe' }),
    $(if (${env:ProgramFiles(x86)}) { Join-Path ${env:ProgramFiles(x86)} 'nodejs\node.exe' })
  )
  foreach ($candidate in $candidates) {
    if ($candidate -and (Test-Path -LiteralPath $candidate)) {
      $nodeBin = $candidate
      break
    }
  }
}

if (-not $nodeBin) {
  Write-Error 'orca-glass: node.exe not found. Install Node.js, add it to PATH, or set ORCA_GLASS_NODE.'
  exit 1
}

& $nodeBin (Join-Path $baseDir 'launch.mjs') @args
exit $LASTEXITCODE
