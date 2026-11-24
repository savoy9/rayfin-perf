#Requires -Version 7.4
[CmdletBinding()]
param(
    [Parameter(Mandatory)]
    [string] $OutputDirectory,
    [ValidatePattern('\A[a-fA-F0-9]{64}\z')]
    [string] $ExpectedSha256,
    [switch] $HostedPublic
)

$ErrorActionPreference = 'Stop'
$repo = (Resolve-Path (Join-Path $PSScriptRoot '..\..')).Path
$output = [IO.Path]::GetFullPath($OutputDirectory)

function Test-InCheckout([string] $Path) {
    $root = [IO.Path]::TrimEndingDirectorySeparator($repo)
    $comparison = if ($IsWindows) { [StringComparison]::OrdinalIgnoreCase } else { [StringComparison]::Ordinal }
    return [string]::Equals([IO.Path]::TrimEndingDirectorySeparator($Path), $root, $comparison) -or
        $Path.StartsWith("$root$([IO.Path]::DirectorySeparatorChar)", $comparison)
}

if ((Test-InCheckout $output) -or (Test-Path -LiteralPath $output)) {
    [Console]::Error.WriteLine('Use a new evidence directory outside the checkout.')
    exit 1
}
[void] [IO.Directory]::CreateDirectory($output)

$result = [ordered] @{
    schemaVersion = 1
    status = 'failed'
    stage = 'preflight'
    reason = $null
    commit = $null
    artifact = $null
    tools = [ordered] @{}
    commands = [ordered] @{}
    acceptance = $null
}
$childEnv = @{
    CI = 'true'
    GIT_TERMINAL_PROMPT = '0'
    NODE_OPTIONS = $null
    NODE_PATH = $null
    npm_config_node_options = $null
    npm_config_audit = 'false'
    npm_config_fund = 'false'
    npm_config_fetch_retries = '1'
    npm_config_logs_max = '0'
    npm_config_offline = 'false'
    npm_config_script_shell = $null
}

function Invoke-GateCommand(
    [string] $Name, [string] $Executable, [string[]] $ArgumentList, [string] $WorkingDirectory, [int] $TimeoutSeconds
) {
    $info = [Diagnostics.ProcessStartInfo]::new($Executable)
    $info.WorkingDirectory = $WorkingDirectory
    $info.UseShellExecute = $false
    $info.RedirectStandardOutput = $true
    $info.RedirectStandardError = $true
    $info.RedirectStandardInput = $true
    foreach ($arg in $ArgumentList) { $info.ArgumentList.Add($arg) }
    foreach ($key in $childEnv.Keys) {
        if ($null -eq $childEnv[$key]) { [void] $info.Environment.Remove($key) }
        else { $info.Environment[$key] = $childEnv[$key] }
    }
    $process = [Diagnostics.Process]::new()
    $process.StartInfo = $info
    try {
        $timer = [Diagnostics.Stopwatch]::StartNew()
        [void] $process.Start()
        $process.StandardInput.Close()
        $stdout = $process.StandardOutput.ReadToEndAsync()
        $stderr = $process.StandardError.ReadToEndAsync()
        $finished = $process.WaitForExit($TimeoutSeconds * 1000)
        if (-not $finished) {
            if (-not $process.HasExited) { $process.Kill($true) }
            [void] $process.WaitForExit(5000)
        }
        $command = [ordered] @{
            exitCode = if ($finished) { $process.ExitCode } else { $null }
            timedOut = -not $finished
            elapsedMs = $timer.ElapsedMilliseconds
        }
        $result.commands[$Name] = $command
        if (-not $finished) { throw "$Name-timeout" }
        $remaining = [Math]::Max(1, $TimeoutSeconds * 1000 - $timer.ElapsedMilliseconds)
        if (-not [Threading.Tasks.Task]::WaitAll(@($stdout, $stderr), [int] $remaining)) {
            $command.timedOut = $true
            throw "$Name-timeout"
        }
        # npm and Node errors can embed registry URLs, config, or local paths. Never publish raw streams.
        if ($command.exitCode -ne 0) {
            $errorCode = [regex]::Match($stderr.Result,
                '(?m)^npm (?:error|ERR!) code (E401|E403|E404|EINTEGRITY|ENOTFOUND|ECONNREFUSED|ECONNRESET|ETIMEDOUT|ERESOLVE|EUSAGE|EBADENGINE)\r?$')
            if ($errorCode.Success) { $command.npmCode = $errorCode.Groups[1].Value }
        }
        return $stdout.Result
    }
    finally { $process.Dispose() }
}

