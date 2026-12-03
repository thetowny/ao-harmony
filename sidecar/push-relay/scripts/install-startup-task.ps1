<#
.SYNOPSIS
  为 AO 鸿蒙客户端推送中继（sidecar/push-relay）生成或注册 Windows 当前用户登录自启计划任务。

.DESCRIPTION
  默认仅处于【预览打印模式（Dry-Run）】，不会对系统计划任务做任何修改。
  仅在显式传入 -Register 时才执行注册；传入 -Unregister 可移除计划任务。

.EXAMPLE
  # 默认预览（不修改系统）
  powershell -ExecutionPolicy Bypass -File .\scripts\install-startup-task.ps1

.EXAMPLE
  # 显式注册当前用户登录自启计划任务
  powershell -ExecutionPolicy Bypass -File .\scripts\install-startup-task.ps1 -Register

.EXAMPLE
  # 移除已注册的计划任务
  powershell -ExecutionPolicy Bypass -File .\scripts\install-startup-task.ps1 -Unregister
#>

[CmdletBinding()]
param(
  [string]$TaskName = "AO-Harmony-Push-Relay",
  [string]$NodePath = "",
  [string]$ConfigPath = "",
  [string]$LogPath = "",
  [switch]$Visible,
  [switch]$Register,
  [switch]$Unregister
)

Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"

$SidecarRoot = Split-Path -Parent $PSScriptRoot
$CliEntry = Join-Path $SidecarRoot "src\cli.mjs"
$HiddenLauncher = Join-Path $PSScriptRoot "run-hidden.vbs"

if ([string]::IsNullOrWhiteSpace($ConfigPath)) {
  if (-not [string]::IsNullOrWhiteSpace($env:AO_PUSH_RELAY_HOME)) {
    $ConfigPath = Join-Path $env:AO_PUSH_RELAY_HOME "config.local.json"
  } elseif (-not [string]::IsNullOrWhiteSpace($env:LOCALAPPDATA)) {
    $ConfigPath = Join-Path $env:LOCALAPPDATA "ao-harmony-push-relay\config.local.json"
  } else {
    $ConfigPath = Join-Path $SidecarRoot ".local\config.local.json"
  }
} else {
  $ConfigPath = [System.IO.Path]::GetFullPath($ConfigPath)
}

if ([string]::IsNullOrWhiteSpace($LogPath)) {
  $LogPath = Join-Path (Split-Path -Parent $ConfigPath) "relay.log"
} else {
  $LogPath = [System.IO.Path]::GetFullPath($LogPath)
}

if ([string]::IsNullOrWhiteSpace($NodePath)) {
  $nodeCmd = Get-Command node -ErrorAction SilentlyContinue
  if ($null -ne $nodeCmd) {
    $NodePath = $nodeCmd.Source
  } else {
    $NodePath = "node.exe"
  }
}

$WScriptCmd = Get-Command wscript.exe -ErrorAction SilentlyContinue
$WScriptPath = if ($null -ne $WScriptCmd) { $WScriptCmd.Source } else { Join-Path $env:WINDIR "System32\wscript.exe" }
$UseHidden = (-not $Visible) -and (Test-Path $HiddenLauncher) -and (Test-Path $WScriptPath)

if ($UseHidden) {
  $ActionExecute = $WScriptPath
  $ActionArguments = "//B //Nologo `"$HiddenLauncher`" `"$NodePath`" `"$CliEntry`" start --config `"$ConfigPath`" --log-file `"$LogPath`""
  $WindowMode = "无黑窗隐藏后台（wscript.exe + run-hidden.vbs）"
} else {
  $ActionExecute = $NodePath
  $ActionArguments = "`"$CliEntry`" start --config `"$ConfigPath`" --log-file `"$LogPath`""
  $WindowMode = "直启 Node 控制台"
}

if ($Unregister) {
  Write-Host "[INFO] 即将移除计划任务: $TaskName"
  if ($Register) {
    throw "不能同时传入 -Register 和 -Unregister。"
  }
  $existing = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
  if ($null -eq $existing) {
    Write-Host "[INFO] 未找到计划任务 $TaskName，无需移除。"
    exit 0
  }
  Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false
  Write-Host "[OK] 已移除计划任务: $TaskName"
  exit 0
}

