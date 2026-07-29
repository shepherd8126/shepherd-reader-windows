<#
  Generates the Shepherd Reader icon set (GDI+, no external tools).

  Design: same family as Shepherd Markdown and Shepherd PDF - rounded tile + cream
  elements + the Shepherd spark mark - but a deep indigo tile and three book spines
  instead of a single page, so "library of many books" reads instantly and the three
  apps stay distinguishable in greyscale (PDF = page with lines, Reader = shelf).

  Outputs: app.ico, favicon.ico, icon-192/256/512.png, build/icon.png (1024, for macOS), icon.svg.
#>
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Drawing
$App = Split-Path -Parent $PSScriptRoot

$TILE  = [System.Drawing.ColorTranslator]::FromHtml('#3f4a8c')  # deep indigo
$PAPER = [System.Drawing.ColorTranslator]::FromHtml('#f5f1e9')  # cream
$BACK  = [System.Drawing.ColorTranslator]::FromHtml('#d9cfbe')  # dimmer cream (recessed spine)

function New-RoundedPath([double]$x, [double]$y, [double]$w, [double]$h, [double]$r) {
  $p = New-Object System.Drawing.Drawing2D.GraphicsPath
  $d = $r * 2
  $p.AddArc($x, $y, $d, $d, 180, 90)
  $p.AddArc($x + $w - $d, $y, $d, $d, 270, 90)
  $p.AddArc($x + $w - $d, $y + $h - $d, $d, $d, 0, 90)
  $p.AddArc($x, $y + $h - $d, $d, $d, 90, 90)
  $p.CloseFigure()
  return $p
}

