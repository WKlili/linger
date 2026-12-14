Set-StrictMode -Version 3.0
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'

# >>> release pin
$StackVersion = '0.2.4rc1'
$StackSourceCommit = '720b1015a58f0f3376c897ce3fffdff74ea06eac'
$StackNpmVersion = '0.2.4-rc.1'
$StackKits = @{
    'darwin-arm64' = '85c9a48a9e084e69c638d1a2fdfc8423f1eb000c7ec3449861c94e317d1fa210'
    'darwin-x64' = 'e4861fc96e6fb93f63a23d893b346db70a15ac1fac328e978c486c979dbef53f'
    'linux-arm64' = '66778d07154430551df47011e5d3aaa8410133518879281cabfd672423741bcd'
    'linux-x64' = 'ce3a32fcff3b4cc69bdfe6036a5e2206cab5b299306f318ff273217782218491'
    'win32-x64' = '43f5db6cacf25e5f20ab2fbb86c45b6140f7b19cae99568dd5481412a33cce51'
}
$StackBootstrap = @{
    'darwin-arm64' = @{
        manifest = 'e1b4abc31c78494cfd8226358d650fadf0b86cd2486e1200d9b09003774d73e3'
        inventory = '3d0df6845cd2f3882a7d6ae7544e4bcd70bafc361894aa39d207aa0901205d65'
        bytes = '2309486'
        files = '346'
        entries = '359'
        python = 'python/bin/python3.12'
        modules = 'modules'
        rt_package = '@simplexai/localmodels-python-darwin-arm64'
        rt_version = '3.12.16-r20261026.h82f48b18154f'
        rt_py_version = '3.12.16'
        rt_py_release = '20261026'
        rt_source_sha = '353d5f1b4fd2715e7053f12f068435d5bbad16b91e057006b5d01e0925709a7e'
        rt_kit = 'cc6c29d6a057dc1bbad229fd65671d3736f2bbac39a2edd5ca1f6347679912a7'
        rt_manifest = '9f140e7f633bf42f061dd0f15eb50ab4e534c3aa350390f029445aded4d7f09d'
        rt_inventory = '5947a0bfd5b8e5afc508c3e36a554a067aeb3767bdfb36b9186210b2bdeb7f4e'
        rt_bytes = '11374357'
        rt_files = '1012'
        rt_entries = '1135'
    }
    'darwin-x64' = @{
        manifest = '6339cadeed05ca7263d8e6d7bf996753d3b593da1949003b85b290587675b706'
        inventory = 'cc07e0d3a6f6768e0b3a6097790781d7e35e4b2a3e9b8788cfb2668b4920bd0b'
        bytes = '2309473'
        files = '346'
        entries = '359'
        python = 'python/bin/python3.12'
        modules = 'modules'
        rt_package = '@simplexai/localmodels-python-darwin-x64'
        rt_version = '3.12.16-r20261026.h32fd714fca58'
        rt_py_version = '3.12.16'
        rt_py_release = '20261026'
        rt_source_sha = '37c38fda76fec1fbf310adcbafb7f0d96af13b5511bf8ea954c3aa8eec185734'
        rt_kit = '649f04f7ce8a8b6b1bbcbef4412ed39632c1d12ffb50e15d85bf6ff7fbf114ae'
        rt_manifest = '467235a6d44d665bbfdc4b5e52490e4f7b59e267676fa37c4e197648f9289899'
        rt_inventory = '78896fc4f45f5bc41e84b0bb541bd7555ec40845a7e02f1e090e32749078cb27'
        rt_bytes = '11218377'
        rt_files = '1012'
        rt_entries = '1135'
    }
    'linux-arm64' = @{
        manifest = '58ca2a37ac2be29fdfa4bf3411593d33c1a320ce7b0f1eb7424aec56430f6988'
        inventory = '7cab8b4157871a6f327ad251d18913038c807ee862b3991ac487180376ef3869'
        bytes = '2309486'
        files = '346'
        entries = '359'
        python = 'python/bin/python3.12'
        modules = 'modules'
        rt_package = '@simplexai/localmodels-python-linux-arm64'
        rt_version = '3.12.16-r20261026.h28dca84b1a05'
        rt_py_version = '3.12.16'
        rt_py_release = '20261026'
        rt_source_sha = 'bb4b6392670c5d3f93876996fcaa19858a4a413a0c7720144c18b0d6f1f0db2d'
        rt_kit = '82bd3cb6225f65c9481f4debfa5ca44d5835978ad409d6421d45729153285679'
        rt_manifest = '78474c97a4e83631233ed02d58751eef912f46261a53289b38864eb8e9be19c0'
        rt_inventory = '17c85514b241ff2681da86c1d91c7edafd7ab7bf17ff5c7463ea4a33b3157633'
        rt_bytes = '12537685'
        rt_files = '1206'
        rt_entries = '1345'
    }
    'linux-x64' = @{
        manifest = 'd68168344c5e514c0919ef999b66d70cf9d28002125330d14440191995b1fce9'
        inventory = 'aea331f3efd2de93de10ef4ae60793c10128922fbc19fd5eee0101100f6c565f'
        bytes = '2309472'
        files = '346'
        entries = '359'
        python = 'python/bin/python3.12'
        modules = 'modules'
        rt_package = '@simplexai/localmodels-python-linux-x64'
        rt_version = '3.12.16-r20261026.h95d6e95f601e'
        rt_py_version = '3.12.16'
        rt_py_release = '20261026'
        rt_source_sha = 'ce4f6d0a6cfdb3bed6e44c2f9affd85943c76a42e25ad3a259002f31d6fb8a20'
        rt_kit = 'b60f6e3da0e78a5314a11a4f5f2081d407a07dae49da294b34ac2b33518edc0d'
        rt_manifest = '3addfa618a2a791f5d18e77ba529d9cb08c891d49b89815e63f23f123846ad4c'
        rt_inventory = '17855f39c8f82182e7b0c71631fe606a3999833e3100d327fb77d37ebc9aacc3'
        rt_bytes = '15702527'
        rt_files = '1206'
        rt_entries = '1345'
    }
    'win32-x64' = @{
        manifest = '226da1c85f966852bbdb444c2a041f822199e7c7ee34d3531c266208c3d8b085'
        inventory = '59ce372888e917a934b5dcb1f33c0105585256b0a2a5af820baccdad1a7eb3f4'
        bytes = '2309477'
        files = '346'
        entries = '359'
        python = 'python/python.exe'
        modules = 'modules'
        rt_package = '@simplexai/localmodels-python-win32-x64'
        rt_version = '3.12.16-r20261026.hd8863e436db8'
        rt_py_version = '3.12.16'
        rt_py_release = '20261026'
        rt_source_sha = '1f2ab53880fc67ea323398c6388e05af28addc99a8e389209f08a51fdff4b149'
        rt_kit = 'dca6c27739f09ecc32873c6931e6079d3481ff0aef2c1d384b918c5d1dbd50c4'
        rt_manifest = '254b07445ced23c9ebea3f4777145ca3c47aa53ec900a4fdd3eeac93307dfbe8'
        rt_inventory = '294152064283230e8325afcee949bcb3dc9c1174b1b568b2a76909a1f446dc65'
        rt_bytes = '11460639'
        rt_files = '1050'
        rt_entries = '1174'
    }
}
# <<< release pin

