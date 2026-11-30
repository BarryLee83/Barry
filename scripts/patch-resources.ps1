param(
  [Parameter(Mandatory = $true)][string]$Exe,
  [Parameter(Mandatory = $true)][string]$Icon,
  [Parameter(Mandatory = $true)][string]$FileDescription,
  [Parameter(Mandatory = $true)][string]$ProductName,
  [Parameter(Mandatory = $true)][string]$InternalName,
  [Parameter(Mandatory = $true)][string]$OriginalFilename,
  [Parameter(Mandatory = $true)][string]$FileVersion,
  [string]$CompanyName = 'SCUM MOD server Switcher',
  [string]$LegalCopyright = 'MIT License'
)

# Replace the icon group and version strings inside a copy of electron.exe.
# The portable build has no bundler, so this is what makes Explorer, the
# taskbar, Task Manager and pinned shortcuts show the real app name/icon.
#
# The API calls below are plain Win32 resource updates. rcedit would do the
# same thing, but its unsigned helper binary is blocked on machines with
# aggressive HIPS software; powershell.exe itself is allowed.

$ErrorActionPreference = 'Stop'

if (-not (Test-Path -LiteralPath $Exe)) { throw "Executable not found: $Exe" }
if (-not (Test-Path -LiteralPath $Icon)) { throw "Icon not found: $Icon" }

# Compile the P/Invoke bridge with the csc.exe that ships with Windows, then
# load it. Add-Type's own compiler is unavailable when PowerShell is launched
# by Node on this machine (Win32 1314), but csc and Add-Type -Path both work.
$csc = Join-Path $env:SystemRoot 'Microsoft.NET\Framework64\v4.0.30319\csc.exe'
if (-not (Test-Path -LiteralPath $csc)) {
  $csc = Join-Path $env:SystemRoot 'Microsoft.NET\Framework\v4.0.30319\csc.exe'
}
$source = Join-Path $PSScriptRoot 'ResUpdater.cs'
if (-not (Test-Path -LiteralPath $csc) -or -not (Test-Path -LiteralPath $source)) {
  throw 'The resource helper could not be built (csc.exe or ResUpdater.cs is missing).'
}
$helperDll = Join-Path ([System.IO.Path]::GetTempPath()) ("SCUMSwitcher.ResUpdater.{0}.dll" -f $PID)
try {
  & $csc /nologo /target:library /out:$helperDll $source | Out-Null
  if ($LASTEXITCODE -ne 0 -or -not (Test-Path -LiteralPath $helperDll)) {
    throw 'csc.exe could not compile ResUpdater.cs.'
  }
  Add-Type -Path $helperDll
} finally {
  if (Test-Path -LiteralPath $helperDll) { Remove-Item -LiteralPath $helperDll -Force -ErrorAction SilentlyContinue }
}

function New-AlignedBytes {
  param([byte[]]$Bytes)
  $pad = (4 - ($Bytes.Length % 4)) % 4
  if ($pad -eq 0) { return ,$Bytes }
  $out = New-Object byte[] ($Bytes.Length + $pad)
  [Array]::Copy($Bytes, $out, $Bytes.Length)
  return ,$out
}

function New-VsBlock {
  param(
    [string]$Key,
    [uint16]$ValueLength,
    [uint16]$Type,
    [byte[]]$Value,
    [object[]]$Children = @()
  )
  $ms = New-Object System.IO.MemoryStream
  $bw = New-Object System.IO.BinaryWriter($ms)
  try {
    $bw.Write([uint16]0)
    $bw.Write([uint16]$ValueLength)
    $bw.Write([uint16]$Type)
    $bw.Write([System.Text.Encoding]::Unicode.GetBytes($Key + [string][char]0))
    while (($ms.Length % 4) -ne 0) { $bw.Write([byte]0) }
    if ($null -ne $Value -and $Value.Length -gt 0) { $bw.Write($Value) }
    while (($ms.Length % 4) -ne 0) { $bw.Write([byte]0) }
    foreach ($child in $Children) {
      if ($null -ne $child) { $bw.Write([byte[]]$child) }
    }
    while (($ms.Length % 4) -ne 0) { $bw.Write([byte]0) }
    $bw.Flush()
    $bytes = $ms.ToArray()
    [Array]::Copy([BitConverter]::GetBytes([uint16]$bytes.Length), 0, $bytes, 0, 2)
    Write-Output -NoEnumerate $bytes
  } finally {
    $bw.Dispose()
    $ms.Dispose()
  }
}

