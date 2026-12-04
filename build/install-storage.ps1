param(
    [Parameter(Mandatory = $true)][ValidateSet('Preserve', 'Relocate', 'Purge')][string] $Action,
    [Parameter(Mandatory = $true)][string] $InstallDir,
    [string] $PreviousInstallDir,
    [string] $StorageRoot
)

$ErrorActionPreference = 'Stop'

function Get-ExistingItem([string] $LiteralPath) {
    try { Get-Item -LiteralPath $LiteralPath -Force }
    catch [System.Management.Automation.ItemNotFoundException] { $null }
}

function Assert-PlainItem($Item) {
    if ($Item -and ($Item.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
        throw "Storage path contains a link: $($Item.FullName)"
    }
}

function Assert-DirectoryChain([string] $Directory) {
    for ($current = $Directory; $current; $current = [IO.Path]::GetDirectoryName($current)) {
        $item = Get-ExistingItem $current
        Assert-PlainItem $item
        if ($item -and -not $item.PSIsContainer) { throw "Expected a directory: $current" }
    }
}

function Assert-PlainTree([string] $Directory) {
    foreach ($item in Get-ChildItem -LiteralPath $Directory -Force) {
        Assert-PlainItem $item
        if ($item.PSIsContainer) { Assert-PlainTree $item.FullName }
    }
}

function Copy-MissingTree([string] $Source, [string] $Destination) {
    [void] [IO.Directory]::CreateDirectory($Destination)
    foreach ($item in Get-ChildItem -LiteralPath $Source -Force) {
        Assert-PlainItem $item
        $target = Join-Path $Destination $item.Name
        $existing = Get-ExistingItem $target
        Assert-PlainItem $existing
        if ($item.PSIsContainer) { Copy-MissingTree $item.FullName $target }
        elseif (-not $existing) { [IO.File]::Copy($item.FullName, $target, $false) }
    }
}

function Get-StorageId([string] $Directory, [string] $UserDirectory) {
    $identity = $Directory.ToLowerInvariant() + "`n" + $UserDirectory.TrimEnd('\').ToLowerInvariant()
    $sha = [Security.Cryptography.SHA256]::Create()
    try { [BitConverter]::ToString($sha.ComputeHash([Text.Encoding]::UTF8.GetBytes($identity))).Replace('-', '').ToLowerInvariant() }
    finally { $sha.Dispose() }
}

function Assert-ProfileOwner([string] $Profile, [string] $Id) {
    $owner = Get-ExistingItem (Join-Path $Profile '.local-bench-storage-v1')
    Assert-PlainItem $owner
    if (-not $owner -or $owner.PSIsContainer -or [IO.File]::ReadAllText($owner.FullName) -ne $Id) {
        throw 'The directory is not owned by this installation'
    }
}

try {
    $userDirectory = [IO.Path]::GetFullPath([Environment]::GetFolderPath('UserProfile'))
    if (-not $StorageRoot) {
        $StorageRoot = if (Test-Path -LiteralPath 'D:\' -PathType Container) { 'D:\My-IP-Host-Control' }
                       else { Join-Path $userDirectory '.local-bench\host-control' }
    }
    $install = [IO.Path]::GetFullPath($InstallDir).TrimEnd('\')
    if ($install -notmatch '^[A-Za-z]:\\.+') { throw 'Invalid installation path' }
    $id = Get-StorageId $install $userDirectory

    $profiles = Join-Path ([IO.Path]::GetFullPath($StorageRoot)) 'installations'
    $profile = Join-Path $profiles $id
    Assert-DirectoryChain $profile
    $marker = Join-Path $profile '.local-bench-storage-v1'
    $existingProfile = Get-ExistingItem $profile
    if ($existingProfile) { Assert-ProfileOwner $profile $id }

    if ($Action -eq 'Relocate') {
        if (!$PreviousInstallDir) { throw 'Previous installation path is required' }
        $previous = [IO.Path]::GetFullPath($PreviousInstallDir).TrimEnd('\')
        if ($previous -notmatch '^[A-Za-z]:\\.+') { throw 'Invalid previous installation path' }
        if ($previous -ieq $install -or $existingProfile) { exit 0 }
        $previousId = Get-StorageId $previous $userDirectory
        $source = Join-Path $profiles $previousId
        Assert-DirectoryChain $source
        if (!(Get-ExistingItem $source)) { exit 0 }
        Assert-ProfileOwner $source $previousId
        $sourceData = Get-ExistingItem (Join-Path $source 'data')
        $sourceConfig = Get-ExistingItem (Join-Path $source 'workbench.path.json')
        Assert-PlainItem $sourceData
        Assert-PlainItem $sourceConfig
        if (!$sourceData -and !$sourceConfig) { exit 0 }
        if (($sourceData -and !$sourceData.PSIsContainer) -or ($sourceConfig -and $sourceConfig.PSIsContainer)) {
            throw 'Invalid data layout in the previous installation'
        }

        $stage = Join-Path $profiles ('.relocate-' + [Guid]::NewGuid().ToString('N'))
        [void] [IO.Directory]::CreateDirectory($stage)
        try {
            if ($sourceData) { Copy-MissingTree $sourceData.FullName (Join-Path $stage 'data') }
            if ($sourceConfig) { [IO.File]::Copy($sourceConfig.FullName, (Join-Path $stage 'workbench.path.json'), $false) }
            [IO.File]::WriteAllText((Join-Path $stage '.local-bench-storage-v1'), $id, [Text.Encoding]::ASCII)
            $resolvedStage = (Resolve-Path -LiteralPath $stage).ProviderPath
            if ($resolvedStage -ine $stage -or [IO.Path]::GetDirectoryName($resolvedStage) -ine $profiles -or
                [IO.Path]::GetDirectoryName($profile) -ine $profiles) { throw 'Unexpected relocation target' }
            [IO.Directory]::Move($stage, $profile)
        } finally {
            if (Test-Path -LiteralPath $stage) {
                $resolvedStage = (Resolve-Path -LiteralPath $stage).ProviderPath
                if ($resolvedStage -ine $stage -or [IO.Path]::GetDirectoryName($resolvedStage) -ine $profiles) { throw 'Unexpected relocation cleanup target' }
                Assert-PlainTree $resolvedStage
                Remove-Item -LiteralPath $resolvedStage -Recurse -Force
            }
        }
        exit 0
    }

    if ($Action -eq 'Purge') {
        if (-not $existingProfile) { exit 0 }
        $resolved = (Resolve-Path -LiteralPath $profile).ProviderPath
        if ($resolved -ine $profile -or [IO.Path]::GetDirectoryName($resolved) -ine $profiles) { throw 'Unexpected storage target' }
        Assert-PlainTree $resolved
        Remove-Item -LiteralPath $resolved -Recurse -Force
        exit 0
    }

    Assert-DirectoryChain $install
    $oldData = Join-Path $install 'data'
    $oldConfig = Join-Path $install 'workbench.path.json'
    $legacyData = Get-ExistingItem $oldData
    $legacyConfig = Get-ExistingItem $oldConfig
    Assert-PlainItem $legacyData
    Assert-PlainItem $legacyConfig
    if (-not $legacyData -and -not $legacyConfig) { exit 0 }
    if ($legacyData -and -not $legacyData.PSIsContainer) { throw 'Legacy data must be a directory' }
    if ($legacyConfig -and $legacyConfig.PSIsContainer) { throw 'Legacy config must be a file' }
    if (-not $existingProfile) {
        [void] [IO.Directory]::CreateDirectory($profile)
        [IO.File]::WriteAllText($marker, $id, [Text.Encoding]::ASCII)
    }
    if ($legacyData) {
        $targetData = Join-Path $profile 'data'
        Assert-DirectoryChain $targetData
        Copy-MissingTree $oldData $targetData
    }
    $targetConfig = Join-Path $profile 'workbench.path.json'
    if ($legacyConfig -and -not (Get-ExistingItem $targetConfig)) { [IO.File]::Copy($oldConfig, $targetConfig, $false) }
    $legacyMarker = Join-Path $profile '.legacy-preserved'
    $existingLegacyMarker = Get-ExistingItem $legacyMarker
    Assert-PlainItem $existingLegacyMarker
    if (-not $existingLegacyMarker) { [IO.File]::WriteAllText($legacyMarker, '1', [Text.Encoding]::ASCII) }
    exit 0
} catch {
    [Console]::Error.WriteLine($_.Exception.Message)
    exit 1
}
