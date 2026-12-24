# Windows-only disposable mobile companion test. Run from a normal PowerShell session.
[CmdletBinding()]
param(
    [Parameter(Mandatory)] [string] $PhoneOrigin,
    [ValidateRange(1024, 65535)] [int] $Port = 8080,
    [switch] $Deploy,
    [guid] $NetlifySiteId = [guid]::Empty,
    [switch] $VerifyOnly
)

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$dist = Join-Path $root 'hosted-companion\dist'
$relayDir = Join-Path $root 'relay'
$relay = $null
$tunnel = $null
$logDir = $null
$locked = $false
$mutex = [Threading.Mutex]::new($false, 'Local\QuarterdeckCompanionTest')
$oldProcessOrigin = $env:QUARTERDECK_RELAY_ORIGIN

function Invoke-Checked {
    param([string] $Program, [string[]] $Arguments)
    & $Program @Arguments
    if ($LASTEXITCODE -ne 0) { throw "$Program exited with code $LASTEXITCODE." }
}

function Assert-Running {
    param($Process, [string] $Name)
    if ($Process.HasExited) { throw "$Name exited. See logs in $logDir." }
}

function Test-PhoneAsset {
    param([string] $ExpectedPath, [string] $DownloadedPath, [guid] $SiteId)
    if ((Get-FileHash -LiteralPath $DownloadedPath).Hash -eq (Get-FileHash -LiteralPath $ExpectedPath).Hash) {
        return $true
    }
    if ($SiteId -eq [guid]::Empty -or (Split-Path -Leaf $ExpectedPath) -cne 'index.html') { return $false }

    # Latin-1 maps bytes one-to-one, so this comparison does not normalize any other HTML bytes.
    $encoding = [Text.Encoding]::GetEncoding(28591)
    $expected = $encoding.GetString([IO.File]::ReadAllBytes($ExpectedPath))
    $actual = $encoding.GetString([IO.File]::ReadAllBytes($DownloadedPath))
    $prefix = '<!doctype html>' + "`n" + '<html lang="en"><head><meta charset="utf-8">'
    if (-not $expected.StartsWith($prefix, [StringComparison]::Ordinal)) { return $false }
    $comment = "`n<!-- This site is hosted on Netlify. Anyone can build and deploy a site" +
        "`n     like this one for free: https://netlify.new/?utm_campaign=loops&utm_source=ai-legible&utm_medium=owned&utm_content=comment&utm_id=$SiteId" +
        "`n     Netlify hosting facts for this site: static/SSR served via Netlify Edge. -->"
    return [string]::Equals($actual, $expected.Insert($prefix.Length, $comment), [StringComparison]::Ordinal)
}

function Test-PhoneHeaderValue {
    param([string] $Name, [string] $Actual, [string] $Expected)
    if ($Actual -ceq $Expected) { return $true }
    # Netlify can add these directives at the edge. Keep the generated one-year max-age unchanged.
    return $Name -ieq 'Strict-Transport-Security' -and $Expected -ceq 'max-age=31536000' -and
        $Actual -ieq 'max-age=31536000; includeSubDomains; preload'
}

function Wait-ForRelay {
    param([string] $Url, $Process, [string] $Name)
    for ($attempt = 0; $attempt -lt 30; $attempt++) {
        Assert-Running $Process $Name
        $result = & $curl --silent --max-time 3 --output NUL --write-out '%{http_code} %{size_download}' $Url
        $curlExit = $LASTEXITCODE
        if ($curlExit -eq 0 -and $result -eq '404 0') { return }
        Start-Sleep -Seconds 1
    }
    throw "$Name did not return the expected empty HTTP 404 (last probe: curl exit $curlExit, HTTP status and bytes '$result'). See logs in $logDir."
}

function Get-QuickTunnelOrigin {
    param($Process, [string] $StandardOut, [string] $StandardError)
    for ($attempt = 0; $attempt -lt 60; $attempt++) {
        Assert-Running $Process 'Cloudflare tunnel'
        $logs = (Get-Content -LiteralPath @($StandardOut, $StandardError) -ErrorAction SilentlyContinue) -join "`n"
        if ($logs -match 'https://[a-z0-9-]+\.trycloudflare\.com(?=\s|$)') { return $Matches[0] }
        Start-Sleep -Seconds 1
    }
    throw "No Quick Tunnel URL was printed. See logs in $logDir."
}

