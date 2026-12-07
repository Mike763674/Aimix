$ErrorActionPreference = 'Stop'
$aimixProjectDirectory = Split-Path -Parent $PSCommandPath
$aimixNodeExecutable = (Get-Command node -CommandType Application -ErrorAction Stop | Select-Object -First 1).Source
& $aimixNodeExecutable (Join-Path $aimixProjectDirectory 'gateway\start.cjs')
exit $LASTEXITCODE