function ConvertTo-VersionParts {
  param([string]$Text)
  $parts = @($Text.Split('.') | ForEach-Object { [int]$_ })
  while ($parts.Count -lt 4) { $parts += 0 }
  return [uint32[]]$parts
}

function New-FixedFileInfo {
  param([string]$FileVersion, [string]$ProductVersion)
  $f = ConvertTo-VersionParts $FileVersion
  $p = ConvertTo-VersionParts $ProductVersion
  $values = @(
    [Convert]::ToUInt32('FEEF04BD', 16),
    [Convert]::ToUInt32('00010000', 16),
    (([uint32]$f[0] -shl 16) -bor [uint32]$f[1]),
    (([uint32]$f[2] -shl 16) -bor [uint32]$f[3]),
    (([uint32]$p[0] -shl 16) -bor [uint32]$p[1]),
    (([uint32]$p[2] -shl 16) -bor [uint32]$p[3]),
    [uint32]0x3F,
    [uint32]0,
    [uint32]0x00040004,
    [uint32]1,
    [uint32]0,
    [uint32]0,
    [uint32]0
  )
  $ms = New-Object System.IO.MemoryStream
  $bw = New-Object System.IO.BinaryWriter($ms)
  try {
    foreach ($v in $values) { $bw.Write([uint32]$v) }
    $bw.Flush()
    Write-Output -NoEnumerate $ms.ToArray()
  } finally {
    $bw.Dispose()
    $ms.Dispose()
  }
}

function New-VersionResource {
  param(
    [string]$FileDescription,
    [string]$ProductName,
    [string]$CompanyName,
    [string]$InternalName,
    [string]$OriginalFilename,
    [string]$LegalCopyright,
    [string]$FileVersion,
    [string]$ProductVersion
  )

  $strings = [ordered]@{
    CompanyName     = $CompanyName
    FileDescription = $FileDescription
    FileVersion     = $FileVersion
    InternalName    = $InternalName
    LegalCopyright  = $LegalCopyright
    OriginalFilename = $OriginalFilename
    ProductName     = $ProductName
    ProductVersion  = $ProductVersion
  }

  $children = New-Object 'System.Collections.Generic.List[object]'
  foreach ($key in $strings.Keys) {
    $value = [string]$strings[$key]
    $valueBytes = [System.Text.Encoding]::Unicode.GetBytes($value + [string][char]0)
    $children.Add((New-VsBlock -Key $key -ValueLength ([uint16]($value.Length + 1)) -Type 1 -Value $valueBytes))
  }

  $table = New-VsBlock -Key '040904B0' -ValueLength 0 -Type 1 -Children $children.ToArray()
  $stringFileInfo = New-VsBlock -Key 'StringFileInfo' -ValueLength 0 -Type 1 -Children @(,$table)

  # Translation: en-US (0x0409), Unicode code page (0x04B0).
  $translation = New-VsBlock -Key 'Translation' -ValueLength 4 -Type 0 -Value ([byte[]](0x09, 0x04, 0xB0, 0x04))
  $varFileInfo = New-VsBlock -Key 'VarFileInfo' -ValueLength 0 -Type 1 -Children @(,$translation)

  $fixed = New-FixedFileInfo -FileVersion $FileVersion -ProductVersion $ProductVersion
  $root = New-VsBlock -Key 'VS_VERSION_INFO' -ValueLength 52 -Type 0 -Value $fixed -Children @($stringFileInfo, $varFileInfo)
  Write-Output -NoEnumerate $root
}

