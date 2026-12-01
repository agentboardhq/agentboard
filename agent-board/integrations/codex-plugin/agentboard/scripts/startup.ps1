param(
    [Parameter(Mandatory=$true)][string]$Config,
    [Parameter(Mandatory=$true)][string]$Python,
    [switch]$Execute,
    [switch]$Supervise,
    [switch]$Apply,
    [switch]$Remove
)
$ErrorActionPreference = 'Stop'
$configPath = (Resolve-Path -LiteralPath $Config).Path
$pythonPath = (Resolve-Path -LiteralPath $Python).Path
if ([System.IO.Path]::GetFileName($pythonPath) -ieq 'python.exe') {
    $windowless = Join-Path ([System.IO.Path]::GetDirectoryName($pythonPath)) 'pythonw.exe'
    if (-not (Test-Path -LiteralPath $windowless)) { throw 'Use pythonw.exe for hidden logon startup.' }
    $pythonPath = $windowless
}
$workerPath = Join-Path $PSScriptRoot 'worker.py'
$bytes = [System.Text.Encoding]::UTF8.GetBytes($configPath.ToLowerInvariant())
$hash = [Convert]::ToHexString([System.Security.Cryptography.SHA256]::HashData($bytes)).Substring(0,12)
$taskName = 'AgentBoard-' + $hash
if ($configPath.Contains('"') -or $workerPath.Contains('"')) { throw 'Invalid quoted path.' }
$arguments = '"' + $workerPath + '" run --config "' + $configPath + '" --seconds 86400'
$limit = New-TimeSpan -Hours 25
if ($Supervise) {
    # worker.py refuses supervision for a legacy configuration, so this cannot widen a budget.
    $arguments = '"' + $workerPath + '" supervise --config "' + $configPath + '" --stay-listening'
    $limit = New-TimeSpan -Seconds 0
}
if ($Execute) { $arguments += ' --execute' }
if (-not $Apply) {
    [pscustomobject]@{TaskName=$taskName;Executable=$pythonPath;Arguments=$arguments;Trigger='At logon';TimeLimit=$limit.ToString();Remove=[bool]$Remove} | ConvertTo-Json
    return
}
if ($Remove) {
    Unregister-ScheduledTask -TaskName $taskName -Confirm:$false
    return
}
$identity = [System.Security.Principal.WindowsIdentity]::GetCurrent().Name
$action = New-ScheduledTaskAction -Execute $pythonPath -Argument $arguments
$trigger = New-ScheduledTaskTrigger -AtLogOn -User $identity
$principal = New-ScheduledTaskPrincipal -UserId $identity -LogonType Interactive -RunLevel Limited
$settings = New-ScheduledTaskSettingsSet -MultipleInstances IgnoreNew -ExecutionTimeLimit $limit
# The scheduler never restarts the task itself: it cannot tell a refusal from an outage, and a
# legacy listener would get a fresh dispatch budget. -Supervise restarts from the exit status instead.
Register-ScheduledTask -TaskName $taskName -Action $action -Trigger $trigger -Principal $principal -Settings $settings