function Stop-Stack([string]$Message) {
    $failure = [InvalidOperationException]::new($Message)
    $failure.Data['StackError'] = $true
    throw $failure
}
function Quote-Native([string]$Value) {
    return '"' + [regex]::Replace([regex]::Replace($Value, '(\\*)"', '$1$1\"'), '(\\+)$', '$1$1') + '"'
}
function Invoke-Native([string]$File, [string[]]$Arguments) {
    $start = New-Object Diagnostics.ProcessStartInfo
    $start.FileName = $File
    $start.UseShellExecute = $false
    if ($start.PSObject.Properties['ArgumentList']) {
        foreach ($argument in $Arguments) { $start.ArgumentList.Add($argument) }
    } else {
        $start.Arguments = (($Arguments | ForEach-Object { Quote-Native $_ }) -join ' ')
    }
    $process = New-Object Diagnostics.Process
    $process.StartInfo = $start
    $started = $false
    try {
        $started = $process.Start()
        while (-not $process.WaitForExit(100)) { }
        return $process.ExitCode
    } finally {
        if ($started -and -not $process.HasExited) { $process.Kill() }
        $process.Dispose()
    }
}
function Get-Digest([string]$Path) {
    return (Get-FileHash -Algorithm SHA256 -LiteralPath $Path).Hash.ToLowerInvariant()
}
function Assert-Relative([string]$Name) {
    if ($Name -cnotmatch '^[A-Za-z0-9_+./-]+$' -or $Name.StartsWith('/') -or
        @($Name.Split('/') | Where-Object {
            $_ -in @('', '.', '..') -or $_.EndsWith('.') -or
            $_ -imatch '^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(\.|$)'
        }).Count) { Stop-Stack 'unsafe kit relative path' }
}
function Assert-Item([string]$Path, [bool]$Directory) {
    $item = Get-Item -LiteralPath $Path -Force
    if (($item.Attributes -band [IO.FileAttributes]::ReparsePoint) -or ($item -is [IO.DirectoryInfo]) -ne $Directory) {
        Stop-Stack 'unsafe kit path'
    }
    return $item
}
function Assert-WindowsParents([string]$Path) {
    $sid = [Security.Principal.WindowsIdentity]::GetCurrent().User
    $system = [Security.Principal.SecurityIdentifier]::new('S-1-5-18')
    $admins = 'S-1-5-32-544'
    $trustedInstaller = 'S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464'
    $parent = [IO.Directory]::GetParent([IO.Path]::GetFullPath($Path))
    while ($parent) {
        if (-not (Test-Path -LiteralPath $parent.FullName)) { $parent = $parent.Parent; continue }
        $parent = Get-Item -LiteralPath $parent.FullName -Force
        if ($parent -isnot [IO.DirectoryInfo]) { Stop-Stack 'unsafe private parent path' }
        if ($parent.Attributes -band [IO.FileAttributes]::ReparsePoint) { Stop-Stack 'linked private parent' }
        $parentAcl = Get-Acl -LiteralPath $parent.FullName
        if ($parentAcl.GetOwner([Security.Principal.SecurityIdentifier]).Value -notin @($sid.Value, $system.Value, $admins, $trustedInstaller)) {
            Stop-Stack 'foreign private parent'
        }
        foreach ($rule in $parentAcl.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier])) {
            if ($rule.PropagationFlags -band [Security.AccessControl.PropagationFlags]::InheritOnly) { continue }
            if ($rule.AccessControlType -eq 'Allow' -and $rule.IdentityReference.Value -notin @($sid.Value, $system.Value, $admins, 'S-1-3-0', 'S-1-3-4', $trustedInstaller) -and
                ($rule.FileSystemRights -band [Security.AccessControl.FileSystemRights]'Delete,DeleteSubdirectoriesAndFiles,ChangePermissions,TakeOwnership')) {
                Stop-Stack 'unsafe private parent permissions'
            }
        }
        $parent = $parent.Parent
    }
}
function Get-KitRoot([bool]$Windows, [string]$CacheBase) {
    if ($env:LOCALMODELS_KIT_HOME) { return [IO.Path]::GetFullPath($env:LOCALMODELS_KIT_HOME) }
    $preferred = [IO.Path]::GetFullPath((Join-Path $CacheBase 'simplex-localmodels/kits'))
    if ($Windows) {
        try { Assert-WindowsParents $preferred } catch {
            if (-not $_.Exception.Data['StackError'] -or $_.Exception.Message -notin @(
                'unsafe private parent permissions', 'foreign private parent',
                'linked private parent', 'unsafe private parent path'
            )) { throw }
            if (-not $env:USERPROFILE -or -not [IO.Path]::IsPathRooted($env:USERPROFILE)) { throw }
            # AppData can grant app capabilities broad rights; verify a separate cache instead.
            $preferred = [IO.Path]::GetFullPath((Join-Path $env:USERPROFILE '.cache/simplex-localmodels/kits'))
            Assert-WindowsParents $preferred
        }
    }
    return $preferred
}
function Get-WindowsAcl([IO.FileSystemInfo]$Item) {
    $sections = [Security.AccessControl.AccessControlSections]'Owner,Access'
    if ($PSVersionTable.PSEdition -eq 'Core') {
        return [IO.FileSystemAclExtensions]::GetAccessControl($Item, $sections)
    }
    return $Item.GetAccessControl($sections)
}
function Assert-WindowsPrivate([string]$Path, [bool]$Repair, [bool]$AllowInherited = $false, [bool]$PrivateTree = $false) {
    $item = Get-Item -LiteralPath $Path -Force
    $sid = [Security.Principal.WindowsIdentity]::GetCurrent().User
    $system = [Security.Principal.SecurityIdentifier]::new('S-1-5-18')
    $admins = 'S-1-5-32-544'
    if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) { Stop-Stack 'linked private path' }
    $acl = Get-WindowsAcl $item
    $owner = $acl.GetOwner([Security.Principal.SecurityIdentifier]).Value
    if ($owner -ne $sid.Value -and -not ($Repair -and $owner -eq $admins)) { Stop-Stack 'foreign kit owner' }
    if (-not $PrivateTree) { Assert-WindowsParents $Path }
    if ($Repair) {
        $acl = if (($item -is [IO.DirectoryInfo])) { [Security.AccessControl.DirectorySecurity]::new() } else { [Security.AccessControl.FileSecurity]::new() }
        $acl.SetOwner($sid)
        $acl.SetAccessRuleProtection($true, $false)
        foreach ($principal in @($sid, $system)) {
            $rule = if (($item -is [IO.DirectoryInfo])) {
                [Security.AccessControl.FileSystemAccessRule]::new($principal, 'FullControl', 'ContainerInherit,ObjectInherit', 'None', 'Allow')
            } else { [Security.AccessControl.FileSystemAccessRule]::new($principal, 'FullControl', 'Allow') }
            $acl.AddAccessRule($rule)
        }
        if ($PSVersionTable.PSEdition -eq 'Core') { [IO.FileSystemAclExtensions]::SetAccessControl($item, $acl) } else { $item.SetAccessControl($acl) }
        $acl = Get-WindowsAcl $item
    }
    if (($item -is [IO.DirectoryInfo]) -and -not $AllowInherited -and -not $acl.AreAccessRulesProtected) { Stop-Stack 'inherited private permissions' }
    $allowed = $false
    foreach ($rule in $acl.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier])) {
        if ($rule.AccessControlType -eq 'Allow') {
            if ($rule.IdentityReference.Value -notin @($sid.Value, $system.Value)) { Stop-Stack 'shared kit permissions' }
            if ($rule.IdentityReference.Value -eq $sid.Value) { $allowed = $true }
        }
    }
    if (-not $allowed) { Stop-Stack 'missing owner access' }
}
function Assert-PosixMode([string]$Path, [string[]]$Modes = @()) {
    $info = if ($IsMacOS) { & stat -f '%u %Lp' $Path } else { & stat -c '%u %a' -- $Path }
    if ($LASTEXITCODE -ne 0) { Stop-Stack 'could not inspect kit permissions' }
    $parts = $info.Trim().Split(' ')
    if ($parts[0] -ne $script:Owner -or ($Modes.Count -gt 0 -and $parts[1] -notin $Modes)) { Stop-Stack 'kit must be private, owned and sealed' }
}
function Assert-PrivateDir([string]$Path) {
    $null = Assert-Item $Path $true
    if ($onWindows) { Assert-WindowsPrivate $Path $false } else { Assert-PosixMode $Path @('700', '500') }
}
function Assert-Root {
    $null = Assert-Item $root $true
    if ($onWindows) { Assert-WindowsPrivate $root $false } else {
        Assert-PosixMode $root @('700', '500')
        $ancestor = [IO.Directory]::GetParent($root)
        while ($ancestor) {
            $null = Assert-Item $ancestor.FullName $true
            $info = if ($IsMacOS) { & stat -f '%u %Lp' $ancestor.FullName } else { & stat -c '%u %a' -- $ancestor.FullName }
            if ($LASTEXITCODE -ne 0) { Stop-Stack 'could not inspect private parent' }
            $parts = $info.Trim().Split(' ')
            $mode = [Convert]::ToInt32($parts[1], 8)
            if ($parts[0] -notin @($script:Owner, '0') -or (($mode -band 18) -and -not ($mode -band 512))) {
                Stop-Stack 'unsafe private parent permissions'
            }
            $ancestor = $ancestor.Parent
        }
    }
}
function Get-KitTree([string]$Directory, [int]$MaxEntries) {
    $queue = New-Object 'Collections.Generic.Queue[IO.FileSystemInfo]'
    $queue.Enqueue((Assert-Item $Directory $true))
    $count = 0
    while ($queue.Count) {
        $item = $queue.Dequeue()
        if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) { Stop-Stack 'linked kit path' }
        $count++
        if ($count -gt $MaxEntries) { Stop-Stack 'kit tree exceeds entry limit' }
        $item
        if (($item -is [IO.DirectoryInfo])) {
            foreach ($child in Get-ChildItem -LiteralPath $item.FullName -Force) { $queue.Enqueue($child) }
        }
    }
}
function Read-JsonObject([string]$Path) {
    $json = [IO.File]::ReadAllText($Path)
    if ($PSVersionTable.PSVersion.Major -ge 6) { return ($json | ConvertFrom-Json -AsHashtable) }
    return ($json | ConvertFrom-Json)
}
function Read-AssetsDict($RawAssets) {
    $assets = [Collections.Generic.Dictionary[string,object]]::new([StringComparer]::Ordinal)
    if ($RawAssets -is [Collections.IDictionary]) {
        foreach ($asset in $RawAssets.GetEnumerator()) { $assets.Add($asset.Key, $asset.Value) }
    } elseif ($RawAssets -is [pscustomobject]) {
        foreach ($asset in $RawAssets.PSObject.Properties) { $assets.Add($asset.Name, $asset.Value) }
    } else { Stop-Stack 'invalid manifest assets type' }
    return $assets
}
function Assert-InventoryMatches([string]$Directory, [object[]]$Payload, [string]$ManifestName, [Collections.Generic.Dictionary[string,object]]$Assets) {
    $inventory = Join-Path $Directory 'bootstrap.sha256'
    $lines = [IO.File]::ReadAllLines($inventory)
    $checks = [Collections.Generic.Dictionary[string,string]]::new([StringComparer]::Ordinal)
    foreach ($line in $lines) {
        if ($line -cnotmatch '^([a-f0-9]{64})  ([A-Za-z0-9_+./-]+)$') { Stop-Stack 'invalid checksum inventory' }
        $expected = $Matches[1]; $relative = $Matches[2]
        Assert-Relative $relative
        if ($checks.ContainsKey($relative)) { Stop-Stack 'duplicate inventory path' }
        $checks.Add($relative, $expected)
        $file = Join-Path $Directory $relative
        $null = Assert-Item $file $false
        if ((Get-Digest $file) -cne $expected) { Stop-Stack 'kit payload checksum mismatch' }
    }
    if ($checks.Count -ne $Payload.Count - 1 -or $Assets.Count -ne $checks.Count - 2) { Stop-Stack 'manifest asset list mismatch' }
    foreach ($asset in $Assets.GetEnumerator()) {
        if ($asset.Value -isnot [string] -or $asset.Key -in @($ManifestName, 'bootstrap.identity', 'bootstrap.sha256') -or
            -not $checks.ContainsKey($asset.Key) -or $asset.Value -cne $checks[$asset.Key]) {
            Stop-Stack 'manifest asset checksum mismatch'
        }
    }
}
function Assert-TreePermissions([string]$Directory, [int]$ExpectedEntries, [int]$ExpectedFiles) {
    $tree = @(Get-KitTree $Directory $ExpectedEntries)
    $payload = @($tree | Where-Object { $_ -isnot [IO.DirectoryInfo] })
    if ($tree.Count -ne $ExpectedEntries -or $payload.Count -ne $ExpectedFiles) { Stop-Stack 'kit tree mismatch' }
    if ($onWindows) { Assert-WindowsParents $Directory }
    foreach ($item in $tree) {
        if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) { Stop-Stack 'linked kit path' }
        if ($onWindows) {
            Assert-WindowsPrivate $item.FullName $false $false $true
        } else {
            $modes = if (($item -is [IO.DirectoryInfo])) { @('700') } else { @('600', '700') }
            Assert-PosixMode $item.FullName $modes
        }
    }
    return $payload
}
function Assert-Kit([string]$Directory) {
    $payload = @(Assert-TreePermissions $Directory ([int]$pin.entries) ([int]$pin.files))
    $inventory = Join-Path $Directory 'bootstrap.sha256'
    $manifest = Join-Path $Directory 'tool.json'
    if ((Get-Digest $inventory) -ne $pin.inventory -or (Get-Digest $manifest) -ne $pin.manifest) { Stop-Stack 'kit metadata checksum mismatch' }
    $identity = [IO.File]::ReadAllText((Join-Path $Directory 'bootstrap.identity')).TrimEnd("`n")
    if ($identity -cne "$target $StackSourceCommit $StackVersion $($pin.python) $($pin.modules) $($pin.rt_kit)") { Stop-Stack 'kit identity mismatch' }
    $body = Read-JsonObject $manifest
    $assets = Read-AssetsDict $body.assets
    foreach ($field in @('archiveLayout', 'platform', 'arch', 'sourceCommit', 'python', 'moduleDir', 'version')) {
        if ($body.$field -isnot [string]) { Stop-Stack 'invalid manifest identity type' }
    }
    $rtPin = $body.pythonRuntime
    if ($null -eq $rtPin) { Stop-Stack 'missing manifest pythonRuntime' }
    if ($body.schemaVersion -isnot [ValueType] -or $body.schemaVersion -is [bool] -or
        $body.schemaVersion -ne 2 -or $body.archiveLayout -cne 'npm-package-v2' -or
        "$($body.platform)-$($body.arch)" -cne $target -or
        $body.sourceCommit -cne $StackSourceCommit -or $body.python -cne $pin.python -or
        $body.moduleDir -cne $pin.modules -or $body.version -cne $StackVersion -or
        $rtPin.package -cne $pin.rt_package -or $rtPin.version -cne $pin.rt_version -or
        $rtPin.sha256 -cne $pin.rt_kit -or [long]$rtPin.bytes -ne [long]$pin.rt_bytes -or
        $rtPin.manifestSha256 -cne $pin.rt_manifest -or $rtPin.python -cne $pin.python) {
        Stop-Stack 'manifest target or source mismatch'
    }
    Assert-InventoryMatches $Directory $payload 'tool.json' $assets
}
function Assert-Runtime([string]$Directory) {
    $payload = @(Assert-TreePermissions $Directory ([int]$pin.rt_entries) ([int]$pin.rt_files))
    if (-not $onWindows) { Assert-PosixMode (Join-Path $Directory $pin.python) @('700') }
    $inventory = Join-Path $Directory 'bootstrap.sha256'
    $manifest = Join-Path $Directory 'runtime.json'
    if ((Get-Digest $inventory) -ne $pin.rt_inventory -or (Get-Digest $manifest) -ne $pin.rt_manifest) { Stop-Stack 'runtime metadata checksum mismatch' }
    $identity = [IO.File]::ReadAllText((Join-Path $Directory 'bootstrap.identity')).TrimEnd("`n")
    if ($identity -cne "$target $($pin.rt_version) $($pin.python)") { Stop-Stack 'runtime identity mismatch' }
    $body = Read-JsonObject $manifest
    $assets = Read-AssetsDict $body.assets
    foreach ($field in @('kind', 'platform', 'arch', 'pythonVersion', 'pythonRelease', 'sourceSha256', 'python')) {
        if ($body.$field -isnot [string]) { Stop-Stack 'invalid runtime manifest identity type' }
    }
    if ($body.schemaVersion -isnot [ValueType] -or $body.schemaVersion -is [bool] -or
        $body.schemaVersion -ne 1 -or $body.kind -cne 'python-runtime' -or
        "$($body.platform)-$($body.arch)" -cne $target -or
        $body.pythonVersion -cne $pin.rt_py_version -or $body.pythonRelease -cne $pin.rt_py_release -or
        $body.sourceSha256 -cne $pin.rt_source_sha -or $body.python -cne $pin.python -or
        -not $assets.ContainsKey($pin.python)) {
        Stop-Stack 'runtime manifest target or source mismatch'
    }
    Assert-InventoryMatches $Directory $payload 'runtime.json' $assets
}
function Set-KitMode([string]$Directory, [int]$MaxEntries) {
    $tree = @(Get-KitTree $Directory $MaxEntries)
    if ($onWindows) { Assert-WindowsParents $Directory }
    foreach ($item in $tree) {
        if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) { Stop-Stack 'linked kit path' }
        if ($onWindows) {
            Assert-WindowsPrivate $item.FullName $true $false $true
            if (-not ($item -is [IO.DirectoryInfo])) { $item.IsReadOnly = $false }
        } else {
            $mode = if (($item -is [IO.DirectoryInfo])) { '700' } else { 'u+rw,go-rwx' }
            & chmod $mode -- $item.FullName
            if ($LASTEXITCODE -ne 0) { Stop-Stack 'could not protect kit' }
        }
    }
}
function Assert-NpmUrl([string]$Url, [bool]$Redirect = $false) {
    try { $uri = [uri]::new($Url, [UriKind]::Absolute) } catch {
        throw [Net.WebException]::new('invalid npm URL')
    }
    $localFixture = -not $Redirect -and $uri.Scheme -eq 'http' -and $uri.IsLoopback -and
        ($env:SIMPLEX_NPM_REGISTRY -or $env:LOCALMODELS_KIT_BASE_URL -or $env:LOCALMODELS_RUNTIME_BASE_URL)
    if (($uri.Scheme -ne 'https' -and -not $localFixture) -or $uri.UserInfo) {
        throw [Net.WebException]::new('npm URL must use HTTPS without credentials')
    }
    return $uri.AbsoluteUri
}
function Get-RedirectUrl([string]$Base, [string]$Location, [int]$Hops) {
    if ($Hops -ge 5 -or -not $Location) { throw [Net.WebException]::new('npm redirect limit or invalid target') }
    try { $next = [uri]::new([uri]$Base, $Location).AbsoluteUri } catch {
        throw [Net.WebException]::new('invalid npm redirect')
    }
    return Assert-NpmUrl $next $true
}
function Get-RegistryResponse([string]$Url) {
    if ($PSVersionTable.PSVersion.Major -lt 6) {
        [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
    }
    $Url = Assert-NpmUrl $Url
    for ($hops = 0; $hops -le 5; $hops++) {
        $request = [Net.WebRequest]::Create($Url)
        $request.Timeout = 300000
        $request.ReadWriteTimeout = 300000
        $request.AllowAutoRedirect = $false
        $response = $request.GetResponse()
        if ([int]$response.StatusCode -notin @(301, 302, 303, 307, 308)) { return $response }
        $location = $response.Headers['Location']
        $response.Dispose()
        $Url = Get-RedirectUrl $Url $location $hops
    }
}
function Get-Archive([string]$Url, [string]$Destination, [long]$MaxBytes) {
    $response = $null; $inputStream = $null; $outputStream = $null
    try {
        $response = Get-RegistryResponse $Url
        if ($response.ContentLength -gt $MaxBytes) { Stop-Stack 'archive size exceeds pin' }
        $inputStream = $response.GetResponseStream()
        $outputStream = [IO.File]::Open($Destination, 'CreateNew', 'Write', 'None')
        if ($onWindows) { Assert-WindowsPrivate $Destination $true }
        $buffer = New-Object byte[] 65536
        $total = 0L
        while (($count = $inputStream.Read($buffer, 0, $buffer.Length)) -gt 0) {
            $total += $count
            if ($total -gt $MaxBytes) { Stop-Stack 'archive size exceeds pin' }
            $outputStream.Write($buffer, 0, $count)
        }
    } finally {
        if ($outputStream) { $outputStream.Dispose() }
        if ($inputStream) { $inputStream.Dispose() }
        if ($response) { $response.Dispose() }
    }
}
function Get-NpmUrl([string]$Region, [string]$PackageName, [string]$Version) {
    $base = if ($Region -eq 'cn') { 'https://registry.npmmirror.com' } else { 'https://registry.npmjs.org' }
    if ($env:SIMPLEX_NPM_REGISTRY) { $base = $env:SIMPLEX_NPM_REGISTRY }
    return "$($base.TrimEnd('/'))/@simplexai/$PackageName/-/$PackageName-$Version.tgz"
}
function Resolve-Region {
    if ($script:regionResolved) { return }
    if ($script:region -eq 'auto' -and $env:LOCALMODELS_KIT_BASE_URL) { $script:region = 'global' }
    if ($script:region -eq 'auto') {
        if ($PSVersionTable.PSVersion.Major -lt 6) {
            [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
        }
        Add-Type -AssemblyName System.Net.Http
        $handler = [Net.Http.HttpClientHandler]::new()
        $handler.AllowAutoRedirect = $false
        $client = [Net.Http.HttpClient]::new($handler)
        $client.Timeout = [TimeSpan]::FromSeconds(5)
        $client.MaxResponseContentBufferSize = 262144
        $client.DefaultRequestHeaders.Range = [Net.Http.Headers.RangeHeaderValue]::new(0, 262143)
        $tasks = @{}; $urls = @{}; $hops = @{}; $timeouts = @{}
        try {
            foreach ($candidate in @('global', 'cn')) {
                $urls[$candidate] = Assert-NpmUrl (Get-NpmUrl $candidate "localmodels-$target" $StackNpmVersion)
                $hops[$candidate] = 0
                $timeouts[$candidate] = [Threading.CancellationTokenSource]::new(5000)
                $tasks[$candidate] = $client.GetAsync($urls[$candidate], $timeouts[$candidate].Token)
            }
            $script:region = 'global'
            while ($tasks.Count) {
                $finished = [Threading.Tasks.Task]::WhenAny([Threading.Tasks.Task[]]@($tasks.Values)).GetAwaiter().GetResult()
                $candidate = @($tasks.Keys | Where-Object { $tasks[$_] -eq $finished })[0]
                if ($finished.Status -eq 'RanToCompletion') {
                    $response = $finished.Result
                    try {
                        if ($response.IsSuccessStatusCode) {
                            $script:region = $candidate
                            break
                        }
                        if ([int]$response.StatusCode -in @(301, 302, 303, 307, 308)) {
                            $urls[$candidate] = Get-RedirectUrl $urls[$candidate] "$($response.Headers.Location)" $hops[$candidate]
                            $hops[$candidate]++
                            $tasks[$candidate] = $client.GetAsync($urls[$candidate], $timeouts[$candidate].Token)
                            continue
                        }
                    } catch [Net.WebException] { } finally { $response.Dispose() }
                }
                $tasks.Remove($candidate)
            }
        } finally {
            $client.CancelPendingRequests()
            $client.Dispose()
            foreach ($timeout in $timeouts.Values) { $timeout.Cancel(); $timeout.Dispose() }
        }
    }
    $script:regionResolved = $true
    $hostName = ([uri](Get-NpmUrl $script:region "localmodels-$target" $StackNpmVersion)).Authority
    [Console]::Error.WriteLine("stack.ps1: using npm mirror $hostName ($script:region)")
}
function Remove-KitStage([string]$Path, [bool]$AllowLinks = $false) {
    Assert-Root
    $stageRoot = Assert-Item $Path $true
    if ($stageRoot.Parent.FullName -cne $root -or
        $stageRoot.Name -cnotmatch '\A\.staging\.[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}\z') {
        Stop-Stack 'unsafe staging path'
    }
    $tree = New-Object 'Collections.Generic.List[IO.FileSystemInfo]'
    $tree.Add($stageRoot)
    for ($index = 0; $index -lt $tree.Count; $index++) {
        $item = $tree[$index]
        if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) {
            if (-not $AllowLinks) { Stop-Stack 'linked staging path' }
            if ($onWindows) {
                $owner = (Get-Acl -LiteralPath $item.FullName).GetOwner([Security.Principal.SecurityIdentifier]).Value
                if ($owner -ne [Security.Principal.WindowsIdentity]::GetCurrent().User.Value) { Stop-Stack 'foreign staging owner' }
            } else { Assert-PosixMode $item.FullName }
            continue
        }
        if ($onWindows) { Assert-WindowsPrivate $item.FullName $false $true } else { Assert-PosixMode $item.FullName }
        if ($item -is [IO.DirectoryInfo]) {
            foreach ($child in Get-ChildItem -LiteralPath $item.FullName -Force) { $tree.Add($child) }
        }
    }
    if (-not $onWindows) {
        foreach ($item in $tree) {
            if ($item -is [IO.DirectoryInfo] -and -not ($item.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
                & chmod u+w -- $item.FullName
                if ($LASTEXITCODE -ne 0) { Stop-Stack 'could not reopen staging directory' }
            }
        }
    }
    for ($index = $tree.Count - 1; $index -ge 0; $index--) {
        $item = $tree[$index]
        if ($item -is [IO.DirectoryInfo]) { [IO.Directory]::Delete($item.FullName) } else {
            if ($onWindows -and -not ($item.Attributes -band [IO.FileAttributes]::ReparsePoint)) { $item.IsReadOnly = $false }
            [IO.File]::Delete($item.FullName)
        }
    }
}
function Enter-KitLock([int]$Attempts, [int]$DelayMilliseconds, [string]$LockName = '') {
    if (-not $LockName) { $LockName = ".lock-$kit" }
    $lockPath = Join-Path $root $LockName
    for ($attempt = 0; $attempt -lt $Attempts; $attempt++) {
        if ($onWindows) {
            try {
                return [IO.FileStream]::new($lockPath, [IO.FileMode]::CreateNew, [IO.FileAccess]::Write, [IO.FileShare]::None, 1, [IO.FileOptions]::DeleteOnClose)
            } catch [IO.IOException] { }
        } else {
            & mkdir -- $lockPath 2>$null
            if ($LASTEXITCODE -eq 0) { return $true }
        }
        Start-Sleep -Milliseconds $DelayMilliseconds
    }
    Stop-Stack 'cache lock timeout'
}
function Exit-KitLock($Handle, [string]$LockName = '') {
    if (-not $LockName) { $LockName = ".lock-$kit" }
    if ($onWindows) { $Handle.Dispose() } else { [IO.Directory]::Delete((Join-Path $root $LockName)) }
}
function Remove-OperationStage {
    if (-not (Test-Path -LiteralPath $root)) { return }
    Assert-Root
    $lockHandle = Enter-KitLock 50 100
    try {
        $stage = Join-Path $root ('.staging.' + $operationId)
        if (Test-Path -LiteralPath $stage) { Remove-KitStage $stage }
    } finally { Exit-KitLock $lockHandle }
}
function Ensure-PrivateDirectory([string]$Directory) {
    if (-not (Test-Path -LiteralPath $Directory)) { $null = [IO.Directory]::CreateDirectory($Directory) }
    $null = Assert-Item $Directory $true
    if ($onWindows) { Assert-WindowsPrivate $Directory $true } else {
        Assert-PosixMode $Directory
        & chmod 700 -- $Directory
        if ($LASTEXITCODE -ne 0) { Stop-Stack 'could not protect cache root' }
    }
}
function Install-Archive(
    [string]$Kind,
    [string]$LockName,
    [string]$DestDir,
    [string]$ExpSha,
    [long]$ExpBytes,
    [int]$ExpEntries,
    [string]$PackageName,
    [string]$PackageVersion,
    [string]$CustomUrl,
    [string]$ExecRel
) {
    $lockHandle = $null; $stage = $null
    try {
        $lockHandle = Enter-KitLock 120 1000 $LockName
        try {
            if ($Kind -eq 'kit') { Assert-Kit $DestDir } else { Assert-Runtime $DestDir }
            return
        } catch { }
        if (Test-Path -LiteralPath $DestDir) {
            $null = Assert-Item $DestDir $true
            if ($onWindows) { Assert-WindowsPrivate $DestDir $true } else { Assert-PosixMode $DestDir }
        }
        $stageId = if ($operationId) { $operationId } else { [Guid]::NewGuid().ToString('D') }
        $candidate = Join-Path $root ('.staging.' + $stageId)
        if (Test-Path -LiteralPath $candidate) { Stop-Stack 'operation staging path already exists' }
        $stage = $candidate
        $null = [IO.Directory]::CreateDirectory($stage)
        if ($onWindows) { Assert-WindowsPrivate $stage $true } else { & chmod 700 -- $stage }
        if ($Kind -eq 'kit') {
            [Console]::Error.WriteLine("stack.ps1: downloading localmodels $StackVersion")
        } else {
            [Console]::Error.WriteLine("stack.ps1: downloading python runtime $($pin.rt_py_version)")
        }
        $archive = Join-Path $stage 'kit.tgz'
        Resolve-Region
        if ($CustomUrl) {
            Get-Archive $CustomUrl $archive $ExpBytes
        } else {
            try { Get-Archive (Get-NpmUrl $script:region $PackageName $PackageVersion) $archive $ExpBytes } catch [Net.WebException], [IO.IOException] {
                if (Test-Path -LiteralPath $archive) { [IO.File]::Delete($archive) }
                $script:region = if ($script:region -eq 'cn') { 'global' } else { 'cn' }
                Get-Archive (Get-NpmUrl $script:region $PackageName $PackageVersion) $archive $ExpBytes
            }
        }
        if ((Get-Item -LiteralPath $archive).Length -ne $ExpBytes -or (Get-Digest $archive) -cne $ExpSha) { Stop-Stack 'archive SHA256 mismatch or size mismatch' }
        $members = @(& tar -tvzf $archive 2>$null)
        if ($LASTEXITCODE -ne 0 -or $members.Count -gt $ExpEntries) { Stop-Stack 'invalid kit archive' }
        $sizeColumn = if ($onWindows -or $IsMacOS) { 4 } else { 2 }
        $expandedSize = 0L
        foreach ($member in $members) {
            if ($member -notmatch '^[-d]') { Stop-Stack 'linked or special archive member' }
            $fields = @($member -split '\s+')
            $size = 0L
            if (-not [long]::TryParse($fields[$sizeColumn], [ref]$size) -or $size -lt 0) { Stop-Stack 'invalid archive size' }
            $expandedSize += $size
            if ($expandedSize -gt 1073741824) { Stop-Stack 'kit archive exceeds extracted size limit' }
        }
        $names = @(& tar -tzf $archive 2>$null)
        if ($LASTEXITCODE -ne 0) { Stop-Stack 'invalid kit archive' }
        foreach ($name in $names) {
            $relative = $name.TrimEnd('/')
            Assert-Relative $relative
            if (-not $relative.StartsWith('package/')) { Stop-Stack 'invalid npm package prefix' }
        }
        $unpacked = Join-Path $stage 'kit'
        $null = [IO.Directory]::CreateDirectory($unpacked)
        if ((Invoke-Native 'tar' @('-xzf', $archive, '--strip-components=1', '-C', $unpacked)) -ne 0) { Stop-Stack 'could not unpack kit' }
        if (-not $onWindows) {
            & chmod 700 -- (Join-Path $unpacked $ExecRel)
            if ($LASTEXITCODE -ne 0) { Stop-Stack 'could not restore executables' }
        }
        Set-KitMode $unpacked $ExpEntries
        if ($Kind -eq 'kit') { Assert-Kit $unpacked } else { Assert-Runtime $unpacked }
        if (Test-Path -LiteralPath $DestDir) {
            if (-not $onWindows) { & chmod 700 -- $DestDir }
            [IO.Directory]::Move($DestDir, (Join-Path $stage 'invalid'))
        }
        [IO.Directory]::Move($unpacked, $DestDir)
    } finally {
        if ($stage -and (Test-Path -LiteralPath $stage)) {
            try { Remove-KitStage $stage $true } catch { }
        }
        if ($lockHandle) { Exit-KitLock $lockHandle $LockName }
    }
}
function Install-Kit {
    $customUrl = if ($env:LOCALMODELS_KIT_BASE_URL) { "$($env:LOCALMODELS_KIT_BASE_URL.TrimEnd('/'))/$target.tgz" } else { '' }
    Install-Archive 'kit' ".lock-$kit" $final $kit ([long]$pin.bytes) ([int]$pin.entries) "localmodels-$target" $StackNpmVersion $customUrl 'kit.py'
}
function Install-Runtime {
    $customUrl = if ($env:LOCALMODELS_RUNTIME_BASE_URL) {
        "$($env:LOCALMODELS_RUNTIME_BASE_URL.TrimEnd('/'))/$target.tgz"
    } elseif ($env:LOCALMODELS_KIT_BASE_URL) {
        "$($env:LOCALMODELS_KIT_BASE_URL.TrimEnd('/'))/runtimes/$target.tgz"
    } else { '' }
    Install-Archive 'runtime' ".lock-python-$($pin.rt_kit)" $runtimeFinal $pin.rt_kit ([long]$pin.rt_bytes) ([int]$pin.rt_entries) "localmodels-python-$target" $pin.rt_version $customUrl $pin.python
}

try {
    if (-not $StackVersion) { Stop-Stack 'this is the unpinned template; use a released launcher' }
    $arguments = @($args)
    $script:region = if ($env:SIMPLEX_REGION) { $env:SIMPLEX_REGION } else { 'auto' }
    $script:forcedRegion = if ($script:region -cin @('cn', 'global')) { $script:region } else { '' }
    $script:regionResolved = $false
    if ($arguments.Count -gt 0 -and $arguments[0] -in @('-Region', '--region')) {
        if ($arguments.Count -lt 2) { Stop-Stack 'Region requires auto, global or cn' }
        $script:region = $arguments[1]
        $script:forcedRegion = if ($script:region -cin @('cn', 'global')) { $script:region } else { '' }
        $arguments = @($arguments | Select-Object -Skip 2)
    }
    if ($script:region -cnotin @('auto', 'global', 'cn')) { Stop-Stack 'Region requires auto, global or cn' }
    $bootstrap = $arguments.Count -gt 0 -and $arguments[0] -ceq '--bootstrap-json'
    $cleanup = $arguments.Count -gt 0 -and $arguments[0] -ceq '--bootstrap-cleanup'
    $installedOnly = $false
    $operationId = $null
    if ($bootstrap -or $cleanup) {
        if ($bootstrap -and $arguments.Count -eq 2 -and $arguments[1] -ceq '--installed-only') { $installedOnly = $true }
        elseif ($arguments.Count -eq 3 -and $arguments[1] -ceq '--operation-id' -and
            $arguments[2] -cmatch '\A[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}\z') {
            $operationId = $arguments[2]
        } elseif (-not ($bootstrap -and $arguments.Count -eq 1)) { Stop-Stack 'invalid bootstrap control arguments' }
    } elseif (@($arguments | Where-Object { $_ -match '^--(bootstrap-json|bootstrap-cleanup|installed-only|operation-id)(=|$)' }).Count) {
        Stop-Stack 'invalid bootstrap control arguments'
    }
    $onWindows = $PSVersionTable.PSVersion.Major -lt 6 -or $IsWindows
    if ($onWindows) {
        if ($installedOnly) { Stop-Stack 'installed-only validation is unsupported on Windows' }
        $arch = if ($env:PROCESSOR_ARCHITEW6432) { $env:PROCESSOR_ARCHITEW6432 } else { $env:PROCESSOR_ARCHITECTURE }
        $target = @{ AMD64 = 'win32-x64' }[$arch]
        $cacheBase = $env:LOCALAPPDATA
    } else {
        $os = if ($IsMacOS) { 'darwin' } else { 'linux' }
        $machine = (& uname -m).Trim()
        $target = @{ x86_64 = "$os-x64"; amd64 = "$os-x64"; arm64 = "$os-arm64"; aarch64 = "$os-arm64" }[$machine]
        $cacheBase = if ($env:XDG_CACHE_HOME) { $env:XDG_CACHE_HOME } else { Join-Path $HOME '.cache' }
        $script:Owner = (& id -u).Trim()
    }
    if (-not $target -or -not $StackKits.ContainsKey($target)) { Stop-Stack 'release has no kit for this platform' }
    $kit = $StackKits[$target]; $pin = $StackBootstrap[$target]
    $root = Get-KitRoot $onWindows $cacheBase
    $final = Join-Path $root $kit
    $runtimeRoot = Join-Path $root 'python'
    $runtimeFinal = Join-Path $runtimeRoot $pin.rt_kit
    if ($cleanup) { Remove-OperationStage; exit 0 }
    $rootValid = $false
    $kitValid = $false
    $runtimeValid = $false
    try { Assert-Root; $rootValid = $true } catch { }
    if ($rootValid) {
        try { Assert-Kit $final; $kitValid = $true } catch { }
        try { Assert-PrivateDir $runtimeRoot; Assert-Runtime $runtimeFinal; $runtimeValid = $true } catch { }
    }
    if (-not ($kitValid -and $runtimeValid)) {
        if ($installedOnly) { Stop-Stack 'installed kit validation failed' }
        Ensure-PrivateDirectory $root
        Assert-Root
        if (-not $kitValid) { Install-Kit }
        if (-not $runtimeValid) {
            Ensure-PrivateDirectory $runtimeRoot
            Assert-PrivateDir $runtimeRoot
            Install-Runtime
        }
    }
    # An auto npm race selects only this script's kit tarball. Do not force that result onto
    # the child: Python probes npm, PyPI and the model-hub data plane itself.
    if ($script:forcedRegion -cin @('cn', 'global')) {
        $env:SIMPLEX_REGION = $script:forcedRegion
    } else {
        $env:SIMPLEX_REGION = 'auto'
    }
    if ($bootstrap) {
        $exitCode = Invoke-Native (Join-Path $runtimeFinal $pin.python) @('-I', '-B', (Join-Path $final 'kit.py'), 'describe', $StackVersion, $target, $StackSourceCommit, $kit, $pin.manifest, $pin.python, $pin.modules, $runtimeFinal, $pin.rt_kit, $pin.rt_manifest)
    } else {
        if ($arguments.Count -eq 0) { $arguments = @('--help') }
        $exitCode = Invoke-Native (Join-Path $runtimeFinal $pin.python) (@('-I', '-B', (Join-Path $final 'kit.py'), 'run', 'stack') + $arguments)
    }
    exit $exitCode
} catch {
    $message = if ($_.Exception.Data['StackError']) { $_.Exception.Message } else { 'bootstrap validation or preparation failed' }
    [Console]::Error.WriteLine("stack.ps1: $message")
    exit 2
}
