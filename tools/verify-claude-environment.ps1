param(
    [Parameter(Mandatory=$true)][string]$Baseline,
    [Parameter(Mandatory=$true)][string]$OutputFile
)

# Read-only verification. No environment, proxy, DNS, route, account or process
# settings are written. The output contains fingerprints and booleans only.
$ErrorActionPreference = 'Stop'
$claudeBefore = Get-Content -LiteralPath $Baseline -Raw | ConvertFrom-Json
$claudeFileChecks = @($claudeBefore.files | ForEach-Object {
    $claudeHash = if (Test-Path -LiteralPath $_.path -PathType Leaf) {
        (Get-FileHash -LiteralPath $_.path -Algorithm SHA256).Hash
    } else { $null }
    @{ path=$_.path; unchanged=($claudeHash -eq $_.sha256); sha256=$claudeHash }
})
$claudeProxy = Get-ItemProperty 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Internet Settings' | Select-Object ProxyEnable,ProxyServer,AutoConfigURL
$claudeWinhttp = (netsh winhttp show proxy | Out-String).Trim()
$claudeDns = @(Get-DnsClientServerAddress | Select-Object InterfaceIndex,AddressFamily,ServerAddresses)
$claudeRoutes = @(Get-NetRoute -DestinationPrefix '0.0.0.0/0','::/0' -ErrorAction SilentlyContinue | Sort-Object InterfaceIndex,DestinationPrefix,NextHop | Select-Object InterfaceIndex,DestinationPrefix,NextHop,RouteMetric)
$claudeProxyProcesses = @(Get-CimInstance Win32_Process -Filter "Name = 'mihomo.exe'" | Select-Object ProcessId,ExecutablePath,CreationDate)
$claudeProcesses = @(Get-CimInstance Win32_Process -Filter "Name = 'claude.exe'" | Select-Object ProcessId,ExecutablePath,CreationDate)
function Test-EqualJson($beforeValue, $afterValue) {
    return (ConvertTo-Json -InputObject $beforeValue -Depth 8 -Compress) -ceq (ConvertTo-Json -InputObject $afterValue -Depth 8 -Compress)
}
$claudeResult = [ordered]@{
    capturedAt = (Get-Date).ToString('o')
    files = $claudeFileChecks
    proxyUnchanged = Test-EqualJson $claudeBefore.proxy $claudeProxy
    winhttpUnchanged = ($claudeBefore.winhttp -ceq $claudeWinhttp)
    dnsUnchanged = Test-EqualJson $claudeBefore.dns $claudeDns
    defaultRoutesUnchanged = Test-EqualJson $claudeBefore.routes $claudeRoutes
    proxyProcessUnchanged = Test-EqualJson $claudeBefore.proxyProcess $claudeProxyProcesses
    claudeProcessesUnchanged = Test-EqualJson $claudeBefore.claude $claudeProcesses
    modifiesClaudeEnvironment = $false
}
$claudeResult | ConvertTo-Json -Depth 8 | Set-Content -LiteralPath $OutputFile -Encoding utf8
$claudeResult | ConvertTo-Json -Depth 8