try {
    # Preflight: don't change settings, publish, or start services here.
    if ($env:OS -ne 'Windows_NT') { throw 'This test script is for Windows.' }
    $phone = [uri]$PhoneOrigin
    if (-not $phone.IsAbsoluteUri -or $phone.Scheme -ne 'https' -or $phone.IsLoopback -or
        $PhoneOrigin -cne $phone.GetLeftPart([UriPartial]::Authority) -or $phone.UserInfo) {
        throw 'PhoneOrigin must be the public HTTPS origin, without a trailing slash, credentials, or path.'
    }
    if ($Deploy -and $NetlifySiteId -eq [guid]::Empty) { throw '-Deploy requires the existing Netlify site ID.' }
    foreach ($file in @('scripts\build-hosted-companion.mjs', 'relay\start.js', 'relay\package-lock.json')) {
        if (-not (Test-Path -LiteralPath (Join-Path $root $file) -PathType Leaf)) {
            throw "Missing $file. Run the script from the mobile companion checkout."
        }
    }
    $node = (Get-Command node.exe -ErrorAction Stop).Source
    $npm = (Get-Command npm.cmd -ErrorAction Stop).Source
    $cloudflared = (Get-Command cloudflared.exe -ErrorAction Stop).Source
    $curl = (Get-Command curl.exe -ErrorAction Stop).Source
    $nodeVersion = & $node --version
    if ($LASTEXITCODE -ne 0 -or $nodeVersion -notmatch '^v(\d+)\.' -or [int]$Matches[1] -lt 22) {
        throw "Node 22 or newer is required. Detected: $nodeVersion"
    }
    if (-not (Test-Path -LiteralPath (Join-Path $root 'node_modules\esbuild\package.json'))) {
        throw 'Install the checkout dependencies first with npm run bootstrap.'
    }
    if ($Deploy) {
        $netlify = (Get-Command netlify.cmd -ErrorAction Stop).Source
        # Read the explicit site with the active credentials; don't trust a linked project or current directory.
        $siteArgs = @{ site_id = $NetlifySiteId.ToString() } | ConvertTo-Json -Compress
        # Windows PowerShell and .cmd shims use legacy native argument quoting.
        $siteArgs = $siteArgs.Replace('"', '\"')
        $site = Invoke-Checked $netlify @('api', 'getSite', '--data', $siteArgs) | Out-String | ConvertFrom-Json
        if ($site.id -ne $NetlifySiteId.ToString() -or ([string]$site.ssl_url).TrimEnd('/') -cne $PhoneOrigin) {
            throw 'The Netlify site ID does not match PhoneOrigin. Nothing was deployed.'
        }
    }
    try { $locked = $mutex.WaitOne(0) } catch [Threading.AbandonedMutexException] { $locked = $true }
    if (-not $locked) { throw 'Another companion test script is already running in this Windows session.' }
    $listeners = [Net.NetworkInformation.IPGlobalProperties]::GetIPGlobalProperties().GetActiveTcpListeners()
    if ($listeners | Where-Object Port -eq $Port) {
        throw "TCP port $Port is already in use. Stop the old relay yourself or pass a different -Port."
    }
    if (Get-Process -Name Quarterdeck -ErrorAction SilentlyContinue) {
        Write-Warning 'Quarterdeck is open. Fully quit and reopen it after setup to pick up the new URL.'
    }

    Push-Location $relayDir
    try { Invoke-Checked $npm @('ci', '--omit=dev', '--ignore-scripts') } finally { Pop-Location }
    $logDir = Join-Path ([IO.Path]::GetTempPath()) ('quarterdeck-companion-' + [guid]::NewGuid())
    $null = New-Item -ItemType Directory -Path $logDir
    $localUrl = "http://127.0.0.1:$Port"
    # Scope the relay's environment to its child process, not the shell or Windows user settings.
    $oldRelayEnv = @{}
    $relayEnv = @{ HOST = '127.0.0.1'; PORT = "$Port"; PHONE_ORIGIN = $PhoneOrigin }
    try {
        foreach ($name in $relayEnv.Keys) {
            $oldRelayEnv[$name] = [Environment]::GetEnvironmentVariable($name, 'Process')
            [Environment]::SetEnvironmentVariable($name, $relayEnv[$name], 'Process')
        }
        $relay = Start-Process $node -ArgumentList 'start.js' -WorkingDirectory $relayDir -NoNewWindow -PassThru `
            -RedirectStandardOutput (Join-Path $logDir 'relay.out') -RedirectStandardError (Join-Path $logDir 'relay.err')
    } finally {
        foreach ($name in $oldRelayEnv.Keys) { [Environment]::SetEnvironmentVariable($name, $oldRelayEnv[$name], 'Process') }
    }
    Wait-ForRelay $localUrl $relay 'Local relay'

    # A Quick Tunnel may register but never become reachable. Retry once, only before publishing its URL.
    for ($tunnelAttempt = 1; $tunnelAttempt -le 2; $tunnelAttempt++) {
        $tunnelOut = Join-Path $logDir "tunnel-$tunnelAttempt.out"
        $tunnelErr = Join-Path $logDir "tunnel-$tunnelAttempt.err"
        $tunnel = Start-Process $cloudflared -ArgumentList @('tunnel', '--url', $localUrl) -NoNewWindow -PassThru `
            -RedirectStandardOutput $tunnelOut -RedirectStandardError $tunnelErr
        try {
            $relayOrigin = Get-QuickTunnelOrigin $tunnel $tunnelOut $tunnelErr
            Wait-ForRelay $relayOrigin $tunnel 'Public relay tunnel'
            break
        } catch {
            if ($tunnelAttempt -eq 2) { throw }
            Write-Warning "$($_.Exception.Message) Starting one fresh Quick Tunnel before deployment."
            if (-not $tunnel.HasExited) {
                Stop-Process -InputObject $tunnel -ErrorAction SilentlyContinue
                if (-not $tunnel.WaitForExit(5000)) { throw 'Could not stop the first Quick Tunnel; retry aborted.' }
            }
            Wait-ForRelay $localUrl $relay 'Local relay'
        }
    }
    if ($relayOrigin -ceq $PhoneOrigin) { throw 'The relay and phone page must use different origins.' }
    Write-Host "Relay reachable at $relayOrigin (empty HTTP 404 is expected)."

    $env:QUARTERDECK_RELAY_ORIGIN = $relayOrigin
    Push-Location $root
    try {
        Invoke-Checked $npm @('run', 'build:companion:hosted')
        if ($Deploy) {
            # Run from the generated directory, not the source tree or an existing linked Netlify project.
            Push-Location $dist
            try { Invoke-Checked $netlify @('deploy', '--prod', '--no-build', '--site', $NetlifySiteId.ToString(), '--dir', '.') }
            finally { Pop-Location }
        } else {
            Write-Host "Upload only $dist to the existing site at $PhoneOrigin."
            $null = Read-Host 'Press Enter after the upload is live, or Ctrl+C to stop'
        }
    } finally { Pop-Location }

    # Verify a public GET, not the signed-in Netlify preview. Do not follow redirects.
    $headers = Join-Path $logDir 'phone.headers'
    $download = Join-Path $logDir 'phone.asset'
    $expectedHeaders = ConvertFrom-StringData ((Get-Content -LiteralPath (Join-Path $dist '_headers') |
        Select-Object -Skip 1 | ForEach-Object { $_.Trim() -replace '^([^:]+): ', '$1=' }) -join "`n")
    foreach ($asset in @('index.html', 'mobile.css', 'mobile.js')) {
        $path = if ($asset -eq 'index.html') { '/' } else { "/$asset" }
        $code = & $curl --silent --show-error --max-time 15 --dump-header $headers --output $download --write-out '%{http_code}' "$PhoneOrigin$path"
        if ($LASTEXITCODE -ne 0 -or $code -ne '200') { throw "Phone site must serve $path publicly (got HTTP $code)." }
        if (-not (Test-PhoneAsset (Join-Path $dist $asset) $download $NetlifySiteId)) {
            throw "Public $path differs from the local build. Verify the deploy and disable script injection or asset rewriting."
        }
        $responseHeaders = Get-Content -LiteralPath $headers
        foreach ($name in $expectedHeaders.Keys) {
            $values = @($responseHeaders | Where-Object { $_ -like "${name}:*" })
            if ($values.Count -ne 1) {
                throw "Public $path must return exactly one $name header (got $($values.Count)). Check that the host applied _headers."
            }
            $value = ($values[0] -split ':', 2)[1].Trim()
            if (-not (Test-PhoneHeaderValue $name $value $expectedHeaders[$name])) {
                throw "Public $path returned an unexpected $name value. Check that the host applied _headers."
            }
        }
    }
    Wait-ForRelay $localUrl $relay 'Local relay'
    Wait-ForRelay $relayOrigin $tunnel 'Public relay tunnel'

    if ($VerifyOnly) {
        Write-Host 'Verified. Verify-only run: stopping test processes without changing Windows user settings.'
        return
    }

    $oldPhone = [Environment]::GetEnvironmentVariable('QUARTERDECK_PHONE_ORIGIN', 'User')
    $oldRelay = [Environment]::GetEnvironmentVariable('QUARTERDECK_RELAY_ORIGIN', 'User')
    try {
        [Environment]::SetEnvironmentVariable('QUARTERDECK_PHONE_ORIGIN', $PhoneOrigin, 'User')
        [Environment]::SetEnvironmentVariable('QUARTERDECK_RELAY_ORIGIN', $relayOrigin, 'User')
    } catch {
        [Environment]::SetEnvironmentVariable('QUARTERDECK_PHONE_ORIGIN', $oldPhone, 'User')
        [Environment]::SetEnvironmentVariable('QUARTERDECK_RELAY_ORIGIN', $oldRelay, 'User')
        throw
    }
    Write-Host 'Verified. Windows user settings updated. Fully quit and reopen the feature build from your usual shortcut.'
    Write-Host 'Keep this window open while pairing. Ctrl+C stops only this run’s relay and tunnel; user settings remain.'
    while ($true) {
        Assert-Running $relay 'Local relay'
        Assert-Running $tunnel 'Cloudflare tunnel'
        Start-Sleep -Seconds 2
    }
} finally {
    foreach ($child in @($tunnel, $relay)) {
        if ($null -ne $child -and -not $child.HasExited) { Stop-Process -InputObject $child -ErrorAction SilentlyContinue }
    }
    $env:QUARTERDECK_RELAY_ORIGIN = $oldProcessOrigin
    if ($locked) { $mutex.ReleaseMutex() }
    $mutex.Dispose()
    if ($logDir) { Write-Host "Test processes stopped. Logs: $logDir" }
}
