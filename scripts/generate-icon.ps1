param([string] $SourcePath = (Join-Path $PSScriptRoot '..\assets\shellxu-icon-source.png'))

$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Drawing
$outputDirectory = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..\assets'))
$source = [Drawing.Image]::FromFile([IO.Path]::GetFullPath($SourcePath))

function New-ShellXuIconBitmap([int] $size) {
  # Convert the supplied artwork without redrawing or changing its background.
  $bitmap = [Drawing.Bitmap]::new($size, $size, [Drawing.Imaging.PixelFormat]::Format32bppArgb)
  $graphics = [Drawing.Graphics]::FromImage($bitmap)
  try {
    $graphics.Clear([Drawing.Color]::Transparent)
    $graphics.InterpolationMode = [Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
    $graphics.PixelOffsetMode = [Drawing.Drawing2D.PixelOffsetMode]::HighQuality
    $ratio = [Math]::Min($size / $source.Width, $size / $source.Height)
    $width = [single]($source.Width * $ratio)
    $height = [single]($source.Height * $ratio)
    $graphics.DrawImage($source, [Drawing.RectangleF]::new(($size - $width) / 2, ($size - $height) / 2, $width, $height))
  } finally { $graphics.Dispose() }
  return $bitmap
}

try {
  $pngPath = Join-Path $outputDirectory 'shellxu-icon.png'
  $png = New-ShellXuIconBitmap 512
  try { $png.Save($pngPath, [Drawing.Imaging.ImageFormat]::Png) }
  finally { $png.Dispose() }
  $encoded = [Convert]::ToBase64String([IO.File]::ReadAllBytes($pngPath))
  $svg = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512"><image width="512" height="512" href="data:image/png;base64,' + $encoded + '"/></svg>'
  [IO.File]::WriteAllText((Join-Path $outputDirectory 'shellxu-icon.svg'), $svg, [Text.UTF8Encoding]::new($false))

  $images = foreach ($size in @(256, 128, 64, 48, 32, 16)) {
    $bitmap = New-ShellXuIconBitmap $size
    $stream = [IO.MemoryStream]::new()
    try {
      $bitmap.Save($stream, [Drawing.Imaging.ImageFormat]::Png)
      [pscustomobject]@{ Size = $size; Bytes = $stream.ToArray() }
    } finally { $bitmap.Dispose(); $stream.Dispose() }
  }
  $iconPath = Join-Path $outputDirectory 'shellxu-icon.ico'
  $iconStream = [IO.File]::Open($iconPath, [IO.FileMode]::Create, [IO.FileAccess]::Write)
  $writer = [IO.BinaryWriter]::new($iconStream)
  try {
    $writer.Write([UInt16]0)
    $writer.Write([UInt16]1)
    $writer.Write([UInt16]$images.Count)
    $offset = 6 + 16 * $images.Count
    foreach ($entry in $images) {
      $dimension = if ($entry.Size -eq 256) { [byte]0 } else { [byte]$entry.Size }
      $writer.Write($dimension)
      $writer.Write($dimension)
      $writer.Write([byte]0)
      $writer.Write([byte]0)
      $writer.Write([UInt16]1)
      $writer.Write([UInt16]32)
      $writer.Write([UInt32]$entry.Bytes.Length)
      $writer.Write([UInt32]$offset)
      $offset += $entry.Bytes.Length
    }
    foreach ($entry in $images) { $writer.Write([byte[]]$entry.Bytes) }
  } finally { $writer.Dispose() }
  Write-Output "Created supplied-artwork PNG, SVG and multi-resolution ICO: $iconPath"
} finally { $source.Dispose() }
