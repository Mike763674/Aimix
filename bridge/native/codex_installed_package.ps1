$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
# Read the current user's registered Store package. No process is started or
# selected here, and no shortcut, registration, or application data is changed.
$packages = @(Get-AppxPackage -Name 'OpenAI.Codex' | ForEach-Object {
    [ordered]@{
        name = $_.Name
        packageFullName = $_.PackageFullName
        packageFamilyName = $_.PackageFamilyName
        installLocation = $_.InstallLocation
        signatureKind = $_.SignatureKind.ToString()
        status = $_.Status.ToString()
        isDevelopmentMode = $_.IsDevelopmentMode
    }
})
ConvertTo-Json -InputObject $packages -Compress -Depth 3
