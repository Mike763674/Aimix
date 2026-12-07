#requires -Version 7.4
param([ValidateSet('claude-xx', 'claude-line02')][string]$Account = 'claude-xx')

$ErrorActionPreference = 'Stop'
if ($MyInvocation.InvocationName -ne '.' -and !$PSBoundParameters.ContainsKey('Account')) {
    [Console]::Error.WriteLine('原 Pal 项目选择入口已退役。请使用 XX 专线或专线 02 的项目选择快捷方式。')
    exit 2
}
$script:aimixBridgeOrigin = 'http://127.0.0.1:43180'
$script:pickerAccount = $Account
$script:pickerLabel = @{ 'claude-xx' = 'XX 专线'; 'claude-line02' = '专线 02' }[$Account]

function Invoke-AImixProjectRequest([string]$Route, [hashtable]$Payload, [string]$CsrfToken) {
    $request = @{
        Uri = "$script:aimixBridgeOrigin/api/$Route"
        NoProxy = $true
        MaximumRedirection = 0
        MaximumRetryCount = 0
        TimeoutSec = 60
        SkipHttpErrorCheck = $true
        StatusCodeVariable = 'httpStatus'
        Headers = @{ Origin = $script:aimixBridgeOrigin }
    }
    if ($null -ne $Payload) {
        $request.Method = 'Post'
        $request.Headers['X-AImix-CSRF'] = $CsrfToken
        $request.ContentType = 'application/json; charset=utf-8'
        $request.Body = $Payload | ConvertTo-Json -Depth 4 -Compress
    }
    try { $response = Invoke-RestMethod @request }
    catch {
        if ($null -ne $Payload) { throw '启动回执未收到。请核对桌面窗口后再操作。' }
        throw '连接不到本机 AImix 工作台，请确认工作台服务已运行。'
    }
    if ($httpStatus -ne 200) {
        if ($response.error.uncertain -eq $true) { throw '启动结果待核对，请先查看桌面窗口。' }
        if ($response.error.message -is [string]) { throw $response.error.message }
        throw "本机工作台返回 HTTP $httpStatus。"
    }
    return $response
}

function Get-AImixProjectOptions {
    $options = Invoke-AImixProjectRequest "apps/$script:pickerAccount/start-options"
    if ($options.id -cne $script:pickerAccount -or -not ($options.instanceId -as [guid]) -or
        $options.projectSelection -cnotin @('fixed', 'existing-desktop') -or
        $options.canCreate -isnot [bool] -or $options.canCreate -or
        [string]::IsNullOrWhiteSpace($options.defaultProjectPath)) {
        throw "无法核对 $script:pickerLabel 的项目选项，请重新打开选择器。"
    }
    return $options
}

function Start-AImixSelectedProject($Options, [string]$FolderName) {
    if ($Options.id -cne $script:pickerAccount) { throw '所选账号已经变化，请重新打开项目选择器。' }
    $project = @{ mode = 'default' }
    if ($FolderName) {
        if ($Options.projectSelection -ceq 'fixed' -or $Options.desktopFolders -isnot [array] -or $Options.desktopFolders -cnotcontains $FolderName) {
            throw '请选择列表中的桌面项目。'
        }
        $project = @{ mode = 'existing-desktop'; name = $FolderName }
    }
    $connection = Invoke-AImixProjectRequest 'bootstrap?snapshot=1'
    $state = Invoke-AImixProjectRequest 'apps'
    if ($connection.instanceId -cne $Options.instanceId -or $state.instanceId -cne $Options.instanceId -or
        $connection.csrfToken -cnotmatch '^[A-Za-z0-9_-]{43}$') {
        throw '本机工作台已重新连接，请重新打开项目选择器。'
    }
    $app = @($state.applications | Where-Object id -CEQ $script:pickerAccount)
    if ($app.Count -ne 1 -or $app[0].canStart -ne $true) { throw "$script:pickerLabel 暂时无法新开窗口，请在 AImix 查看应用状态。" }
    $requestId = [guid]::NewGuid().ToString()
    $payload = @{ requestId = $requestId; project = $project; trustSelectedProject = $true }
    $receipt = Invoke-AImixProjectRequest "apps/$script:pickerAccount/start" $payload $connection.csrfToken
    if ($receipt.instanceId -cne $Options.instanceId -or $receipt.requestId -cne $requestId -or
        $receipt.action -cne 'start' -or $receipt.application.id -cne $script:pickerAccount -or
        $receipt.code -cnotin @('APP_STARTED', 'APP_STARTING', 'LIFECYCLE_REQUEST_RECORDED')) {
        throw '无法核对本次启动回执，请先查看桌面上的 Claude 窗口。'
    }
}

