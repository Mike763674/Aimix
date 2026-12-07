#requires -Version 7.4
param([ValidateSet('Inspect', 'Apply', 'Rollback')][string]$Action = 'Inspect')
$ErrorActionPreference = 'Stop'

function Get-XXLaunchDigest([byte[]]$Bytes) {
    [Convert]::ToHexString([Security.Cryptography.SHA256]::HashData($Bytes)).ToLowerInvariant()
}

function New-XXProjectLauncherBytes([byte[]]$SourceBytes) {
    $encoding = [Text.UTF8Encoding]::new($false, $true)
    $source = $encoding.GetString($SourceBytes)
    $consumeProjectFlag = @'
$aimixProjectPath = $null
if ($cliArguments.Count -gt 0 -and $cliArguments[0] -ieq '-ProjectPath') {
    if ($cliArguments.Count -lt 2 -or [string]::IsNullOrWhiteSpace($cliArguments[1])) {
        [Console]::Error.WriteLine('请指定完整的项目目录。')
        exit 1
    }
    $aimixProjectPath = $cliArguments[1]
    $cliArguments = @($cliArguments | Select-Object -Skip 2)
}
'@
    $chooseWorkingDirectory = @'
    if ($null -ne $aimixProjectPath -and $aimixProjectPath -ine $projectDir) {
        $desktop = [Environment]::GetFolderPath('DesktopDirectory')
        if ($aimixProjectPath -notmatch '^[A-Za-z]:\\' -or
            [IO.Path]::GetFullPath($aimixProjectPath) -ine $aimixProjectPath -or
            [IO.Path]::GetDirectoryName($aimixProjectPath) -ine $desktop) {
            throw 'XX 专线只支持账号默认项目或桌面第一层已有文件夹。'
        }
        # AImix lists existing directories after comparing their Claude settings,
        # hooks, plugins and MCP sources with this account's default project.
        $options = Invoke-RestMethod -Uri 'http://127.0.0.1:43180/api/apps/claude-xx/start-options' -NoProxy -MaximumRedirection 0 -MaximumRetryCount 0 -TimeoutSec 30 -ErrorAction Stop
        if ($options.id -cne 'claude-xx' -or $options.projectSelection -cne 'existing-desktop' -or
            $options.defaultProjectPath -ine $projectDir -or ([string]$options.desktopPath).TrimEnd('\') -ine $desktop -or
            $options.desktopFolders -isnot [array] -or $options.desktopFolders -notcontains [IO.Path]::GetFileName($aimixProjectPath)) {
            throw '项目未通过本机 AImix 的 XX 专线预检。'
        }
        foreach ($directory in $desktop, $aimixProjectPath) {
            $item = Get-Item -LiteralPath $directory -Force -ErrorAction Stop
            if (!$item.PSIsContainer -or ($item.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
                throw '所选项目必须为桌面上的普通文件夹。'
            }
        }
        $projectDir = $aimixProjectPath
    }
'@
    foreach ($insertion in @(
        @{ Anchor = '[string[]]$cliArguments = $args'; Code = $consumeProjectFlag },
        @{ Anchor = '    $null = [IO.Directory]::CreateDirectory($projectDir)'; Code = $chooseWorkingDirectory }
    )) {
        $anchor = $insertion.Anchor + "`n"
        $index = $source.IndexOf($anchor, [StringComparison]::Ordinal)
        if ($index -lt 0 -or $source.LastIndexOf($anchor, [StringComparison]::Ordinal) -ne $index) {
            throw 'XX 启动器的原始结构不符合升级要求。'
        }
        $code = $insertion.Code.Replace("`r`n", "`n") + "`n"
        $source = $source.Insert($index + $anchor.Length, $code)
    }
    $syntaxErrors = $null
    $null = [Management.Automation.Language.Parser]::ParseInput($source, [ref]$null, [ref]$syntaxErrors)
    if ($syntaxErrors.Count) { throw '升级后的启动器语法无效。' }
    return ,$encoding.GetBytes($source)
}

function Read-XXLaunchBytes([string]$File) {
    $item = Get-Item -LiteralPath $File -Force
    if ($item.PSIsContainer -or $item.LinkType -or ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) -or $item.Length -gt 65536) {
        throw 'XX 启动器或备份不是预期的普通文件。'
    }
    return ,([IO.File]::ReadAllBytes($item.FullName))
}

function Invoke-XXProjectUpgrade([ValidateSet('Inspect', 'Apply', 'Rollback')][string]$Mode, [string]$TargetPath, [string]$BackupPath, $Hashes) {
    $bytes = Read-XXLaunchBytes $TargetPath
    $current = Get-XXLaunchDigest $bytes
    if ($current -cnotin @($Hashes.original, $Hashes.upgraded)) { throw 'XX 启动器已变化，无法应用此版本的升级或回滚。' }
    if ($current -ceq $Hashes.original) {
        $candidate = New-XXProjectLauncherBytes $bytes
        if ((Get-XXLaunchDigest $candidate) -cne $Hashes.upgraded) { throw '候选启动器摘要不匹配。' }
    }
    if ($Mode -eq 'Inspect') { return [pscustomobject]@{ current = $current; original = $Hashes.original; upgraded = $Hashes.upgraded } }
    if ($Mode -eq 'Rollback' -and $current -ceq $Hashes.original) { return [pscustomobject]@{ status = 'AlreadyOriginal'; sha256 = $current } }
    $targetDirectory = Get-Item -LiteralPath ([IO.Path]::GetDirectoryName($TargetPath)) -Force
    if (!$targetDirectory.PSIsContainer -or $targetDirectory.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw '启动器目录不符合要求。' }
    $backupDirectory = Get-Item -LiteralPath ([IO.Path]::GetDirectoryName($BackupPath)) -Force
    if (!$backupDirectory.PSIsContainer -or $backupDirectory.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw '备份目录不符合要求。' }
    $lockPath = $BackupPath + '.lock'
    $lock = [IO.FileStream]::new($lockPath, [IO.FileMode]::CreateNew, [IO.FileAccess]::Write,
        [IO.FileShare]::None, 4096, [IO.FileOptions]::DeleteOnClose)
    $unique = [guid]::NewGuid().ToString('N')
    $stage = $TargetPath + '.' + $unique + '.tmp'
    $oldFile = $TargetPath + '.' + $unique + '.old'
    $backupStage = $BackupPath + '.' + $unique + '.tmp'
    try {
        if ((Get-XXLaunchDigest (Read-XXLaunchBytes $TargetPath)) -cne $current) { throw '核对期间启动器变化，请重新检查。' }
        if (![IO.File]::Exists($BackupPath)) {
            if ($Mode -ne 'Apply' -or $current -cne $Hashes.original) { throw '缺少该版本的原始备份。' }
            [IO.File]::WriteAllBytes($backupStage, $bytes)
            [IO.File]::Move($backupStage, $BackupPath)
        }
        $original = Read-XXLaunchBytes $BackupPath
        if ((Get-XXLaunchDigest $original) -cne $Hashes.original) { throw '原始备份摘要不匹配。' }
        if ($Mode -eq 'Apply' -and $current -ceq $Hashes.upgraded) { return [pscustomobject]@{ status = 'AlreadyApplied'; sha256 = $current } }
        $wanted = $Hashes.upgraded
        if ($Mode -eq 'Rollback') { $wanted = $Hashes.original; $candidate = $original }
        [IO.File]::WriteAllBytes($stage, $candidate)
        [IO.File]::Replace($stage, $TargetPath, $oldFile, $false)
        if ((Get-XXLaunchDigest (Read-XXLaunchBytes $oldFile)) -cne $current -or
            (Get-XXLaunchDigest (Read-XXLaunchBytes $TargetPath)) -cne $wanted) {
            if ((Get-XXLaunchDigest (Read-XXLaunchBytes $TargetPath)) -ceq $wanted) {
                [IO.File]::Replace($oldFile, $TargetPath, [NullString]::Value, $false)
            }
            throw '原子替换期间启动器发生变化，请核对文件。'
        }
        [IO.File]::Delete($oldFile)
        return [pscustomobject]@{ status = $Mode; sha256 = $wanted; backup = $BackupPath }
    } finally {
        foreach ($temporary in $stage, $backupStage) { if ([IO.File]::Exists($temporary)) { [IO.File]::Delete($temporary) } }
        $lock.Dispose()
    }
}

if ($MyInvocation.InvocationName -ne '.') {
    $target = Join-Path $env:LOCALAPPDATA 'ClaudeCode-XX-Independent\Start-ClaudeCode.ps1'
    $backup = Join-Path (Split-Path -Parent $PSScriptRoot) '.aimix-local\xx-project-launcher-original.ps1'
    $hashes = Get-Content -LiteralPath (Join-Path $PSScriptRoot 'xx-project-launcher-hashes.json') -Raw | ConvertFrom-Json
    Invoke-XXProjectUpgrade $Action $target $backup $hashes
}
