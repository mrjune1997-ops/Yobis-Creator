param(
  [Parameter(Mandatory=$true)][string]$Req,
  [Parameter(Mandatory=$true)][string]$Out
)

# Bridge for CEP panels without Node.js.
# Reads a JSON request, talks to Edge DevTools (HTTP + WebSocket), writes JSON result.
# ASCII only: keep it that way so Windows PowerShell never mis-decodes it.

$ErrorActionPreference = "Stop"
[System.Net.ServicePointManager]::SecurityProtocol = [System.Net.SecurityProtocolType]::Tls12

function Write-Result($obj) {
  $json = $obj | ConvertTo-Json -Depth 12 -Compress
  [System.IO.File]::WriteAllText($Out, $json, (New-Object System.Text.UTF8Encoding($false)))
}

try {
  $raw = [System.IO.File]::ReadAllText($Req, [System.Text.Encoding]::UTF8)
  $body = $raw | ConvertFrom-Json
} catch {
  Write-Result @{ ok = $false; error = "bad request json: $($_.Exception.Message)" }
  exit 0
}

$timeoutMs = 20000
if ($body.timeoutMs) { $timeoutMs = [int]$body.timeoutMs }

try {
  switch ($body.op) {

    "http" {
      $method = "GET"
      if ($body.method) { $method = [string]$body.method }
      $uri = "http://127.0.0.1:$($body.port)$($body.path)"
      if (-not $body.port) { $uri = "http://127.0.0.1:9222$($body.path)" }
      $resp = Invoke-WebRequest -Uri $uri -Method $method -UseBasicParsing -TimeoutSec ([int]($timeoutMs / 1000))
      Write-Result @{ ok = $true; status = [int]$resp.StatusCode; value = [string]$resp.Content }
      exit 0
    }

    "download" {
      $tmp = [System.IO.Path]::GetTempFileName()
      try {
        Invoke-WebRequest -Uri ([string]$body.url) -OutFile $tmp -UseBasicParsing -TimeoutSec ([int]($timeoutMs / 1000)) -Headers @{ "User-Agent" = "Mozilla/5.0 YobisCreator" }
        $len = (Get-Item $tmp).Length
        if ($len -gt 41943040) { Write-Result @{ ok = $false; error = "image larger than 40 MB" }; exit 0 }
        $b64 = [Convert]::ToBase64String([System.IO.File]::ReadAllBytes($tmp))
        [System.IO.File]::WriteAllText([string]$body.outFile, $b64, (New-Object System.Text.UTF8Encoding($false)))
        Write-Result @{ ok = $true; value = @{ bytes = $len } }
        exit 0
      } finally {
        if (Test-Path $tmp) { Remove-Item $tmp -Force -ErrorAction SilentlyContinue }
      }
    }

    "eval" {
      $commands = @(@{ method = "Runtime.evaluate"; params = @{ expression = [string]$body.expr; returnByValue = $true; awaitPromise = $true } })
    }
    "commands" {
      $commands = @($body.commands)
    }
    default {
      Write-Result @{ ok = $false; error = "unknown op: $($body.op)" }
      exit 0
    }
  }

  $ws = New-Object System.Net.WebSockets.ClientWebSocket
  $ws.Options.KeepAliveInterval = [TimeSpan]::FromSeconds(10)
  $ct = New-Object System.Threading.CancellationTokenSource
  $ct.CancelAfter($timeoutMs + 15000)
  $ws.ConnectAsync([Uri]$body.ws, $ct.Token).Wait($timeoutMs)

  $results = New-Object System.Collections.ArrayList
  $id = 0
  $prevNode = $null
  $rootNode = $null

  foreach ($cmd in $commands) {
    $id++
    $params = $cmd.params
    if ($params -is [System.Management.Automation.PSCustomObject]) {
      $copy = @{}
      foreach ($p in $params.PSObject.Properties) { $copy[$p.Name] = $p.Value }
      if ($copy.ContainsKey("nodeId")) {
        $marker = $copy["nodeId"]
        if ($marker -eq "@prev" -or $marker -eq "@root") {
          $resolved = $null
          if ($marker -eq "@prev") { $resolved = $prevNode } else { $resolved = $rootNode }
          if ($null -eq $resolved) {
            Write-Result @{ ok = $false; error = "CDP node macro $marker has no target (previous selector matched nothing)" }
            exit 0
          }
          $copy["nodeId"] = $resolved
        }
      }
      $params = $copy
    }

    $payload = @{ id = $id; method = [string]$cmd.method; params = $params } | ConvertTo-Json -Depth 20 -Compress
    $bytes = [System.Text.Encoding]::UTF8.GetBytes($payload)
    $seg = New-Object System.ArraySegment[byte] -ArgumentList @(,$bytes)
    $ws.SendAsync($seg, [System.Net.WebSockets.WebSocketMessageType]::Text, $true, $ct.Token).Wait($timeoutMs) | Out-Null

    $msg = $null
    while ($null -eq $msg) {
      $buffer = New-Object byte[] 1048576
      $sb = New-Object System.Text.StringBuilder
      do {
        $segIn = New-Object System.ArraySegment[byte] -ArgumentList @(,$buffer)
        $recv = $ws.ReceiveAsync($segIn, $ct.Token).Result
        if ($recv.MessageType -eq [System.Net.WebSockets.WebSocketMessageType]::Close) {
          Write-Result @{ ok = $false; error = "browser closed the debug connection" }
          exit 0
        }
        if ($recv.Count -gt 0) { [void]$sb.Append([System.Text.Encoding]::UTF8.GetString($buffer, 0, $recv.Count)) }
      } while (-not $recv.EndOfMessage)

      $text = $sb.ToString()
      if (-not $text) { continue }
      try { $candidate = $text | ConvertFrom-Json } catch { continue }
      if ($candidate.id -eq $id) { $msg = $candidate }
    }

    if ($msg.error) {
      Write-Result @{ ok = $false; error = "cdp error: $($msg.error.message)" }
      exit 0
    }
    $result = $msg.result
    if ($null -ne $result.exceptionDetails) {
      $detail = ""
      if ($result.exceptionDetails.text) { $detail = [string]$result.exceptionDetails.text }
      Write-Result @{ ok = $false; error = "page script error: $detail" }
      exit 0
    }

    if ($id -eq 1 -and $null -ne $result.root -and $null -ne $result.root.nodeId) { $rootNode = $result.root.nodeId }
    if ($null -ne $result.nodeId) { $prevNode = $result.nodeId }
    [void]$results.Add($result)
  }

  $value = $null
  if ($results.Count -eq 1) {
    $only = $results[0]
    if ($null -ne $only.result) {
      if ($only.result.value -ne $null) { $value = $only.result.value }
      elseif ($only.result.description -ne $null) { $value = [string]$only.result.description }
    } else {
      $value = $only
    }
  } else {
    $value = @($results)
  }

  Write-Result @{ ok = $true; value = $value }
  try { $ws.Dispose() } catch {}
  exit 0
}
catch {
  Write-Result @{ ok = $false; error = $_.Exception.Message }
  exit 0
}