function Confirm-Command([string] $Name) {
    if ($result.commands[$Name].exitCode -ne 0) { throw "$Name-failed" }
}

function Get-Sha256([string] $File) {
    return (Get-FileHash -LiteralPath $File -Algorithm SHA256).Hash.ToLowerInvariant()
}

$scratch = $null
$archive = $null
try {
    if (-not ($IsWindows -or $IsLinux)) { throw 'windows-or-linux-required' }
    $result.tools.os = if ($IsWindows) { 'windows' } else { 'linux' }
    if ($HostedPublic -and -not ($IsLinux -and $env:GITHUB_ACTIONS -ceq 'true' -and
        $env:RUNNER_ENVIRONMENT -ceq 'github-hosted' -and $env:RUNNER_OS -ceq 'Linux')) {
        throw 'public-registry-requires-hosted-linux'
    }
    $git = (Get-Command $(if ($IsWindows) { 'git.exe' } else { 'git' }) -CommandType Application -ErrorAction Ignore | Select-Object -First 1).Source
    $node = (Get-Command $(if ($IsWindows) { 'node.exe' } else { 'node' }) -CommandType Application -ErrorAction Ignore | Select-Object -First 1).Source
    $npmCmd = (Get-Command $(if ($IsWindows) { 'npm.cmd' } else { 'npm' }) -CommandType Application -ErrorAction Ignore | Select-Object -First 1).Source
    if (-not $git) { throw 'git-missing' }
    $commit = (Invoke-GateCommand 'git-revision' $git @('rev-parse', '--verify', 'HEAD^{commit}') $repo 15).Trim()
    Confirm-Command 'git-revision'
    if ($commit -cnotmatch '\A[0-9a-f]{40}\z') { throw 'invalid-git-revision' }
    $result.commit = $commit
    if (-not $node) { throw 'node-missing' }
    if (-not $npmCmd) { throw 'npm-missing' }
    $npm = if ($IsWindows) { Join-Path (Split-Path $npmCmd) 'node_modules\npm\bin\npm-cli.js' }
    else {
        $launcher = Get-Item -LiteralPath $npmCmd
        $target = $launcher.ResolveLinkTarget($true)
        if ($target) { $target.FullName } else { $launcher.FullName }
    }
    if (-not $npm) { throw 'npm-missing' }
    if (-not (Test-Path -LiteralPath $npm -PathType Leaf)) { throw 'npm-missing' }
    $edge = @($env:LOCALAPPDATA, $env:ProgramFiles, ${env:ProgramFiles(x86)}) |
        Where-Object { $_ -and (Test-Path -LiteralPath (Join-Path $_ 'Microsoft\Edge\Application\msedge.exe')) }
    if ($IsWindows -and -not $edge) { throw 'edge-missing' }
    $nodeVersion = (Invoke-GateCommand 'node-version' $node @('--version') $repo 15).Trim()
    Confirm-Command 'node-version'
    if ($nodeVersion -cnotmatch '\Av(\d+)\.\d+\.\d+\z' -or [int] $Matches[1] -lt 22) {
        throw 'node-22-or-newer-required'
    }
    $result.tools.node = $nodeVersion
    $npmVersion = (Invoke-GateCommand 'npm-version' $node @($npm, '--version') $repo 15).Trim()
    Confirm-Command 'npm-version'
    if ($npmVersion -cnotmatch '\A\d+\.\d+\.\d+\z') { throw 'invalid-npm-version' }
    $result.tools.npm = $npmVersion
    $dirty = Invoke-GateCommand 'git-status' $git @('status', '--porcelain', '--untracked-files=normal', '--', 'rayfin-benchmark') $repo 15
    Confirm-Command 'git-status'
    if ($dirty.Trim()) { throw 'benchmark-tree-not-clean' }

    $result.stage = 'prepare'
    if (Test-InCheckout ([IO.Path]::GetTempPath())) { throw 'use-temp-directory-outside-checkout' }
    $scratch = [IO.Directory]::CreateTempSubdirectory('rayfin-gate-').FullName
    $sourceZip = Join-Path $scratch 'source.zip'
    $null = Invoke-GateCommand 'git-export' $git @('-c', 'core.autocrlf=false', 'archive', '--format=zip', "--output=$sourceZip", $commit, 'rayfin-benchmark') $repo 30
    Confirm-Command 'git-export'
    [IO.Compression.ZipFile]::ExtractToDirectory($sourceZip, $scratch)
    $source = Join-Path $scratch 'rayfin-benchmark'
    $childEnv.TEMP = $scratch
    $childEnv.TMP = $scratch
    $childEnv.npm_config_cache = Join-Path $scratch 'npm-cache'
    $manifest = Get-Content -LiteralPath (Join-Path $source 'package.json') -Raw | ConvertFrom-Json
    if ($manifest.name -cne 'rayfin-first-load' -or $manifest.version -cnotmatch '\A[\da-z.-]+\z') {
        throw 'invalid-package-identity'
    }

    $result.stage = 'dependencies'
    if ($HostedPublic) { $childEnv.npm_config_registry = 'https://registry.npmjs.org/' }
    $registryText = (Invoke-GateCommand 'npm-registry' $node @($npm, 'config', 'get', 'registry') $source 15).Trim()
    Confirm-Command 'npm-registry'
    $registry = $null
    if (-not [uri]::TryCreate($registryText, [UriKind]::Absolute, [ref] $registry) -or
        $registry.Scheme -ne 'https' -or $registry.UserInfo -or $registry.Query -or $registry.Fragment -or
        (-not $HostedPublic -and $registry.Host -in @('registry.npmjs.org', 'registry.npmjs.com', 'registry.yarnpkg.com'))) {
        throw 'managed-https-registry-required'
    }
    if ($HostedPublic -and $registry.AbsoluteUri -cne 'https://registry.npmjs.org/') { throw 'unexpected-hosted-registry' }
    $registry = [uri] ($registry.AbsoluteUri.TrimEnd('/') + '/')
    $childEnv.npm_config_registry = $registry.AbsoluteUri
    $childEnv.npm_config_replace_registry_host = 'never'
    $lockPath = Join-Path $source 'package-lock.json'
    $lock = Get-Content -LiteralPath $lockPath -Raw | ConvertFrom-Json -AsHashtable
    # Redirect locked registry tarballs, not versions or integrity, on the disposable export only.
    foreach ($entry in $lock.packages.Values) {
        if (-not $entry.resolved) { continue }
        $uri = [uri] $entry.resolved
        if (-not $entry.integrity -or $uri.Scheme -ne 'https' -or $uri.UserInfo -or $uri.Query -or $uri.Fragment -or
            $uri.AbsolutePath -cnotmatch '\A(?:/|/.+/npm/registry/)((?:@[^/]+/)?[^/]+/-/[^/]+\.tgz)\z') {
            throw 'unsupported-lockfile-resolution'
        }
        $entry.resolved = [uri]::new($registry, $Matches[1]).AbsoluteUri
    }
    $lock | ConvertTo-Json -Depth 100 | Set-Content -LiteralPath $lockPath -Encoding utf8
    $null = Invoke-GateCommand 'npm-ci' $node @($npm, 'ci', '--ignore-scripts', '--include=dev', '--include=optional') $source 300
    Confirm-Command 'npm-ci'

    if ($HostedPublic) {
        $result.stage = 'browser'
        $childEnv.PLAYWRIGHT_BROWSERS_PATH = Join-Path $scratch 'browsers'
        $playwright = Join-Path $source 'node_modules/playwright-core/cli.js'
        $null = Invoke-GateCommand 'chromium-install' $node @($playwright, 'install', '--with-deps', '--no-shell', 'chromium') $source 240
        Confirm-Command 'chromium-install'
    }

    $result.stage = 'pack'
    $null = Invoke-GateCommand 'npm-pack' $node @($npm, 'pack', '--ignore-scripts=false', '--json', '--pack-destination', $output) $source 120
    Confirm-Command 'npm-pack'
    $filename = "$($manifest.name)-$($manifest.version).tgz"
    $archive = Join-Path $output $filename
    $file = Get-Item -LiteralPath $archive
    $file.IsReadOnly = $true
    $digest = Get-Sha256 $archive
    $result.artifact = [ordered] @{ file = $filename; sizeBytes = $file.Length; sha256 = $digest }

    $result.stage = 'integrity'
    if ($ExpectedSha256 -and $digest -ne $ExpectedSha256) { throw 'expected-digest-mismatch' }
    $childEnv.RAYFIN_ACCEPTANCE_TARBALL = $archive
    $childEnv.RAYFIN_ACCEPTANCE_SHA256 = $digest

    $result.stage = 'acceptance'
    $tap = Invoke-GateCommand 'npm-test' $node @($npm, 'test', '--', '--test-reporter=tap', 'benchmark.test.mjs') $source 480
    $testData = [ordered] @{ consumerSha256 = $null; counts = [ordered] @{}; failedTapCases = @() }
    $result.acceptance = $testData
    $testData.consumerSha256 = [regex]::Match($tap,
        '(?m)^# Archive: rayfin-first-load-[a-z0-9.-]+\.tgz; SHA-256: ([0-9a-f]{64})\r?$').Groups[1].Value
    $testData.browser = [regex]::Match($tap,
        '(?m)^ *# Measured with ((?:msedge|chromium) [0-9.]+; Playwright [0-9.]+; Node v[0-9.]+; (?:win32|linux)/(?:x64|arm64))\r?$').Groups[1].Value
    foreach ($match in [regex]::Matches($tap, '(?m)^# (tests|pass|fail|cancelled|skipped|todo) (\d+)\r?$')) {
        $testData.counts[$match.Groups[1].Value] = [int] $match.Groups[2].Value
    }
    $testData.failedTapCases = @(
        foreach ($match in [regex]::Matches($tap, '(?m)^( *)not ok (\d+)(?: - |[ \r]*$)')) {
            [ordered] @{ depth = $match.Groups[1].Length; index = [int] $match.Groups[2].Value }
        }
    )
    if ($tap -match '(?m)^ *error: .?Consumer tarball (?:SHA-256 mismatch|changed during installation)') {
        throw 'consumer-digest-mismatch'
    }
    Confirm-Command 'npm-test'
    if ($testData.consumerSha256 -cne $digest) { throw 'consumer-digest-missing-or-mismatched' }
    if (-not $testData.browser -or $testData.counts.Count -ne 6 -or $testData.counts.tests -lt 1 -or
        $testData.counts.pass -ne $testData.counts.tests) { throw 'incomplete-acceptance-evidence' }
    $result.status = 'passed'
}
catch {
    # Only errors generated by this gate can become public diagnostics.
    $message = $_.Exception.Message
    $result.reason = if ($_.Exception -is [System.Management.Automation.RuntimeException] -and
        $_.FullyQualifiedErrorId -ceq $message -and $message -cmatch '\A[a-z0-9-]+\z') { $message }
    else { 'unexpected-runner-error' }
}
finally {
    if ($result.artifact) {
        try {
            if ((Get-Sha256 $archive) -cne $digest) { throw 'archive-digest-mismatch' }
        }
        catch {
            $result.status = 'failed'
            $result.stage = 'integrity'
            $result.reason = 'archive-digest-missing-or-mismatched'
        }
    }
    if ($scratch) {
        try { Remove-Item -LiteralPath $scratch -Recurse -Force }
        catch {
            $result.cleanup = 'scratch-cleanup-failed'
            $result.status = 'failed'
            if (-not $result.reason) { $result.reason = $result.cleanup; $result.stage = 'cleanup' }
        }
    }
    if ($result.status -eq 'passed') { $result.stage = 'complete' }
    $json = $result | ConvertTo-Json -Depth 8 -Compress
    $json | Set-Content -LiteralPath (Join-Path $output 'outcome.json') -Encoding utf8
    Write-Output $json
}
if ($result.status -ne 'passed') { exit 1 }
