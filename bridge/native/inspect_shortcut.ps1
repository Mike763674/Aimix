param([Parameter(Mandatory=$true)][string]$Path)
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
$link = (New-Object -ComObject WScript.Shell).CreateShortcut($Path)
[ordered]@{ target=$link.TargetPath; arguments=$link.Arguments; workingDirectory=$link.WorkingDirectory } | ConvertTo-Json -Compress
