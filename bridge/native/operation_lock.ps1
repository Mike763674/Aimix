$ErrorActionPreference = 'Stop'
[Console]::InputEncoding = [Text.UTF8Encoding]::new($false)
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
# Reads the creation time of one process (the bridge itself) for the version 2
# operation lock record. It runs once per bridge process and needs no compiled
# code; stale-lock recovery lives in operation_lock.py.
$request = [Console]::In.ReadToEnd() | ConvertFrom-Json
if ($request.operation -ne 'identity') { exit 2 }
$target = [Diagnostics.Process]::GetProcessById([int]$request.processId)
try { @{ok=$true;pid=$target.Id;createdAt=$target.StartTime.ToUniversalTime().ToFileTimeUtc().ToString()} | ConvertTo-Json -Compress }
finally { $target.Dispose() }
exit 0
