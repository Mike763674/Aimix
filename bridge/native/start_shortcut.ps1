$ErrorActionPreference = 'Stop'
[Console]::InputEncoding = [Text.UTF8Encoding]::new($false)
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
try {
    $stage = 'validate'
    $request = [Console]::In.ReadToEnd() | ConvertFrom-Json
    foreach ($pair in @(@($request.shortcut,$request.shortcutSha256),@($request.launchScript,$request.launchScriptSha256))) {
        $item = Get-Item -LiteralPath $pair[0]
        if ($item.PSIsContainer -or ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) -or $item.Length -gt 4194304) { throw 'LIFECYCLE_FILE_CHANGED' }
        $sha = [Security.Cryptography.SHA256]::Create()
        try { $digest = [BitConverter]::ToString($sha.ComputeHash([IO.File]::ReadAllBytes($pair[0]))).Replace('-','').ToLowerInvariant() }
        finally { $sha.Dispose() }
        if ($digest -ne $pair[1]) { throw 'LIFECYCLE_FILE_CHANGED' }
    }
    # Execute the existing shortcut itself with its original arguments and
    # environment setup. No AI executable or copied launch command is invoked.
    $stage = 'invoke'
    $windowStyle = if ($request.windowStyle -eq 'Hidden') { 'Hidden' } else { 'Normal' }
    if ($null -ne $request.projectArgument) {
        # The original launch script takes its project as -ProjectPath. Run the
        # shortcut's own target and arguments with only that parameter added.
        $stage = 'validate'
        $link = (New-Object -ComObject WScript.Shell).CreateShortcut($request.shortcut)
        $script = '"' + $request.launchScript + '"'
        $arguments = [string]$link.Arguments
        $project = [string]$request.projectPath
        if ($request.projectArgument -cne '-ProjectPath' -or
            -not [string]::Equals($link.TargetPath, $request.launcherExecutable, [StringComparison]::OrdinalIgnoreCase) -or
            -not $arguments.TrimEnd().EndsWith(' -File ' + $script, [StringComparison]::OrdinalIgnoreCase) -or
            $project -notmatch '^[A-Za-z]:\\[^"]*[^\\"]$' -or -not (Test-Path -LiteralPath $project -PathType Container)) { throw 'LIFECYCLE_FILE_CHANGED' }
        $directory = if ($link.WorkingDirectory) { $link.WorkingDirectory } else { Split-Path -LiteralPath $request.launchScript }
        $stage = 'invoke'
        $process = Start-Process -FilePath $link.TargetPath -ArgumentList ($arguments.TrimEnd() + ' -ProjectPath "' + $project + '"') -WorkingDirectory $directory -WindowStyle $windowStyle -PassThru
    } else {
        $process = Start-Process -FilePath $request.shortcut -WindowStyle $windowStyle -PassThru
    }
    if (-not $process) { throw 'LAUNCHER_IDENTITY_UNKNOWN' }
    $stage = 'identify'
    $launcher = $null
    $identityWait = [Diagnostics.Stopwatch]::StartNew()
    while ($true) {
        $process.Refresh()
        if ($process.HasExited) { break }
        $actual = $null
        # Invoke the getter explicitly: PowerShell property adaptation can turn
        # a getter exception into null, hiding access-denied as loader delay.
        try { $actual = $process.get_MainModule().FileName }
        catch {
            $failure = $_.Exception
            while ($failure.InnerException) { $failure = $failure.InnerException }
            # The original process may exist before its loader exposes modules.
            # Retry only this partial-read condition, never another process/start.
            if (-not ($failure -is [ComponentModel.Win32Exception]) -or $failure.NativeErrorCode -ne 299) { throw }
        }
        if ($actual) {
            if (-not [string]::Equals($actual,$request.launcherExecutable,[StringComparison]::OrdinalIgnoreCase)) { throw 'LAUNCHER_IDENTITY_UNKNOWN' }
            $launcher = @{pid=$process.Id;exe=$actual;createdAt=$process.StartTime.ToUniversalTime().ToFileTimeUtc().ToString()}
            break
        }
        if ($identityWait.ElapsedMilliseconds -ge 1500) { throw 'LAUNCHER_IDENTITY_UNKNOWN' }
        Start-Sleep -Milliseconds 25
    }
    @{ok=$true;code='SHORTCUT_STARTED';launcher=$launcher} | ConvertTo-Json -Compress -Depth 4
} catch {
    $known = $stage -eq 'validate'
    @{ok=$false;code=$(if($known){'LIFECYCLE_FILE_CHANGED'}else{'SHORTCUT_START_UNKNOWN'});uncertain=(-not $known);stage=$stage;errorType=$_.Exception.GetType().Name;nativeError=$_.Exception.NativeErrorCode} | ConvertTo-Json -Compress
    exit 2
}
