param([switch]$StartNow)

$ErrorActionPreference = 'Stop'
$aimixProject = Split-Path -Parent (Split-Path -Parent $PSCommandPath)
$aimixNodeCommand = Get-Command node -CommandType Application -ErrorAction Stop | Select-Object -First 1
$aimixNode = [string]$aimixNodeCommand.Source
if ([string]::IsNullOrWhiteSpace($aimixNode) -or -not [IO.Path]::IsPathRooted($aimixNode) -or -not (Test-Path -LiteralPath $aimixNode -PathType Leaf)) {
    throw 'A single existing absolute Node executable is required.'
}
$aimixWScript = Join-Path $env:SystemRoot 'System32\wscript.exe'
$aimixLauncher = Join-Path $aimixProject 'tools\run-remote-hidden.vbs'
$aimixProcessInspector = Join-Path $env:ProgramFiles 'PowerShell\7\pwsh.exe'
if (-not (Test-Path -LiteralPath $aimixProcessInspector -PathType Leaf)) { throw 'The installed PowerShell 7 executable is required for local process identity checks.' }
$aimixUser = [System.Security.Principal.WindowsIdentity]::GetCurrent().Name
$aimixPrincipal = New-ScheduledTaskPrincipal -UserId $aimixUser -LogonType Interactive -RunLevel Highest
$aimixRuntime = Join-Path $aimixProject 'tools\remote-runtime.cjs'
$aimixRenewal = Join-Path $aimixProject 'tools\renew-ip-certificate.cjs'
foreach ($aimixFile in @($aimixRuntime, $aimixRenewal, $aimixLauncher, $aimixWScript, (Join-Path $aimixProject '.aimix-local\remote\bin\frpc.exe'), (Join-Path $aimixProject '.aimix-local\remote\bin\lego.exe'), (Join-Path $aimixProject '.aimix-local\remote\frpc.toml'), (Join-Path $aimixProject '.aimix-local\gateway\config.json'))) {
    if (-not (Test-Path -LiteralPath $aimixFile -PathType Leaf)) { throw "Required AImix deployment file is missing: $aimixFile" }
}

function Get-AImixHiddenArguments([ValidateSet('runtime','renew')][string]$aimixAction) {
    return '//B //NoLogo "' + $aimixLauncher + '" "' + $aimixNode + '" ' + $aimixAction
}
$aimixRuntimeArguments = Get-AImixHiddenArguments 'runtime'
$aimixRenewalArguments = Get-AImixHiddenArguments 'renew'
$aimixRuntimeAction = New-ScheduledTaskAction -Execute $aimixWScript -Argument $aimixRuntimeArguments -WorkingDirectory $aimixProject
$aimixRuntimeTrigger = New-ScheduledTaskTrigger -AtLogOn -User $aimixUser
$aimixRuntimeSettings = New-ScheduledTaskSettingsSet -MultipleInstances IgnoreNew -ExecutionTimeLimit ([TimeSpan]::Zero) -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1) -StartWhenAvailable -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries
$aimixRuntimeTask = New-ScheduledTask -Action $aimixRuntimeAction -Trigger $aimixRuntimeTrigger -Principal $aimixPrincipal -Settings $aimixRuntimeSettings -Description 'AImix remote access supervisor. Manages only the local bridge, gateway and dedicated frpc. Requires the original Windows user session.'

$aimixRenewalAction = New-ScheduledTaskAction -Execute $aimixWScript -Argument $aimixRenewalArguments -WorkingDirectory $aimixProject
$aimixRenewalTrigger = New-ScheduledTaskTrigger -Once -At ((Get-Date).AddMinutes(2)) -RepetitionInterval (New-TimeSpan -Hours 4)
$aimixRenewalTrigger.Repetition.StopAtDurationEnd = $false
$aimixRenewalLogon = New-ScheduledTaskTrigger -AtLogOn -User $aimixUser
$aimixRenewalLogon.Delay = 'PT2M'
$aimixRenewalSettings = New-ScheduledTaskSettingsSet -MultipleInstances IgnoreNew -ExecutionTimeLimit (New-TimeSpan -Minutes 15) -RestartCount 3 -RestartInterval (New-TimeSpan -Minutes 30) -StartWhenAvailable -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries
$aimixRenewalTask = New-ScheduledTask -Action $aimixRenewalAction -Trigger @($aimixRenewalTrigger, $aimixRenewalLogon) -Principal $aimixPrincipal -Settings $aimixRenewalSettings -Description 'AImix public IP certificate renewal check every four hours. Uses local private keys, ACME ARI and safe gateway certificate reload.'

foreach ($aimixEntry in @(@{Name='AImix-Remote-Runtime'; Task=$aimixRuntimeTask; Arguments=$aimixRuntimeArguments}, @{Name='AImix-IP-Certificate-Renewal'; Task=$aimixRenewalTask; Arguments=$aimixRenewalArguments})) {
    $aimixExisting = Get-ScheduledTask -TaskPath '\' -TaskName $aimixEntry.Name -ErrorAction SilentlyContinue
    if ($aimixExisting) {
        if ($aimixExisting.Actions.Count -ne 1 -or $aimixExisting.Actions[0].Execute -ine $aimixWScript -or $aimixExisting.Actions[0].Arguments -cne $aimixEntry.Arguments -or $aimixExisting.Actions[0].WorkingDirectory -ine $aimixProject) {
            throw ('An unrelated task already uses the reserved name: ' + $aimixEntry.Name)
        }
    }
    Register-ScheduledTask -TaskPath '\' -TaskName $aimixEntry.Name -InputObject $aimixEntry.Task -Force | Out-Null
}
if ($StartNow) { Start-ScheduledTask -TaskPath '\' -TaskName 'AImix-Remote-Runtime' }
Get-ScheduledTask -TaskPath '\' -TaskName 'AImix-Remote-Runtime','AImix-IP-Certificate-Renewal' | Select-Object TaskName,State
