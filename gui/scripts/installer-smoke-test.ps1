<#
.SYNOPSIS
  在全新 Windows 机器上验证安装包：静默安装 → 首次启动内置后端 → 卸载。

.DESCRIPTION
  只用于 CI 的全新 runner（会做 per-machine 安装并改动注册表）。不要在日常使用的电脑上运行。
  后端使用独立端口和无效 ADB 地址，不会连接任何模拟器。

.PARAMETER Installer
  NSIS 安装包路径（AutoWSGR-GUI-Setup-*.exe）。
.PARAMETER InstallDir
  安装目录，必须是尚不存在的新目录。
#>
param(
  [Parameter(Mandatory = $true)][string]$Installer,
  [string]$InstallDir = 'C:\AutoWSGR-SmokeTest',
  [int]$Port = 18438,
  [int]$StartupTimeoutSeconds = 300
)

$ErrorActionPreference = 'Stop'
$tempRoot = if ($env:RUNNER_TEMP) { $env:RUNNER_TEMP } else { [System.IO.Path]::GetTempPath() }
$work = Join-Path $tempRoot 'autowsgr-smoke'
$userData = Join-Path $work 'user-data'
$artifacts = Join-Path $work 'artifacts'
New-Item -ItemType Directory -Force $userData, $artifacts | Out-Null

function Step([string]$message) { Write-Host "==> $message" }
function Fail([string]$message) { throw "安装冒烟测试失败: $message" }

if (Test-Path $InstallDir) { Fail "安装目录已存在: $InstallDir" }
if (-not (Test-Path $Installer)) { Fail "找不到安装包: $Installer" }

# ── 1. 静默安装 ──
Step "静默安装到 $InstallDir"
$install = Start-Process -FilePath $Installer -ArgumentList '/S', "/D=$InstallDir" -Wait -PassThru
if ($install.ExitCode -ne 0) { Fail "安装程序退出码 $($install.ExitCode)" }

$required = @(
  'AutoWSGR-GUI.exe',
  'python\python.exe',
  'python\site-packages\.autowsgr-bundle.json',
  'python\site-packages\autowsgr\__init__.py',
  'adb\adb.exe'
)
foreach ($relative in $required) {
  if (-not (Test-Path (Join-Path $InstallDir $relative))) { Fail "安装后缺少 $relative" }
}
$uninstallers = Get-ChildItem $InstallDir -Filter 'Uninstall*.exe'
if (-not $uninstallers) { Fail '安装后缺少卸载程序' }
Get-Content (Join-Path $InstallDir 'python\site-packages\.autowsgr-bundle.json') | Write-Host

# ── 2. 首次启动：内置后端必须在全新环境中启动成功 ──
# CI runner 上没有模拟器，首次启动的默认配置连不上任何设备，这里只验证后端本身。

Step "首次启动 GUI（后端端口 $Port）"
$env:AUTOWSGR_PORT = "$Port"
Remove-Item Env:ELECTRON_RUN_AS_NODE -ErrorAction SilentlyContinue
$debugPort = $Port + 1
$gui = Start-Process -FilePath (Join-Path $InstallDir 'AutoWSGR-GUI.exe') `
  -ArgumentList "--user-data-dir=$userData", "--remote-debugging-port=$debugPort" -PassThru

# 首次运行会先弹出设置向导，等用户完成后才启动后端；CI 上无人操作，
# 这里像用户一样标记“已完成设置”并重新加载页面，随后进入正常启动流程。
Step '跳过首次设置向导'
$cdp = Join-Path $PSScriptRoot 'cdp-eval.mjs'
node $cdp $debugPort "localStorage.setItem('setupComplete', 'true'); setTimeout(() => location.reload(), 100); 'ok'" 120
if ($LASTEXITCODE -ne 0) { Fail '无法通过调试端口跳过设置向导' }

$deadline = (Get-Date).AddSeconds($StartupTimeoutSeconds)
$health = $null
while ((Get-Date) -lt $deadline) {
  if ($gui.HasExited) { Fail "GUI 在后端就绪前退出（退出码 $($gui.ExitCode)）" }
  try {
    $health = Invoke-RestMethod -Uri "http://127.0.0.1:$Port/api/health" -TimeoutSec 5
    if ($health.success) { break }
  } catch { }
  Start-Sleep -Seconds 3
}
if (-not $health -or -not $health.success) { Fail "后端 $StartupTimeoutSeconds 秒内未就绪" }
Step "后端已就绪: $($health | ConvertTo-Json -Compress)"

# 后端必须来自安装目录内的内置 Python，而不是 runner 上的系统 Python。
# 按监听后端端口的进程定位后端，而不是匹配命令行文字。
$listenerIds = @(Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction SilentlyContinue |
  Select-Object -ExpandProperty OwningProcess -Unique)
if (-not $listenerIds) { Fail "找不到监听端口 $Port 的后端进程" }
foreach ($processId in $listenerIds) {
  $process = Get-CimInstance Win32_Process -Filter "ProcessId=$processId"
  $executable = $process.ExecutablePath
  Step "端口 $Port 由 $($process.Name) (PID $processId) 监听: $executable"
  if (-not $executable -or -not $executable.StartsWith($InstallDir, [StringComparison]::OrdinalIgnoreCase)) {
    Fail "后端未使用内置 Python: $executable"
  }
}

$context = Invoke-RestMethod -Uri "http://127.0.0.1:$Port/api/scheduler/snapshot" -TimeoutSec 10
if (-not $context.success) { Fail '调度器接口不可用' }

# ── 3. 关闭 GUI，后端必须随之退出 ──
Step '关闭 GUI'
Stop-Process -Id $gui.Id -Force
$exitDeadline = (Get-Date).AddSeconds(30)
do {
  Start-Sleep -Seconds 1
  $left = Get-CimInstance Win32_Process | Where-Object {
    $_.ExecutablePath -and
    $_.ExecutablePath.StartsWith($InstallDir, [StringComparison]::OrdinalIgnoreCase) -and
    # GUI 启动时为 MuMu 多开执行过 adb connect，ADB 守护进程按设计常驻，由卸载程序结束。
    $_.Name -ne 'adb.exe'
  }
} while ($left -and (Get-Date) -lt $exitDeadline)
if ($left) {
  $names = ($left | ForEach-Object { $_.Name }) -join ', '
  Fail "GUI 退出后仍有安装目录内的进程残留: $names"
}

# ── 4. 静默卸载 ──
Step '静默卸载'
$uninstaller = $uninstallers[0].FullName
$uninstall = Start-Process -FilePath $uninstaller -ArgumentList '/S' -Wait -PassThru
if ($uninstall.ExitCode -ne 0) { Fail "卸载程序退出码 $($uninstall.ExitCode)" }
# NSIS 卸载程序会把自己复制到临时目录后再执行，这里等待安装目录被清理。
$removeDeadline = (Get-Date).AddSeconds(120)
while ((Test-Path (Join-Path $InstallDir 'AutoWSGR-GUI.exe')) -and (Get-Date) -lt $removeDeadline) {
  Start-Sleep -Seconds 2
}
if (Test-Path (Join-Path $InstallDir 'AutoWSGR-GUI.exe')) { Fail '卸载后程序文件仍然存在' }

$registered = Get-ChildItem 'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall', 'HKCU:\SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall' -ErrorAction SilentlyContinue |
  Where-Object { (Get-ItemProperty $_.PSPath -ErrorAction SilentlyContinue).DisplayName -like 'AutoWSGR-GUI*' }
if ($registered) { Fail '卸载后注册表中仍有 AutoWSGR-GUI 卸载项' }

Step '安装冒烟测试通过'
