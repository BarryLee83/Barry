$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Drawing

$root = Split-Path -Parent $PSScriptRoot
$assets = Join-Path $root 'src\renderer\assets'
New-Item -ItemType Directory -Force -Path $assets | Out-Null
$pngPath = Join-Path $assets 'icon.png'
$icoPath = Join-Path $root 'build\icon.ico'
New-Item -ItemType Directory -Force -Path (Split-Path -Parent $icoPath) | Out-Null

$size = 256
$bmp = New-Object System.Drawing.Bitmap($size, $size)
$g = [System.Drawing.Graphics]::FromImage($bmp)
$g.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::AntiAlias
$g.Clear([System.Drawing.Color]::Transparent)

function New-RoundedPath([float]$x, [float]$y, [float]$w, [float]$h, [float]$r) {
  $p = New-Object System.Drawing.Drawing2D.GraphicsPath
  $d = $r * 2
  $p.AddArc($x, $y, $d, $d, 180, 90)
  $p.AddArc($x + $w - $d, $y, $d, $d, 270, 90)
  $p.AddArc($x + $w - $d, $y + $h - $d, $d, $d, 0, 90)
  $p.AddArc($x, $y + $h - $d, $d, $d, 90, 90)
  $p.CloseFigure()
  return $p
}

$bgPath = New-RoundedPath 8 8 240 240 52
$bgBrush = New-Object System.Drawing.Drawing2D.LinearGradientBrush(
  (New-Object System.Drawing.Point(8, 8)),
  (New-Object System.Drawing.Point(248, 248)),
  [System.Drawing.Color]::FromArgb(255, 8, 14, 26),
  [System.Drawing.Color]::FromArgb(255, 20, 34, 62)
)
$g.FillPath($bgBrush, $bgPath)

$borderPen = New-Object System.Drawing.Pen([System.Drawing.Color]::FromArgb(140, 39, 224, 255), 5)
$g.DrawPath($borderPen, $bgPath)

$cyan = New-Object System.Drawing.Pen([System.Drawing.Color]::FromArgb(255, 39, 224, 255), 17)
$cyan.StartCap = [System.Drawing.Drawing2D.LineCap]::Round
$cyan.EndCap = [System.Drawing.Drawing2D.LineCap]::Round
$cyan.LineJoin = [System.Drawing.Drawing2D.LineJoin]::Round

$magenta = New-Object System.Drawing.Pen([System.Drawing.Color]::FromArgb(255, 255, 63, 216), 17)
$magenta.StartCap = [System.Drawing.Drawing2D.LineCap]::Round
$magenta.EndCap = [System.Drawing.Drawing2D.LineCap]::Round
$magenta.LineJoin = [System.Drawing.Drawing2D.LineJoin]::Round

$g.DrawLine($cyan, 66, 96, 178, 96)
$g.DrawLines($cyan, [System.Drawing.Point[]]@(
  (New-Object System.Drawing.Point(150, 66)),
  (New-Object System.Drawing.Point(186, 96)),
  (New-Object System.Drawing.Point(150, 126))
))

$g.DrawLine($magenta, 190, 160, 78, 160)
$g.DrawLines($magenta, [System.Drawing.Point[]]@(
  (New-Object System.Drawing.Point(106, 130)),
  (New-Object System.Drawing.Point(70, 160)),
  (New-Object System.Drawing.Point(106, 190))
))

$bmp.Save($pngPath, [System.Drawing.Imaging.ImageFormat]::Png)

# Build a multi-size ICO (16..256). Entries are uncompressed 32bpp DIBs, which
# every Windows version and tool understands; PNG-compressed entries confuse
# GDI's Icon class and older shell code.
function Get-IconDib([System.Drawing.Bitmap]$source, [int]$size) {
  $bmp32 = New-Object System.Drawing.Bitmap($size, $size, [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
  $g32 = [System.Drawing.Graphics]::FromImage($bmp32)
  $g32.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
  $g32.PixelOffsetMode = [System.Drawing.Drawing2D.PixelOffsetMode]::HighQuality
  $g32.CompositingQuality = [System.Drawing.Drawing2D.CompositingQuality]::HighQuality
  $g32.Clear([System.Drawing.Color]::Transparent)
  $g32.DrawImage($source, 0, 0, $size, $size)
  $g32.Dispose()

  $rect = New-Object System.Drawing.Rectangle(0, 0, $size, $size)
  $locked = $bmp32.LockBits($rect, [System.Drawing.Imaging.ImageLockMode]::ReadOnly, [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
  try {
    $stride = $locked.Stride
    $pixels = New-Object byte[] ($stride * $size)
    [System.Runtime.InteropServices.Marshal]::Copy($locked.Scan0, $pixels, 0, $pixels.Length)
  } finally {
    $bmp32.UnlockBits($locked)
  }

  $maskRow = [int]([Math]::Floor(($size + 31) / 32) * 4)
  $xorSize = $size * $size * 4
  $maskSize = $maskRow * $size

  $ms = New-Object System.IO.MemoryStream
  $bw = New-Object System.IO.BinaryWriter($ms)
  try {
    $bw.Write([uint32]40)
    $bw.Write([int32]$size)
    $bw.Write([int32]($size * 2))
    $bw.Write([uint16]1)
    $bw.Write([uint16]32)
    $bw.Write([uint32]0)
    $bw.Write([uint32]($xorSize + $maskSize))
    $bw.Write([int32]0)
    $bw.Write([int32]0)
    $bw.Write([uint32]0)
    $bw.Write([uint32]0)
    for ($y = $size - 1; $y -ge 0; $y--) {
      $bw.Write($pixels, $y * $stride, $size * 4)
    }
    $zeroRow = New-Object byte[] $maskRow
    for ($y = 0; $y -lt $size; $y++) { $bw.Write($zeroRow) }
    $bw.Flush()
    $bytes = $ms.ToArray()
  } finally {
    $bw.Dispose()
    $ms.Dispose()
    $bmp32.Dispose()
  }
  return ,$bytes
}

$sizes = @(16, 24, 32, 48, 64, 128, 256)
$images = @()
foreach ($s in $sizes) {
  $images += ,@{ Size = $s; Bytes = (Get-IconDib -source $bmp -size $s) }
}

$fs = [System.IO.File]::Open($icoPath, [System.IO.FileMode]::Create)
$bw = New-Object System.IO.BinaryWriter($fs)
$bw.Write([UInt16]0)
$bw.Write([UInt16]1)
$bw.Write([UInt16]$images.Count)
$offset = 6 + (16 * $images.Count)
foreach ($img in $images) {
  $dim = if ($img.Size -ge 256) { 0 } else { $img.Size }
  $bw.Write([Byte]$dim)
  $bw.Write([Byte]$dim)
  $bw.Write([Byte]0)
  $bw.Write([Byte]0)
  $bw.Write([UInt16]1)
  $bw.Write([UInt16]32)
  $bw.Write([UInt32]$img.Bytes.Length)
  $bw.Write([UInt32]$offset)
  $offset += $img.Bytes.Length
}
foreach ($img in $images) {
  $bw.Write([Byte[]]$img.Bytes)
}
$bw.Flush()
$bw.Close()
$fs.Close()

# The renderer/window also uses icon.ico so Windows gets the full multi-size set.
Copy-Item -LiteralPath $icoPath -Destination (Join-Path $assets 'icon.ico') -Force

$g.Dispose()
$bmp.Dispose()

Write-Output "Wrote $pngPath"
Write-Output "Wrote $icoPath"