function Get-IconResources {
  param([string]$Path)
  $bytes = [System.IO.File]::ReadAllBytes($Path)
  if ($bytes.Length -lt 6 -or [BitConverter]::ToUInt16($bytes, 0) -ne 0 -or [BitConverter]::ToUInt16($bytes, 2) -ne 1) {
    throw "Not an .ico file: $Path"
  }
  $count = [BitConverter]::ToUInt16($bytes, 4)
  if ($count -lt 1) { throw "The .ico has no images: $Path" }

  $images = @()
  $group = New-Object System.IO.MemoryStream
  $gw = New-Object System.IO.BinaryWriter($group)
  $gw.Write([uint16]0)
  $gw.Write([uint16]1)
  $gw.Write([uint16]$count)

  $offset = 6
  for ($i = 0; $i -lt $count; $i++) {
    $width = $bytes[$offset]
    $height = $bytes[$offset + 1]
    $colorCount = $bytes[$offset + 2]
    $planes = [BitConverter]::ToUInt16($bytes, $offset + 4)
    $bitCount = [BitConverter]::ToUInt16($bytes, $offset + 6)
    $length = [BitConverter]::ToInt32($bytes, $offset + 8)
    $dataOffset = [BitConverter]::ToInt32($bytes, $offset + 12)
    $image = New-Object byte[] $length
    [Array]::Copy($bytes, $dataOffset, $image, 0, $length)
    $images += ,$image

    $gw.Write([byte]$width)
    $gw.Write([byte]$height)
    $gw.Write([byte]$colorCount)
    $gw.Write([byte]0)
    $gw.Write([uint16]$planes)
    $gw.Write([uint16]$bitCount)
    $gw.Write([uint32]$length)
    $gw.Write([uint16]($i + 1))
    $offset += 16
  }
  $gw.Flush()
  $groupBytes = $group.ToArray()
  $gw.Dispose()
  $group.Dispose()
  return @{ Images = $images; Group = $groupBytes }
}

$versionBytes = New-VersionResource `
  -FileDescription $FileDescription `
  -ProductName $ProductName `
  -CompanyName $CompanyName `
  -InternalName $InternalName `
  -OriginalFilename $OriginalFilename `
  -LegalCopyright $LegalCopyright `
  -FileVersion $FileVersion `
  -ProductVersion $FileVersion

$iconData = Get-IconResources -Path $Icon

$RT_ICON = [IntPtr]3
$RT_GROUP_ICON = [IntPtr]14
$RT_VERSION = [IntPtr]16
$LANG_EN_US = [uint16]1033

$handle = [SCUMSwitcher.ResUpdater]::BeginUpdateResource($Exe, $false)
if ($handle -eq [IntPtr]::Zero) {
  throw "BeginUpdateResource failed (Win32 $([Runtime.InteropServices.Marshal]::GetLastWin32Error()))"
}

try {
  if (-not [SCUMSwitcher.ResUpdater]::UpdateResource($handle, $RT_VERSION, [IntPtr]1, $LANG_EN_US, $versionBytes, [uint32]$versionBytes.Length)) {
    throw "Updating RT_VERSION failed (Win32 $([Runtime.InteropServices.Marshal]::GetLastWin32Error()))"
  }

  for ($i = 0; $i -lt $iconData.Images.Count; $i++) {
    $img = [byte[]]$iconData.Images[$i]
    if (-not [SCUMSwitcher.ResUpdater]::UpdateResource($handle, $RT_ICON, [IntPtr]($i + 1), $LANG_EN_US, $img, [uint32]$img.Length)) {
      throw "Updating RT_ICON #$($i + 1) failed (Win32 $([Runtime.InteropServices.Marshal]::GetLastWin32Error()))"
    }
  }

  $group = [byte[]]$iconData.Group
  if (-not [SCUMSwitcher.ResUpdater]::UpdateResource($handle, $RT_GROUP_ICON, [IntPtr]1, $LANG_EN_US, $group, [uint32]$group.Length)) {
    throw "Updating RT_GROUP_ICON failed (Win32 $([Runtime.InteropServices.Marshal]::GetLastWin32Error()))"
  }

  if (-not [SCUMSwitcher.ResUpdater]::EndUpdateResource($handle, $false)) {
    throw "EndUpdateResource failed (Win32 $([Runtime.InteropServices.Marshal]::GetLastWin32Error()))"
  }
} catch {
  [SCUMSwitcher.ResUpdater]::EndUpdateResource($handle, $true) | Out-Null
  throw
}

$info = [System.Diagnostics.FileVersionInfo]::GetVersionInfo($Exe)
if ($info.ProductName -ne $ProductName -or $info.FileDescription -ne $FileDescription) {
  throw "Resource check failed: ProductName='$($info.ProductName)' FileDescription='$($info.FileDescription)'"
}

Write-Output "Patched resources: $Exe"
Write-Output "  ProductName     : $($info.ProductName)"
Write-Output "  FileDescription : $($info.FileDescription)"
Write-Output "  FileVersion     : $($info.FileVersion)"
Write-Output "  CompanyName     : $($info.CompanyName)"
Write-Output "  Icons           : $($iconData.Images.Count)"
