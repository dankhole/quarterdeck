param(
    [Parameter(Mandatory = $true)]
    [ValidateSet('read', 'write', 'delete')]
    [string] $Operation
)

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$vault = [Windows.Security.Credentials.PasswordVault, Windows.Security.Credentials, ContentType=WindowsRuntime]::new()
$resource = $env:QUARTERDECK_INTEGRATION_RESOURCE
$account = $env:QUARTERDECK_INTEGRATION_ACCOUNT

if ($Operation -eq 'write') {
    $secret = [Console]::In.ReadToEnd()
    if (-not $secret) { exit 1 }
    $credential = [Windows.Security.Credentials.PasswordCredential, Windows.Security.Credentials, ContentType=WindowsRuntime]::new($resource, $account, $secret)
    $vault.Add($credential)
    exit 0
}

try { $credential = $vault.Retrieve($resource, $account) }
catch {
    for ($exception = $_.Exception; $null -ne $exception; $exception = $exception.InnerException) {
        if ($exception.HResult -eq -2147023728) { exit 44 } # HRESULT_FROM_WIN32(ERROR_NOT_FOUND)
    }
    throw
}

if ($Operation -eq 'delete') {
    $vault.Remove($credential)
} else {
    $credential.RetrievePassword()
    [Console]::Out.Write($credential.Password)
}
exit 0
