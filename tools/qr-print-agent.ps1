param(
  [string]$ServerUrl = $env:QR_PRINT_SERVER_URL,
  [string]$PrinterName = $env:QR_PRINT_PRINTER
)

$ErrorActionPreference = 'Stop'
$bridgeToken = $env:QR_PRINT_BRIDGE_TOKEN

if ([string]::IsNullOrWhiteSpace($ServerUrl)) { throw 'Set QR_PRINT_SERVER_URL first.' }
if ([string]::IsNullOrWhiteSpace($bridgeToken)) { throw 'Set QR_PRINT_BRIDGE_TOKEN first.' }

$serverUri = [Uri]$ServerUrl
if ($serverUri.Scheme -ne 'https' -and $serverUri.Host -notin @('localhost', '127.0.0.1')) {
  throw 'The print bridge requires HTTPS except when using localhost.'
}

Add-Type -AssemblyName System.Drawing
Add-Type -AssemblyName System.Net.Http

$serverBase = $ServerUrl.TrimEnd('/')
$client = [System.Net.Http.HttpClient]::new()
$client.Timeout = [TimeSpan]::FromSeconds(30)
$client.DefaultRequestHeaders.Authorization = [System.Net.Http.Headers.AuthenticationHeaderValue]::new('Bearer', $bridgeToken)

$stateDirectory = Join-Path $env:LOCALAPPDATA 'AFDHub\PrintBridge'
[System.IO.Directory]::CreateDirectory($stateDirectory) | Out-Null
$printedJobsFile = Join-Path $stateDirectory 'printed-jobs.json'
$printedJobIds = [System.Collections.Generic.HashSet[string]]::new([System.StringComparer]::OrdinalIgnoreCase)
if (Test-Path $printedJobsFile) {
  try {
    foreach ($jobId in (Get-Content $printedJobsFile -Raw | ConvertFrom-Json)) {
      [void]$printedJobIds.Add([string]$jobId)
    }
  } catch {
    Write-Warning "Could not read local print history: $($_.Exception.Message)"
  }
}

function Save-PrintedJobIds {
  $recentIds = @($printedJobIds | Select-Object -Last 500)
  $recentIds | ConvertTo-Json | Set-Content -Path $printedJobsFile -Encoding UTF8
}

function Send-JobCompletion {
  param(
    [string]$JobId,
    [bool]$Success,
    [string]$ErrorMessage = ''
  )

  $payload = @{ success = $Success; error = $ErrorMessage } | ConvertTo-Json -Compress
  $content = [System.Net.Http.StringContent]::new($payload, [System.Text.Encoding]::UTF8, 'application/json')
  $response = $client.PostAsync("$serverBase/api/print-bridge/jobs/$JobId/complete", $content).GetAwaiter().GetResult()
  try {
    if (-not $response.IsSuccessStatusCode) {
      throw "Server rejected completion for $JobId with HTTP $([int]$response.StatusCode)."
    }
  } finally {
    $response.Dispose()
    $content.Dispose()
  }
}

function Print-ScannedText {
  param([string]$Text)

  $document = [System.Drawing.Printing.PrintDocument]::new()
  if (-not [string]::IsNullOrWhiteSpace($PrinterName)) {
    $document.PrinterSettings.PrinterName = $PrinterName
  }
  if (-not $document.PrinterSettings.IsValid) {
    $document.Dispose()
    throw 'The selected Windows printer is not available.'
  }

  $document.DocumentName = 'QR Scan Print'
  $printText = $Text
  $handler = {
    param($sender, $eventArgs)

    $graphics = $eventArgs.Graphics
    $blueBrush = [System.Drawing.Brushes]::RoyalBlue
    $blackBrush = [System.Drawing.Brushes]::Black
    $headingFont = [System.Drawing.Font]::new('Arial', 16, [System.Drawing.FontStyle]::Bold)
    $bodyFont = [System.Drawing.Font]::new('Arial', 11, [System.Drawing.FontStyle]::Regular)
    $heading = 'QR Scan & Print'
    $graphics.DrawString($heading, $headingFont, $blueBrush, [single]$eventArgs.MarginBounds.Left, [single]$eventArgs.MarginBounds.Top)
    $contentBounds = [System.Drawing.RectangleF]::new(
      [single]$eventArgs.MarginBounds.Left,
      [single]($eventArgs.MarginBounds.Top + 38),
      [single]$eventArgs.MarginBounds.Width,
      [single]($eventArgs.MarginBounds.Height - 38)
    )
    $graphics.DrawString($printText, $bodyFont, $blackBrush, $contentBounds)
    $headingFont.Dispose()
    $bodyFont.Dispose()
    $eventArgs.HasMorePages = $false
  }.GetNewClosure()

  try {
    $document.add_PrintPage([System.Drawing.Printing.PrintPageEventHandler]$handler)
    $document.Print()
  } finally {
    $document.remove_PrintPage([System.Drawing.Printing.PrintPageEventHandler]$handler)
    $document.Dispose()
  }
}

Write-Host "QR print bridge connected to $serverBase" -ForegroundColor Green
if (-not [string]::IsNullOrWhiteSpace($PrinterName)) {
  Write-Host "Printer: $PrinterName"
} else {
  Write-Host 'Printer: Windows default printer'
}
Write-Host 'Keep this window open. Press Ctrl+C to stop the bridge.'

try {
  while ($true) {
    $job = $null
    try {
      $response = $client.GetAsync("$serverBase/api/print-bridge/jobs/next").GetAwaiter().GetResult()
      if ($response.StatusCode -eq [System.Net.HttpStatusCode]::NoContent) {
        $response.Dispose()
        Start-Sleep -Seconds 2
        continue
      }
      if (-not $response.IsSuccessStatusCode) {
        $statusCode = [int]$response.StatusCode
        $errorBody = $response.Content.ReadAsStringAsync().GetAwaiter().GetResult()
        $response.Dispose()
        throw "Queue request failed with HTTP ${statusCode}: $errorBody"
      }
      $payloadText = $response.Content.ReadAsStringAsync().GetAwaiter().GetResult()
      $response.Dispose()
      $job = ($payloadText | ConvertFrom-Json).job
      if (-not $job.id) { Start-Sleep -Seconds 2; continue }

      if ($printedJobIds.Contains([string]$job.id)) {
        try {
          Send-JobCompletion -JobId $job.id -Success $true
        } catch {
          Write-Warning "Could not acknowledge previously printed job $($job.id): $($_.Exception.Message)"
        }
        continue
      }

      $printSucceeded = $false
      $printError = ''
      try {
        Print-ScannedText -Text ([string]$job.text)
        $printSucceeded = $true
        [void]$printedJobIds.Add([string]$job.id)
      } catch {
        $printError = $_.Exception.Message
      }

      if ($printSucceeded) {
        try { Save-PrintedJobIds }
        catch { Write-Warning "Could not save local print history for $($job.id): $($_.Exception.Message)" }
      }
      try {
        Send-JobCompletion -JobId $job.id -Success $printSucceeded -ErrorMessage $printError
        if ($printSucceeded) { Write-Host "Printed job $($job.id)" -ForegroundColor Green }
        else { Write-Warning "Print failed for $($job.id): $printError" }
      } catch {
        Write-Warning "Could not report completion for $($job.id): $($_.Exception.Message)"
      }
    } catch {
      Write-Warning $_.Exception.Message
      Start-Sleep -Seconds 5
    }
  }
} finally {
  $client.Dispose()
}
