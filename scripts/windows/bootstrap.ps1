param([string]$Action = 'menu')

$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding
$env:PYTHONUTF8 = '1'

# 只修改当前启动进程的 PATH, 不改系统执行策略或下载源码
function Refresh-Path {
    $machine = [Environment]::GetEnvironmentVariable('Path', 'Machine')
    $user = [Environment]::GetEnvironmentVariable('Path', 'User')
    $env:Path = "$machine;$user;$env:Path"
}

function Test-Program([string]$Name) {
    $program = Get-Command $Name -ErrorAction SilentlyContinue
    if (-not $program) { return $false }
    try {
        if ($Name -eq 'python') {
            & $program.Source -c 'import sys; sys.exit(0 if sys.version_info >= (3, 11) else 1)' 2>$null
            return ($LASTEXITCODE -eq 0)
        }
        $version = (& $program.Source --version 2>$null)
        return ($LASTEXITCODE -eq 0 -and [version]($version.TrimStart('v')) -ge [version]'22.19.0')
    } catch { return $false }
}

function Ensure-Program([string]$Name, [string]$Package, [string]$Description) {
    if (Test-Program $Name) { return }
    if (-not (Get-Command winget -ErrorAction SilentlyContinue)) {
        throw "缺少 $Description, 请先按 docs/windows.md 安装后重试"
    }
    $answer = (Read-Host "缺少受支持的 $Description, 使用 winget 安装? [Y/n]").Trim()
    if ($answer -and $answer -ne 'y') { throw "已取消安装 $Description" }
    & winget install --id $Package --exact --accept-package-agreements --accept-source-agreements
    if ($LASTEXITCODE -ne 0) { throw "安装失败, 请手动安装 $Description 后重试" }
    Refresh-Path
    if (-not (Test-Program $Name)) { throw "请关闭窗口重新运行, 确认 $Description 已加入 PATH" }
}

try {
    Refresh-Path
    Ensure-Program 'python' 'Python.Python.3.13' 'Python 3.11+'
    Ensure-Program 'node' 'OpenJS.NodeJS.LTS' 'Node.js 22.19+ (推荐 24 LTS)'
    & python -B -X utf8 (Join-Path $PSScriptRoot 'launcher.py') $Action
    if ($LASTEXITCODE -ne 0) { throw '操作未完成, 请查看上方错误' }
} catch {
    Write-Host "错误: $_" -ForegroundColor Red
    exit 1
}