Write-Host "============================================================"
Write-Host " AO 鸿蒙客户端推送中继 - Windows 登录自启任务配置"
Write-Host "============================================================"
Write-Host "任务名称   : $TaskName"
Write-Host "窗口模式   : $WindowMode"
Write-Host "执行程序   : $ActionExecute"
Write-Host "Node 路径  : $NodePath"
Write-Host "启动参数   : $ActionArguments"
Write-Host "工作目录   : $SidecarRoot"
Write-Host "配置文件   : $ConfigPath"
Write-Host "日志文件   : $LogPath"
Write-Host "运行身份   : $env:USERDOMAIN\$env:USERNAME（当前用户登录时自动启动）"
Write-Host "============================================================"

if (-not (Test-Path $CliEntry)) {
  Write-Warning "未找到入口脚本: $CliEntry"
}

if (-not (Test-Path $ConfigPath)) {
  Write-Warning "未找到本地配置文件: $ConfigPath（请先运行 pair 并配置 Huawei Push Kit 凭据）"
}

if (-not $Register) {
  Write-Host ""
  Write-Host "[DRY-RUN] 当前为仅打印模式，未对 Windows 计划任务做任何更改。"
  Write-Host ""
  Write-Host "如需确认注册，请运行："
  Write-Host "  powershell -ExecutionPolicy Bypass -File `"$PSCommandPath`" -Register"
  Write-Host ""
  Write-Host "或等效 PowerShell 注册命令："
  Write-Host "  `$action = New-ScheduledTaskAction -Execute `"$ActionExecute`" -Argument '$ActionArguments' -WorkingDirectory `"$SidecarRoot`""
  Write-Host "  `$trigger = New-ScheduledTaskTrigger -AtLogOn -User `"$env:USERDOMAIN\$env:USERNAME`""
  Write-Host "  `$settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable -ExecutionTimeLimit ([TimeSpan]::Zero) -MultipleInstances IgnoreNew -RestartCount 3 -RestartInterval (New-TimeSpan -Minutes 1)"
  Write-Host "  Register-ScheduledTask -TaskName `"$TaskName`" -Action `$action -Trigger `$trigger -Settings `$settings -Description `"AO HarmonyOS Push Relay Sidecar`""
  exit 0
}

if (-not (Test-Path $CliEntry)) {
  throw "找不到入口脚本 $CliEntry，无法注册计划任务。"
}

$action = New-ScheduledTaskAction `
  -Execute $ActionExecute `
  -Argument $ActionArguments `
  -WorkingDirectory $SidecarRoot

$trigger = New-ScheduledTaskTrigger -AtLogOn -User "$env:USERDOMAIN\$env:USERNAME"

$settings = New-ScheduledTaskSettingsSet `
  -AllowStartIfOnBatteries `
  -DontStopIfGoingOnBatteries `
  -StartWhenAvailable `
  -ExecutionTimeLimit ([TimeSpan]::Zero) `
  -MultipleInstances IgnoreNew `
  -RestartCount 3 `
  -RestartInterval (New-TimeSpan -Minutes 1)

Register-ScheduledTask `
  -TaskName $TaskName `
  -Action $action `
  -Trigger $trigger `
  -Settings $settings `
  -Description "Zero-intrusion PC local Huawei Push Kit v3 relay sidecar for AO HarmonyOS client" `
  -Force | Out-Null

Write-Host "[OK] 已注册 Windows 登录自启计划任务: $TaskName"
Write-Host "手动立即启动：Start-ScheduledTask -TaskName `"$TaskName`""
Write-Host "查看状态    ：Get-ScheduledTask -TaskName `"$TaskName`" | Get-ScheduledTaskInfo"
Write-Host "查看日志    ：Get-Content `"$LogPath`" -Tail 50"
Write-Host "卸载任务    ：powershell -ExecutionPolicy Bypass -File `"$PSCommandPath`" -Unregister"