function New-Icon([int]$size) {
  $bmp = New-Object System.Drawing.Bitmap($size, $size, [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
  $g = [System.Drawing.Graphics]::FromImage($bmp)
  $g.SmoothingMode = 'AntiAlias'
  $g.InterpolationMode = 'HighQualityBicubic'
  $g.PixelOffsetMode = 'HighQuality'
  $s = $size / 256.0
  $tileBrush  = New-Object System.Drawing.SolidBrush $TILE
  $paperBrush = New-Object System.Drawing.SolidBrush $PAPER
  $backBrush  = New-Object System.Drawing.SolidBrush $BACK

  # tile
  $p = New-RoundedPath (8*$s) (8*$s) (240*$s) (240*$s) (56*$s)
  $g.FillPath($tileBrush, $p); $p.Dispose()

  # three spines standing on a shelf. The middle one is taller and the right one is
  # recessed, so the silhouette survives greyscale and 16px downscaling.
  $p = New-RoundedPath (62*$s) (78*$s) (34*$s) (104*$s) (8*$s)
  $g.FillPath($paperBrush, $p); $p.Dispose()

  $p = New-RoundedPath (104*$s) (62*$s) (34*$s) (120*$s) (8*$s)
  $g.FillPath($paperBrush, $p); $p.Dispose()

  if ($size -ge 32) {
    $p = New-RoundedPath (146*$s) (86*$s) (32*$s) (96*$s) (8*$s)
    $g.FillPath($backBrush, $p); $p.Dispose()
  }

  # shelf rail
  $rail = New-Object System.Drawing.Pen($PAPER, [float](10*$s))
  $rail.StartCap = 'Round'; $rail.EndCap = 'Round'
  $g.DrawLine($rail, [float](58*$s), [float](194*$s), [float](182*$s), [float](194*$s))
  $rail.Dispose()

  # the Shepherd spark (shared family mark) - omitted at tiny sizes where it turns to mush
  if ($size -ge 32) {
    $sp = New-Object System.Drawing.Pen($PAPER, [float](7*$s))
    $sp.StartCap = 'Round'; $sp.EndCap = 'Round'
    $cx = 186*$s; $cy = 70*$s; $r1 = 13*$s; $r2 = 9*$s
    $g.DrawLine($sp, [float]($cx-$r1), [float]$cy, [float]($cx+$r1), [float]$cy)
    $g.DrawLine($sp, [float]$cx, [float]($cy-$r1), [float]$cx, [float]($cy+$r1))
    $g.DrawLine($sp, [float]($cx-$r2), [float]($cy-$r2), [float]($cx+$r2), [float]($cy+$r2))
    $g.DrawLine($sp, [float]($cx+$r2), [float]($cy-$r2), [float]($cx-$r2), [float]($cy+$r2))
    $sp.Dispose()
  }

  $g.Dispose(); $tileBrush.Dispose(); $paperBrush.Dispose(); $backBrush.Dispose()
  return $bmp
}

# --- PNGs ---
foreach ($sz in 192, 256, 512) {
  $b = New-Icon $sz
  $b.Save((Join-Path $App "icon-$sz.png"), [System.Drawing.Imaging.ImageFormat]::Png)
  $b.Dispose()
}
New-Item -ItemType Directory -Force -Path (Join-Path $App 'build') | Out-Null
$b = New-Icon 1024
$b.Save((Join-Path $App 'build\icon.png'), [System.Drawing.Imaging.ImageFormat]::Png)
$b.Dispose()

# --- multi-size .ico (PNG-compressed entries) ---
function Write-Ico([string]$path, [int[]]$sizes) {
  $streams = @(); $bmps = @()
  foreach ($sz in $sizes) {
    $b = New-Icon $sz; $bmps += $b
    $ms = New-Object System.IO.MemoryStream
    $b.Save($ms, [System.Drawing.Imaging.ImageFormat]::Png)
    $streams += $ms
  }
  $fs = [System.IO.File]::Create($path)
  $bw = New-Object System.IO.BinaryWriter($fs)
  $bw.Write([uint16]0); $bw.Write([uint16]1); $bw.Write([uint16]$sizes.Count)   # ICONDIR
  $offset = 6 + (16 * $sizes.Count)
  for ($i = 0; $i -lt $sizes.Count; $i++) {
    $sz = $sizes[$i]; $len = [int]$streams[$i].Length
    $bw.Write([byte]$(if ($sz -ge 256) { 0 } else { $sz }))   # width  (0 = 256)
    $bw.Write([byte]$(if ($sz -ge 256) { 0 } else { $sz }))   # height
    $bw.Write([byte]0); $bw.Write([byte]0)                    # palette, reserved
    $bw.Write([uint16]1); $bw.Write([uint16]32)               # planes, bpp
    $bw.Write([uint32]$len); $bw.Write([uint32]$offset)
    $offset += $len
  }
  foreach ($ms in $streams) { $bw.Write($ms.ToArray()) }
  $bw.Flush(); $bw.Close(); $fs.Close()
  foreach ($ms in $streams) { $ms.Dispose() }
  foreach ($b in $bmps) { $b.Dispose() }
}
Write-Ico (Join-Path $App 'app.ico')     @(16,24,32,48,64,128,256)
Write-Ico (Join-Path $App 'favicon.ico') @(16,24,32,48,64,128,256)

# --- SVG (same geometry, for the web manifest) ---
@'
<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 256 256">
  <rect x="8" y="8" width="240" height="240" rx="56" fill="#3f4a8c"/>
  <rect x="62" y="78" width="34" height="104" rx="8" fill="#f5f1e9"/>
  <rect x="104" y="62" width="34" height="120" rx="8" fill="#f5f1e9"/>
  <rect x="146" y="86" width="32" height="96" rx="8" fill="#d9cfbe"/>
  <line x1="58" y1="194" x2="182" y2="194" stroke="#f5f1e9" stroke-width="10" stroke-linecap="round"/>
  <g stroke="#f5f1e9" stroke-width="7" stroke-linecap="round" transform="translate(186,70)">
    <line x1="-13" y1="0" x2="13" y2="0"/>
    <line x1="0" y1="-13" x2="0" y2="13"/>
    <line x1="-9" y1="-9" x2="9" y2="9"/>
    <line x1="9" y1="-9" x2="-9" y2="9"/>
  </g>
</svg>
'@ | Set-Content (Join-Path $App 'icon.svg') -Encoding UTF8

Write-Output "Icons written to $App (app.ico, favicon.ico, icon-192/256/512.png, build\icon.png, icon.svg)"
