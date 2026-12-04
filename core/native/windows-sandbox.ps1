$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'

try {
    [Console]::InputEncoding = [Text.UTF8Encoding]::new($false, $true)
    [Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
    $request = [Console]::In.ReadToEnd() | ConvertFrom-Json
    if ($request.executable -isnot [string] -or $request.workDir -isnot [string] -or
        $request.runtimeDir -isnot [string] -or $request.scratchDir -isnot [string] -or
        $request.timeoutMs -isnot [int] -or $request.args -isnot [array] -or
        ($null -ne $request.cancelFile -and $request.cancelFile -isnot [string]) -or
        ($null -ne $request.skill -and $request.skill -isnot [bool])) {
        throw 'Invalid request.'
    }
    foreach ($argument in $request.args) {
        if ($argument -isnot [string]) { throw 'Invalid argument.' }
    }
    $startupInputs = $null
    if ($null -ne $request.PSObject.Properties['startupInputs']) {
        if ($request.startupInputs -isnot [array]) { throw 'Invalid startup inputs.' }
        foreach ($line in $request.startupInputs) {
            if ($line -isnot [string]) { throw 'Invalid startup input line.' }
        }
        $startupInputs = [string[]] $request.startupInputs
    }

    Add-Type -Path (Join-Path $PSScriptRoot 'WindowsSandbox.cs')
    $result = [MyIp.WindowsSandbox]::Run(
        $request.executable, [string[]] $request.args, $request.workDir,
        $request.runtimeDir, $request.scratchDir, $request.cancelFile, $request.timeoutMs, $startupInputs, ($request.skill -eq $true)
    )
    $response = @{
        backend = 'windows-appcontainer'
        exitCode = $result.ExitCode
        stdout = $result.Stdout
        stderr = $result.Stderr
        timedOut = $result.TimedOut
        cancelled = $result.Cancelled
        startupReady = $result.StartupReady
        startupExchanged = $result.StartupExchanged
    }
    [Console]::Out.WriteLine(($response | ConvertTo-Json -Compress))
} catch {
    $failure = $_.Exception.GetBaseException()
    if ($failure.GetType().FullName -eq 'MyIp.WindowsSandboxFailure') {
        [Console]::Error.WriteLine($failure.Message)
    } else {
        [Console]::Error.WriteLine('Windows AppContainer helper could not process the request.')
    }
    exit 1
}