function Show-AImixProjectPicker {
    Add-Type -AssemblyName System.Windows.Forms
    [Windows.Forms.Application]::EnableVisualStyles()
    $form = [Windows.Forms.Form]::new()
    try {
        $form.Text = "$script:pickerLabel · Claude Code（选项目）"
        $form.Font = [Drawing.Font]::new('Microsoft YaHei UI', 10)
        $form.AutoScaleMode = 'Dpi'
        $form.ClientSize = [Drawing.Size]::new(440, 190)
        $form.FormBorderStyle = 'FixedDialog'
        $form.StartPosition = 'CenterScreen'
        $form.MinimizeBox = $false
        $form.MaximizeBox = $false

        $label = [Windows.Forms.Label]::new()
        $label.SetBounds(20, 18, 400, 28)
        $label.Text = "$script:pickerLabel · 桌面项目文件夹"
        $folders = [Windows.Forms.ComboBox]::new()
        $folders.SetBounds(20, 50, 400, 30)
        $folders.AccessibleName = '桌面项目文件夹'
        $folders.DropDownStyle = 'DropDownList'
        $status = [Windows.Forms.Label]::new()
        $status.SetBounds(20, 90, 400, 40)
        $status.Text = '正在读取桌面文件夹…'

        $default = [Windows.Forms.Button]::new()
        $default.SetBounds(20, 138, 150, 34)
        $default.Text = '使用默认项目'
        $default.Enabled = $false
        $start = [Windows.Forms.Button]::new()
        $start.SetBounds(306, 138, 114, 34)
        $start.Text = '启动 Claude'
        $start.Enabled = $false
        $form.Controls.AddRange(@($label, $folders, $status, $default, $start))
        $form.AcceptButton = $start
        $folders.add_SelectedIndexChanged({ $start.Enabled = $folders.SelectedIndex -ge 0 })
        $form.add_Shown({
            try {
                $form.Tag = Get-AImixProjectOptions
                if ($form.Tag.projectSelection -cne 'fixed') {
                    foreach ($name in $form.Tag.desktopFolders) { [void]$folders.Items.Add($name) }
                }
                $folders.Enabled = $folders.Items.Count -gt 0
                $default.Enabled = $true
                $status.Text = if ($folders.Enabled) { '选择并启动时会确认该项目首次出现的信任提示。' }
                    elseif ($form.Tag.projectSelection -ceq 'fixed') { '此快捷方式使用固定的默认项目。' }
                    elseif ($form.Tag.desktopFolders -is [array]) { '桌面没有可选文件夹，可以使用默认项目。' }
                    else { '桌面文件夹列表暂时不可用，可以使用默认项目。' }
                if ($folders.Enabled) { [void]$folders.Focus() } else { [void]$default.Focus() }
            } catch { $status.Text = $_.Exception.Message }
        })
        $launch = {
            param($sender, $eventArgs)
            $selectedName = if ($sender -eq $start) { [string]$folders.SelectedItem } else { '' }
            $start.Enabled = $false
            $default.Enabled = $false
            $folders.Enabled = $false
            $status.Text = "正在通过 $script:pickerLabel 原入口启动 Claude…"
            $form.Refresh()
            try {
                Start-AImixSelectedProject $form.Tag $selectedName
                $form.Close()
            } catch {
                $status.Text = $_.Exception.Message
            }
        }
        $start.add_Click($launch)
        $default.add_Click($launch)
        [void]$form.ShowDialog()
    } finally { $form.Dispose() }
}

if ($MyInvocation.InvocationName -ne '.') { Show-AImixProjectPicker }
