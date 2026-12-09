#Requires -Version 5.1
[CmdletBinding()]
param(
    [Parameter(Mandatory)]
    [ValidateSet(16384, 65536)]
    [int]$ExpectedContext
)

$ErrorActionPreference = 'Stop'
$url = 'http://127.0.0.1:18086'
$model = 'qwen3.6-35b-a3b'
$runtime = Join-Path $env:LOCALAPPDATA 'Obsidian-R5-Qwen'
$key = [IO.File]::ReadAllText((Join-Path $runtime 'api-key.txt')).Trim()
$headers = @{ Authorization = "Bearer $key" }

if ((Invoke-RestMethod -Uri "$url/health" -TimeoutSec 5).status -ne 'ok') {
    throw 'Qwen is not healthy.'
}
foreach ($testHeaders in @(@{}, @{ Authorization = 'Bearer invalid' })) {
    try {
        [void](Invoke-WebRequest -UseBasicParsing -Uri "$url/props" -Headers $testHeaders -TimeoutSec 5)
        throw 'Qwen accepted a request without valid credentials.'
    } catch [System.Net.WebException] {
        if ([int]$_.Exception.Response.StatusCode -ne 401) { throw }
    }
}
$models = Invoke-RestMethod -Uri "$url/v1/models" -Headers $headers -TimeoutSec 5
if ($model -notin $models.data.id) { throw 'The expected Qwen model alias is missing.' }
$properties = Invoke-RestMethod -Uri "$url/props" -Headers $headers -TimeoutSec 5
$effectiveContext = $properties.default_generation_settings.n_ctx
if ($effectiveContext -ne $ExpectedContext) {
    throw "Expected Qwen context $ExpectedContext but got $effectiveContext."
}

$request = @{
    model = $model
    messages = @(@{ role = 'user'; content = 'Reply with exactly this word and nothing else: PONG' })
    temperature = 0
    max_tokens = 12
    chat_template_kwargs = @{ enable_thinking = $false }
} | ConvertTo-Json -Depth 4 -Compress
$reply = Invoke-RestMethod -Method Post -Uri "$url/v1/chat/completions" -Headers $headers `
    -ContentType 'application/json' -Body $request -TimeoutSec 90
if ($reply.model -ne $model -or $reply.choices[0].message.content.Trim() -cne 'PONG') {
    throw 'The synthetic Qwen request did not return the expected response.'
}
$listener = @(Get-NetTCPConnection -LocalPort 18086 -State Listen)
if ($listener.Count -ne 1 -or $listener[0].LocalAddress -ne '127.0.0.1') {
    throw 'Qwen must listen on Windows IPv4 loopback only.'
}
[pscustomobject]@{
    Model = $reply.model
    Context = $effectiveContext
    Response = $reply.choices[0].message.content.Trim()
    ListeningOn = "$($listener[0].LocalAddress):$($listener[0].LocalPort)"
    ServerPid = $listener[0].OwningProcess
}
