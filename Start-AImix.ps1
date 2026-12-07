$ErrorActionPreference = 'Stop'
$projectDirectory = Split-Path -Parent $PSCommandPath
$nodeExecutable = (Get-Command node -CommandType Application -ErrorAction Stop | Select-Object -First 1).Source
& $nodeExecutable (Join-Path $projectDirectory 'bridge\server.cjs')
exit $LASTEXITCODE
