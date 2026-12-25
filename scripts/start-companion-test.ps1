# Windows-only disposable mobile companion test. Run from a normal PowerShell session.
[CmdletBinding()]
param(
    [string] $PhoneOrigin,
    [string] $NgrokOrigin,
    [string] $ExistingRelayOrigin,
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

# Return the first content mismatch (or no output when current). A failed probe
# is not a mismatch: don't spend credits just because the host is unreachable.
function Find-PhoneDeployMismatch {
    $headers = Join-Path $logDir 'phone.headers'
    $download = Join-Path $logDir 'phone.asset'
    $expectedHeaders = ConvertFrom-StringData ((Get-Content -LiteralPath (Join-Path $dist '_headers') |
        Select-Object -Skip 1 | ForEach-Object { $_.Trim() -replace '^([^:]+): ', '$1=' }) -join "`n")
    foreach ($asset in @('index.html', 'mobile.css', 'mobile.js')) {
        $path = if ($asset -eq 'index.html') { '/' } else { "/$asset" }
        # Verify public GET responses, not a signed-in or redirected page.
        $code = & $curl --silent --show-error --max-time 15 --dump-header $headers --output $download --write-out '%{http_code}' "$PhoneOrigin$path"
        if ($LASTEXITCODE -ne 0 -or ($code -ne '200' -and $code -ne '404')) {
            throw "Could not check public $path (HTTP $code, curl exit $LASTEXITCODE)."
        }
        if ($code -eq '404') { return "Public $path is missing." }
        if (-not (Test-PhoneAsset (Join-Path $dist $asset) $download $NetlifySiteId)) {
            return "Public $path differs from the local build."
        }
        $responseHeaders = Get-Content -LiteralPath $headers
        foreach ($name in $expectedHeaders.Keys) {
            $values = @($responseHeaders | Where-Object { $_ -like "${name}:*" })
            if ($values.Count -ne 1) {
                return "Public $path must return exactly one $name header (got $($values.Count)). Check that the host applied _headers."
            }
            $value = ($values[0] -split ':', 2)[1].Trim()
            if (-not (Test-PhoneHeaderValue $name $value $expectedHeaders[$name])) {
                return "Public $path returned an unexpected $name value. Check that the host applied _headers."
            }
        }
    }
}

function Test-PublicHttpsOrigin {
    param([string] $Origin)
    $uri = $null
    return [uri]::TryCreate($Origin, [UriKind]::Absolute, [ref]$uri) -and
        $uri.Scheme -eq 'https' -and -not $uri.IsLoopback -and -not $uri.UserInfo -and
        $Origin -ceq $uri.GetLeftPart([UriPartial]::Authority)
}

function Wait-ForRelay {
    param([string] $Url, $Process, [string] $Name)
    for ($attempt = 0; $attempt -lt 30; $attempt++) {
        if ($null -ne $Process) { Assert-Running $Process $Name }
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
    $useExisting = $PSBoundParameters.ContainsKey('ExistingRelayOrigin')
    $useNgrok = $PSBoundParameters.ContainsKey('NgrokOrigin')
    if (-not $PSBoundParameters.ContainsKey('PhoneOrigin')) {
        $settingsPath = Join-Path $root 'docs\mobile-companion.local.json'
        if (-not (Test-Path -LiteralPath $settingsPath -PathType Leaf)) {
            throw 'Provide -PhoneOrigin or create docs/mobile-companion.local.json (see the mobile companion guide).'
        }
        try {
            $settings = Get-Content -LiteralPath $settingsPath -Encoding UTF8 -Raw | ConvertFrom-Json
            $PhoneOrigin = $settings.phoneOrigin
            if (-not $PSBoundParameters.ContainsKey('NetlifySiteId')) { $NetlifySiteId = [guid]$settings.netlifySiteId }
            if (-not $useExisting -and -not $useNgrok) {
                $NgrokOrigin = $settings.ngrokOrigin
                $useNgrok = $true
            }
        } catch {
            throw 'Invalid local companion settings. Check docs/mobile-companion.local.json.'
        }
    }
    if (-not (Test-PublicHttpsOrigin $PhoneOrigin)) {
        throw 'PhoneOrigin must be the public HTTPS origin, without a trailing slash, credentials, or path.'
    }
    if ($useExisting -and $useNgrok) { throw 'Use either -ExistingRelayOrigin or -NgrokOrigin, not both.' }
    if ($useExisting -and $PSBoundParameters.ContainsKey('Port')) { throw '-Port is only for a locally started relay.' }
    if ($useExisting -and ((-not (Test-PublicHttpsOrigin $ExistingRelayOrigin)) -or $ExistingRelayOrigin -ceq $PhoneOrigin)) {
        throw 'ExistingRelayOrigin must be a separate public HTTPS origin, without a trailing slash, credentials, or path.'
    }
    if ($useNgrok -and ((-not (Test-PublicHttpsOrigin $NgrokOrigin)) -or $NgrokOrigin -ceq $PhoneOrigin)) {
        throw 'NgrokOrigin must be a separate public HTTPS origin, without a trailing slash, credentials, or path.'
    }
    if ($Deploy -and $NetlifySiteId -eq [guid]::Empty) { throw '-Deploy requires the existing Netlify site ID.' }
    $requiredFiles = @('scripts\build-hosted-companion.mjs')
    if (-not $useExisting) { $requiredFiles += @('relay\start.js', 'relay\package-lock.json') }
    foreach ($file in $requiredFiles) {
        if (-not (Test-Path -LiteralPath (Join-Path $root $file) -PathType Leaf)) {
            throw "Missing $file. Run the script from the mobile companion checkout."
        }
    }
    $node = (Get-Command node.exe -ErrorAction Stop).Source
    $npm = (Get-Command npm.cmd -ErrorAction Stop).Source
    if ($useNgrok) { $ngrok = (Get-Command ngrok.exe -ErrorAction Stop).Source }
    elseif (-not $useExisting) { $cloudflared = (Get-Command cloudflared.exe -ErrorAction Stop).Source }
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

    $logDir = Join-Path ([IO.Path]::GetTempPath()) ('quarterdeck-companion-' + [guid]::NewGuid())
    $null = New-Item -ItemType Directory -Path $logDir
    if ($useExisting) {
        $relayOrigin = $ExistingRelayOrigin
        Wait-ForRelay $relayOrigin $null 'Existing public relay'
    } else {
        $listeners = [Net.NetworkInformation.IPGlobalProperties]::GetIPGlobalProperties().GetActiveTcpListeners()
        if ($listeners | Where-Object Port -eq $Port) {
            throw "TCP port $Port is already in use. Stop the old relay yourself or pass a different -Port."
        }
        Push-Location $relayDir
        try { Invoke-Checked $npm @('ci', '--omit=dev', '--ignore-scripts') } finally { Pop-Location }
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

        if ($useNgrok) {
            # The agent uses its own saved credential. Never pass or print a token.
            $relayOrigin = $NgrokOrigin
            $tunnel = Start-Process $ngrok -ArgumentList @('http', $localUrl, '--url', $relayOrigin, '--inspect=false') `
                -NoNewWindow -PassThru -RedirectStandardOutput (Join-Path $logDir 'ngrok.out') `
                -RedirectStandardError (Join-Path $logDir 'ngrok.err')
            Wait-ForRelay $relayOrigin $tunnel 'ngrok relay tunnel'
        } else {
            # A Quick Tunnel may register but never become reachable. Retry once before publishing its URL.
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
        }
    }
    if ($relayOrigin -ceq $PhoneOrigin) { throw 'The relay and phone page must use different origins.' }
    Write-Host "Relay reachable at $relayOrigin (empty HTTP 404 is expected)."

    $env:QUARTERDECK_RELAY_ORIGIN = $relayOrigin
    Push-Location $root
    try {
        Invoke-Checked $npm @('run', 'build:companion:hosted')
    } finally { Pop-Location }

    $mismatch = Find-PhoneDeployMismatch
    if (-not $mismatch) {
        Write-Host 'Public assets and headers already match; skipping deployment.'
    } else {
        Write-Host $mismatch
        if ($Deploy) {
            # Run from the generated directory, not the source tree or an existing linked Netlify project.
            Push-Location $dist
            try { Invoke-Checked $netlify @('deploy', '--prod', '--no-build', '--site', $NetlifySiteId.ToString(), '--dir', '.') }
            finally { Pop-Location }
        } elseif ($VerifyOnly) {
            throw 'Phone site does not match. Nothing was published; pass -Deploy only if publishing is intended.'
        } else {
            Write-Host "Upload only $dist to the existing site at $PhoneOrigin."
            $null = Read-Host 'Press Enter after the upload is live, or Ctrl+C to stop'
        }
        $mismatch = Find-PhoneDeployMismatch
        if ($mismatch) { throw "$mismatch Verify the deploy and disable script injection or asset rewriting." }
    }
    if (-not $useExisting) { Wait-ForRelay $localUrl $relay 'Local relay' }
    Wait-ForRelay $relayOrigin $tunnel 'Public relay endpoint'

    if ($VerifyOnly) {
        Write-Host 'Verified. Windows user settings unchanged.'
        return
    }

    $oldPhone = [Environment]::GetEnvironmentVariable('QUARTERDECK_PHONE_ORIGIN', 'User')
    $oldRelay = [Environment]::GetEnvironmentVariable('QUARTERDECK_RELAY_ORIGIN', 'User')
    if ($oldPhone -ceq $PhoneOrigin -and $oldRelay -ceq $relayOrigin) {
        Write-Host 'Verified. Desktop URLs are unchanged. No restart needed if Quarterdeck is already using them.'
    } else {
        try {
            [Environment]::SetEnvironmentVariable('QUARTERDECK_PHONE_ORIGIN', $PhoneOrigin, 'User')
            [Environment]::SetEnvironmentVariable('QUARTERDECK_RELAY_ORIGIN', $relayOrigin, 'User')
        } catch {
            [Environment]::SetEnvironmentVariable('QUARTERDECK_PHONE_ORIGIN', $oldPhone, 'User')
            [Environment]::SetEnvironmentVariable('QUARTERDECK_RELAY_ORIGIN', $oldRelay, 'User')
            throw
        }
        Write-Host 'Verified. Desktop URLs updated. Fully quit and reopen the feature build to pick them up.'
    }
    if ($useExisting) { return }
    Write-Host 'Keep this window open while pairing. Ctrl+C stops the relay and tunnel launched by this run; user settings remain.'
    while ($true) {
        Assert-Running $relay 'Local relay'
        Assert-Running $tunnel 'Relay tunnel'
        Start-Sleep -Seconds 2
    }
} finally {
    foreach ($child in @($tunnel, $relay)) {
        if ($null -ne $child -and -not $child.HasExited) { Stop-Process -InputObject $child -ErrorAction SilentlyContinue }
    }
    $env:QUARTERDECK_RELAY_ORIGIN = $oldProcessOrigin
    if ($locked) { $mutex.ReleaseMutex() }
    $mutex.Dispose()
    if ($logDir) { Write-Host "Test logs: $logDir" }
}
