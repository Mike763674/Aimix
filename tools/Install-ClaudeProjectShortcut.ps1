#requires -Version 7.4
param([ValidateSet('claude-xx', 'claude-line02')][string]$Account = 'claude-xx')

$ErrorActionPreference = 'Stop'

function Install-AImixProjectShortcut([string]$DesktopDirectory, [ValidateSet('claude-xx', 'claude-line02')][string]$AccountId = 'claude-xx') {
    $label = @{ 'claude-xx' = 'XX 专线'; 'claude-line02' = '专线 02' }[$AccountId]
    $pwshPath = Join-Path $env:ProgramFiles 'PowerShell\7\pwsh.exe'
    $pickerPath = Join-Path $PSScriptRoot 'Select-ClaudeProject.ps1'
    foreach ($file in $pwshPath, $pickerPath) {
        if (-not [IO.File]::Exists($file)) { throw "找不到选择器所需文件：$file" }
    }
    $destination = Join-Path $DesktopDirectory "$label · Claude Code（选项目）.lnk"
    $arguments = '-NoLogo -NoProfile -STA -WindowStyle Hidden -File "' + $pickerPath + '" -Account ' + $AccountId
    $shell = New-Object -ComObject WScript.Shell
    if (Test-Path -LiteralPath $destination) {
        $item = Get-Item -LiteralPath $destination -Force
        if ($item.PSIsContainer -or ($item.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
            throw '该快捷方式名称已被占用。'
        }
        $current = $shell.CreateShortcut($destination)
        if ($current.TargetPath -ine $pwshPath -or $current.Arguments -cne $arguments) {
            throw '桌面已有同名的其他快捷方式，请先核对。'
        }
        return $destination
    }

    $tempLink = Join-Path $DesktopDirectory ('AImix-' + [guid]::NewGuid().ToString('N') + '.lnk')
    try {
        $link = $shell.CreateShortcut($tempLink)
        $link.TargetPath = $pwshPath
        $link.Arguments = $arguments
        $link.WorkingDirectory = $PSScriptRoot
        $link.Description = "选择桌面项目，通过 $label 环境启动 Claude Code"
        $original = Join-Path $DesktopDirectory "$label · Claude Code.lnk"
        if ([IO.File]::Exists($original)) { $link.IconLocation = $shell.CreateShortcut($original).IconLocation }
        $link.Save()
        [IO.File]::Move($tempLink, $destination)
    } finally {
        if ([IO.File]::Exists($tempLink)) { [IO.File]::Delete($tempLink) }
    }
    return $destination
}

if ($MyInvocation.InvocationName -ne '.') {
    Install-AImixProjectShortcut ([Environment]::GetFolderPath('DesktopDirectory')) $Account
}
