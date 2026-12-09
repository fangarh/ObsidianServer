#Requires -Version 5.1
[CmdletBinding()]
param(
    [ValidateSet(16384, 65536)]
    [int]$ContextSize = 65536
)

$ErrorActionPreference = 'Stop'
$taskName = 'Obsidian-R5-Qwen'
$runtime = Join-Path $env:LOCALAPPDATA $taskName
$identity = [Security.Principal.WindowsIdentity]::GetCurrent()
$package = Join-Path $env:LOCALAPPDATA 'Microsoft\WinGet\Packages\ggml.llamacpp_Microsoft.Winget.Source_8wekyb3d8bbwe'
$server = (Get-Item -LiteralPath (Join-Path $package 'llama-server.exe')).FullName
$model = 'E:\Services\Obsidian-R5-Qwen\models\Qwen3.6-35B-A3B-Q4_K_M.gguf'

if ((Get-Item -LiteralPath $model).Length -ne 20542732576) {
    throw 'The Qwen service model has an unexpected length.'
}
$task = Get-ScheduledTask -TaskName $taskName -TaskPath '\' -ErrorAction SilentlyContinue
if ($task -and ($task.Actions.Count -ne 1 -or $task.Actions[0].Execute -ne $server)) {
    throw 'The scheduled task has an unexpected action.'
}
if ($task.State -eq 'Running') { Stop-ScheduledTask -InputObject $task }
$deadline = (Get-Date).AddSeconds(10)
while ((Get-NetTCPConnection -LocalPort 18086 -State Listen -ErrorAction SilentlyContinue) -and
    $task -and (Get-Date) -lt $deadline) {
    Start-Sleep -Milliseconds 250
}
if (Get-NetTCPConnection -LocalPort 18086 -State Listen -ErrorAction SilentlyContinue) {
    throw 'Port 18086 already has a listener.'
}

[void][IO.Directory]::CreateDirectory($runtime)
$runtimeItem = Get-Item -LiteralPath $runtime -Force
if ($runtimeItem.Attributes -band [IO.FileAttributes]::ReparsePoint) {
    throw 'The Qwen runtime directory must be a regular directory.'
}
$acl = [Security.AccessControl.DirectorySecurity]::new()
$acl.SetAccessRuleProtection($true, $false)
foreach ($sid in @($identity.User, [Security.Principal.SecurityIdentifier]::new('S-1-5-18'))) {
    $rule = [Security.AccessControl.FileSystemAccessRule]::new(
        $sid, 'FullControl', 'ContainerInherit,ObjectInherit', 'None', 'Allow'
    )
    $acl.AddAccessRule($rule)
}
[IO.Directory]::SetAccessControl($runtime, $acl)

$keyFile = Join-Path $runtime 'api-key.txt'
if (-not (Test-Path -LiteralPath $keyFile)) {
    $bytes = [byte[]]::new(32)
    $rng = [Security.Cryptography.RandomNumberGenerator]::Create()
    try { $rng.GetBytes($bytes) } finally { $rng.Dispose() }
    $key = [BitConverter]::ToString($bytes).Replace('-', '').ToLowerInvariant()
    [IO.File]::WriteAllText($keyFile, "$key`n", [Text.Encoding]::ASCII)
}

if ([IO.File]::ReadAllText($keyFile).Trim() -cnotmatch '^[0-9a-f]{64}$') {
    throw 'The Qwen API key file is invalid.'
}

$serverArgs = @(
    '--model', ('"{0}"' -f $model), '--alias', 'qwen3.6-35b-a3b',
    '--host', '127.0.0.1', '--port', '18086', '--device', 'Vulkan0',
    '--gpu-layers', '99', '--n-cpu-moe', '33', '--fit', 'off',
    '--ctx-size', $ContextSize, '--parallel', '1', '--threads', '6',
    '--threads-batch', '6', '--batch-size', '256', '--ubatch-size', '128',
    '--jinja', '--no-ui', '--no-slots', '--api-key-file', ('"{0}"' -f $keyFile),
    '--log-file', ('"{0}"' -f (Join-Path $runtime 'server.log'))
)
$action = New-ScheduledTaskAction -Execute $server -Argument ($serverArgs -join ' ') -WorkingDirectory $package
$trigger = New-ScheduledTaskTrigger -AtLogOn -User $identity.Name
$principal = New-ScheduledTaskPrincipal -UserId $identity.Name -LogonType Interactive -RunLevel Limited
$settings = New-ScheduledTaskSettingsSet -MultipleInstances IgnoreNew `
    -ExecutionTimeLimit ([TimeSpan]::Zero) -RestartCount 3 -RestartInterval (New-TimeSpan -Minutes 1) `
    -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable
Register-ScheduledTask -TaskName $taskName -TaskPath '\' -Action $action -Trigger $trigger `
    -Principal $principal -Settings $settings -Description 'Obsidian R5 local Qwen API on Windows loopback.' -Force
Start-ScheduledTask -TaskName $taskName -TaskPath '\'
