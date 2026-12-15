# Sync the app/tray/window icons from favicon.svg using GDI+. No browser or
# third-party rasterizer required.
#
# The SVG is rendered as-is: optional rounded-rect background (solid or linear
# gradient), optional feGaussianBlur drop shadow, clip path and path geometry
# (M/L/C/Z). Coordinates are mapped from the SVG viewBox, so favicon.svg can
# change size freely. A plain single-path black SVGs keeps working.
#
# Outputs (all full-colour, matching favicon.svg):
#   src/renderer/public/favicon.svg   favicon.svg cropped to its artwork bounds
#   build/icon.png                    512x512 source / Linux icon
#   build/icon.ico                    multi-size (16/24/32/48/64/128/256) for Windows
#   build/tray-32.png                 32x32 tray icon
#   build/window-icon.png             256x256 window icon (title bar / taskbar)
#   src/main/index.ts                 embedded TRAY_ICON_DATA_URL / WINDOW_ICON_DATA_URL
#
# Run from the repo root:  pwsh scripts/generate-icons.ps1

$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Drawing.Common

Add-Type -ReferencedAssemblies System.Drawing.Common, System.Drawing.Primitives, System.Runtime.InteropServices, System.Drawing -TypeDefinition @'
using System;
using System.Drawing;
using System.Drawing.Imaging;
using System.Runtime.InteropServices;

public static class IconShadow
{
    public static void BlurAlpha(Bitmap bmp, double sigma)
    {
        if (sigma <= 0.01) return;
        int w = bmp.Width, h = bmp.Height;
        int radius = (int)Math.Ceiling(sigma * 3.0);
        double[] kernel = new double[2 * radius + 1];
        double sum = 0;
        for (int i = -radius; i <= radius; i++)
        {
            double v = Math.Exp(-(i * i) / (2 * sigma * sigma));
            kernel[i + radius] = v;
            sum += v;
        }
        for (int i = 0; i < kernel.Length; i++) kernel[i] /= sum;

        BitmapData data = bmp.LockBits(new Rectangle(0, 0, w, h), ImageLockMode.ReadWrite, PixelFormat.Format32bppArgb);
        try
        {
            int stride = data.Stride;
            byte[] buf = new byte[stride * h];
            Marshal.Copy(data.Scan0, buf, 0, buf.Length);
            double[] a = new double[w * h];
            for (int y = 0; y < h; y++)
                for (int x = 0; x < w; x++)
                    a[y * w + x] = buf[y * stride + x * 4 + 3];

            double[] tmp = new double[w * h];
            for (int y = 0; y < h; y++)
                for (int x = 0; x < w; x++)
                {
                    double s = 0;
                    for (int k = -radius; k <= radius; k++)
                    {
                        int xx = x + k;
                        double v = (xx < 0 || xx >= w) ? 0 : a[y * w + xx];
                        s += v * kernel[k + radius];
                    }
                    tmp[y * w + x] = s;
                }
            for (int x = 0; x < w; x++)
                for (int y = 0; y < h; y++)
                {
                    double s = 0;
                    for (int k = -radius; k <= radius; k++)
                    {
                        int yy = y + k;
                        double v = (yy < 0 || yy >= h) ? 0 : tmp[yy * w + x];
                        s += v * kernel[k + radius];
                    }
                    a[y * w + x] = s;
                }

            for (int y = 0; y < h; y++)
                for (int x = 0; x < w; x++)
                {
                    int idx = y * stride + x * 4;
                    buf[idx] = 0;
                    buf[idx + 1] = 0;
                    buf[idx + 2] = 0;
                    buf[idx + 3] = (byte)Math.Round(Math.Max(0, Math.Min(255, a[y * w + x])));
                }
            Marshal.Copy(buf, 0, data.Scan0, buf.Length);
        }
        finally
        {
            bmp.UnlockBits(data);
        }
    }
}
'@

$root = Split-Path -Parent $PSScriptRoot
$svgPath = Join-Path $root 'favicon.svg'
$buildDir = Join-Path $root 'build'
$tmpDir = Join-Path $root '.tmp-icons\png'
New-Item -ItemType Directory -Force -Path $buildDir, $tmpDir | Out-Null

$svg = Get-Content -LiteralPath $svgPath -Raw

# ── Parse viewBox ───────────────────────────────────────────────────────────
$vb = [regex]::Match($svg, '<svg\b[^>]*\bviewBox="([^"]+)"')
if (-not $vb.Success) { throw 'No viewBox on <svg> in favicon.svg' }
$vbParts = $vb.Groups[1].Value -split '[\s,]+'
$vbX = [double]$vbParts[0]; $vbY = [double]$vbParts[1]
$vbW = [double]$vbParts[2]; $vbH = [double]$vbParts[3]

# ── Parse background rect (optional) ────────────────────────────────────────
$bg = $null
foreach ($rm in [regex]::Matches($svg, '<rect\b[^>]*>')) {
  $tag = $rm.Value
  if ($tag -notmatch '\bfill="([^"]+)"') { continue }
  $fill = $Matches[1]
  if ($fill -eq 'none') { continue }
  $bx = 0.0; $by = 0.0; $bw = $vbW; $bh = $vbH; $brx = 0.0
  if ($tag -match '\bx="([^"]+)"') { $bx = [double]$Matches[1] }
  if ($tag -match '\by="([^"]+)"') { $by = [double]$Matches[1] }
  if ($tag -match '\bwidth="([^"]+)"') { $bw = [double]$Matches[1] }
  if ($tag -match '\bheight="([^"]+)"') { $bh = [double]$Matches[1] }
  if ($tag -match '\brx="([^"]+)"') { $brx = [double]$Matches[1] }
  $bg = @{ x = $bx; y = $by; w = $bw; h = $bh; rx = $brx; fill = $fill }
}
# Prefer the filled rect (background), fall back to nothing.
if ($null -ne $bg -and $bg.fill -notmatch '^url\(') {
  # solid colour background
  $bgColor = [System.Drawing.ColorTranslator]::FromHtml($bg.fill)
  $bgGradient = $null
} elseif ($null -ne $bg) {
  $gradId = [regex]::Match($bg.fill, '^url\(#([^)]+)\)$').Groups[1].Value
  $gradMatch = [regex]::Match($svg, '<linearGradient\b[^>]*\bid="' + [regex]::Escape($gradId) + '"[^>]*>(.*?)</linearGradient>', 'Singleline')
  if (-not $gradMatch.Success) { throw "Linear gradient '$gradId' referenced by background rect not found" }
  $gradTag = [regex]::Match($svg, '<linearGradient\b[^>]*\bid="' + [regex]::Escape($gradId) + '"[^>]*>').Value
  $gx1 = if ($gradTag -match '\bx1="([^"]+)"') { $Matches[1] } else { '0%' }
  $gy1 = if ($gradTag -match '\by1="([^"]+)"') { $Matches[1] } else { '0%' }
  $gx2 = if ($gradTag -match '\bx2="([^"]+)"') { $Matches[1] } else { '100%' }
  $gy2 = if ($gradTag -match '\by2="([^"]+)"') { $Matches[1] } else { '0%' }
  $gradUnits = if ($gradTag -match '\bgradientUnits="([^"]+)"') { $Matches[1] } else { 'objectBoundingBox' }

  function Convert-GradCoord([string]$v, [double]$origin, [double]$length, [string]$units, [double]$viewport) {
    if ($v.EndsWith('%')) {
      $fraction = [double]$v.TrimEnd('%') / 100.0
      if ($units -eq 'userSpaceOnUse') { return $fraction * $viewport }
      return $origin + $fraction * $length
    }
    $num = [double]$v
    if ($units -eq 'userSpaceOnUse') { return $num }
    return $origin + $num * $length
  }
  $gStartX = Convert-GradCoord $gx1 $bg.x $bg.w $gradUnits $vbW
  $gStartY = Convert-GradCoord $gy1 $bg.y $bg.h $gradUnits $vbH
  $gEndX = Convert-GradCoord $gx2 $bg.x $bg.w $gradUnits $vbW
  $gEndY = Convert-GradCoord $gy2 $bg.y $bg.h $gradUnits $vbH

  $colors = New-Object System.Collections.Generic.List[System.Drawing.Color]
  $positions = New-Object System.Collections.Generic.List[float]
  foreach ($sm in [regex]::Matches($gradMatch.Groups[1].Value, '<stop\b[^>]*>')) {
    $stag = $sm.Value
    if ($stag -notmatch '\boffset="([^"]+)"') { continue }
    $off = $Matches[1]
    $pos = if ($off.EndsWith('%')) { [double]$off.TrimEnd('%') / 100.0 } else { [double]$off }
    $color = if ($stag -match '\bstop-color="([^"]+)"') { $Matches[1] } else { '#000000' }
    $opacity = if ($stag -match '\bstop-opacity="([^"]+)"') { [double]$Matches[1] } else { 1.0 }
    $c = [System.Drawing.ColorTranslator]::FromHtml($color)
    $colors.Add([System.Drawing.Color]::FromArgb([int][Math]::Round($c.A * $opacity), $c.R, $c.G, $c.B))
    $positions.Add([single]$pos)
  }
  if ($colors.Count -lt 2) { throw "Linear gradient '$gradId' needs at least 2 stops" }
  $bgGradient = @{
    startX = $gStartX; startY = $gStartY
    endX   = $gEndX; endY = $gEndY
    colors = $colors.ToArray(); positions = $positions.ToArray()
  }
} else {
  $bgColor = $null; $bgGradient = $null
}

# ── Parse clip path rect (optional) ─────────────────────────────────────────
$clip = $null
$clipMatch = [regex]::Match($svg, '<clipPath\b[^>]*>\s*<rect\b([^>]*?)/?>')
if ($clipMatch.Success) {
  $ct = $clipMatch.Groups[1].Value
  $clip = @{
    x  = if ($ct -match '\bx="([^"]+)"') { [double]$Matches[1] } else { 0.0 }
    y  = if ($ct -match '\by="([^"]+)"') { [double]$Matches[1] } else { 0.0 }
    w  = if ($ct -match '\bwidth="([^"]+)"') { [double]$Matches[1] } else { $vbW }
    h  = if ($ct -match '\bheight="([^"]+)"') { [double]$Matches[1] } else { $vbH }
    rx = if ($ct -match '\brx="([^"]+)"') { [double]$Matches[1] } else { 0.0 }
  }
}

# ── Parse drop shadow (feGaussianBlur + final feColorMatrix alpha) ──────────
$shadowSigma = 0.0
$shadowOpacity = 0.0
$blurMatch = [regex]::Match($svg, '<feGaussianBlur\b[^>]*\bstdDeviation="([^"]+)"')
if ($blurMatch.Success) {
  $shadowSigma = [double](($blurMatch.Groups[1].Value -split '[\s,]+')[0])
  $cm = [regex]::Matches($svg, '<feColorMatrix\b[^>]*\bvalues="([^"]+)"')
  if ($cm.Count -gt 0) {
    $parts = $cm[$cm.Count - 1].Groups[1].Value -split '[\s,]+'
    if ($parts.Length -ge 20) { $shadowOpacity = [double]$parts[18] }
  }
}

# ── Parse the icon path ─────────────────────────────────────────────────────
$pathMatch = [regex]::Match($svg, '<path\b[^>]*\bd="([^"]*)"')
if (-not $pathMatch.Success) { throw 'No <path d="..."> found in SVG' }
$pathTag = [regex]::Match($svg, '<path\b[^>]*>').Value
$pathFill = if ($pathTag -match '\bfill="([^"]+)"' -and $Matches[1] -ne 'none') { $Matches[1] } else { '#000000' }
if ($pathFill -match '^url\(') { throw 'Gradient-filled icon path is not supported by generate-icons.ps1' }
$pathColor = [System.Drawing.ColorTranslator]::FromHtml($pathFill)

$d = $pathMatch.Groups[1].Value
$tokens = [regex]::Matches($d, '([MmLlCcSsQqTtAaHhVvZz])|([-+]?(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?)')
$cmds = New-Object System.Collections.Generic.List[object]
$current = $null
foreach ($t in $tokens) {
  if ($t.Groups[1].Success) {
    if ($null -ne $current) { $cmds.Add($current) }
    $current = [pscustomobject]@{ cmd = $t.Groups[1].Value; args = New-Object System.Collections.Generic.List[double] }
  } else {
    $current.args.Add([double]$t.Groups[2].Value)
  }
}
if ($null -ne $current) { $cmds.Add($current) }

foreach ($c in $cmds) {
  $a = $c.args
  switch -CaseSensitive ($c.cmd) {
    'M' { if ($a.Count -ne 2) { throw 'Unsupported M command with implicit repeated args' } }
    'L' { if ($a.Count -ne 2) { throw 'Unsupported L command with implicit repeated args' } }
    'C' { if ($a.Count -ne 6) { throw 'Unsupported C command with implicit repeated args' } }
    'Z' { }
    default { throw "Unsupported SVG path command: $($c.cmd)" }
  }
}

function New-IconPath {
  $gp = New-Object System.Drawing.Drawing2D.GraphicsPath
  $gp.FillMode = [System.Drawing.Drawing2D.FillMode]::Alternate
  $cx = 0.0; $cy = 0.0
  $first = $true
  foreach ($c in $cmds) {
    $a = $c.args
    switch -CaseSensitive ($c.cmd) {
      'M' { if (-not $first) { $gp.StartFigure() }; $first = $false; $cx = $a[0]; $cy = $a[1] }
      'L' { $gp.AddLine([single]$cx, [single]$cy, [single]$a[0], [single]$a[1]); $cx = $a[0]; $cy = $a[1] }
      'C' { $gp.AddBezier([single]$cx, [single]$cy, [single]$a[0], [single]$a[1], [single]$a[2], [single]$a[3], [single]$a[4], [single]$a[5]); $cx = $a[4]; $cy = $a[5] }
      'Z' { $gp.CloseFigure() }
    }
  }
  return $gp
}

function New-RoundedRectPath([double]$x, [double]$y, [double]$w, [double]$h, [double]$r) {
  $p = New-Object System.Drawing.Drawing2D.GraphicsPath
  $r = [Math]::Max(0.0, [Math]::Min($r, [Math]::Min($w, $h) / 2.0))
  if ($r -le 0) {
    $p.AddRectangle((New-Object System.Drawing.RectangleF([single]$x, [single]$y, [single]$w, [single]$h)))
  } else {
    $d = 2 * $r
    $p.AddArc([single]$x, [single]$y, [single]$d, [single]$d, 180, 90)
    $p.AddArc([single]($x + $w - $d), [single]$y, [single]$d, [single]$d, 270, 90)
    $p.AddArc([single]($x + $w - $d), [single]($y + $h - $d), [single]$d, [single]$d, 0, 90)
    $p.AddArc([single]$x, [single]($y + $h - $d), [single]$d, [single]$d, 90, 90)
    $p.CloseFigure()
  }
  return $p
}

$iconPath = New-IconPath
$clipPath = if ($null -ne $clip) { New-RoundedRectPath $clip.x $clip.y $clip.w $clip.h $clip.rx } else { $null }
$bgPath = if ($null -ne $bg) { New-RoundedRectPath $bg.x $bg.y $bg.w $bg.h $bg.rx } else { $null }

# Crop to the artwork bounds (the clipped/background shape) so generated icons
# fill their canvas instead of inheriting the SVG's transparent shadow margin.
if ($null -ne $clip) {
  $contentX = $clip.x; $contentY = $clip.y; $contentW = $clip.w; $contentH = $clip.h
} elseif ($null -ne $bg) {
  $contentX = $bg.x; $contentY = $bg.y; $contentW = $bg.w; $contentH = $bg.h
} else {
  $contentX = $vbX; $contentY = $vbY; $contentW = $vbW; $contentH = $vbH
}

function Set-IconTransform([System.Drawing.Graphics]$graphics, [double]$scale) {
  $matrix = New-Object System.Drawing.Drawing2D.Matrix(
    [single]$scale, [single]0, [single]0, [single]$scale,
    [single](-$contentX * $scale), [single](-$contentY * $scale)
  )
  $graphics.Transform = $matrix
  $matrix.Dispose()
}

function Save-Icon([int]$size, [string]$path) {
  $scale = $size / [Math]::Max($contentW, $contentH)
  $bmp = New-Object System.Drawing.Bitmap($size, $size, [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
  $g = [System.Drawing.Graphics]::FromImage($bmp)
  $g.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::AntiAlias
  $g.PixelOffsetMode = [System.Drawing.Drawing2D.PixelOffsetMode]::HighQuality
  $g.Clear([System.Drawing.Color]::Transparent)
  Set-IconTransform $g $scale

  $sourceClip = if ($null -ne $clipPath) { $clipPath } else { $null }
  $shapeForShadow = if ($null -ne $sourceClip) { $sourceClip } elseif ($null -ne $bgPath) { $bgPath } else { $null }

  # Drop shadow: blurred silhouette of the clipped shape at shadowOpacity, behind everything.
  if ($shadowSigma -gt 0 -and $shadowOpacity -gt 0 -and $null -ne $shapeForShadow) {
    $shadowBmp = New-Object System.Drawing.Bitmap($size, $size, [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
    $sg = [System.Drawing.Graphics]::FromImage($shadowBmp)
    $sg.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::AntiAlias
    $sg.Clear([System.Drawing.Color]::Transparent)
    Set-IconTransform $sg $scale
    $shadowAlpha = [int][Math]::Round(255 * $shadowOpacity)
    $shadowBrush = New-Object System.Drawing.SolidBrush([System.Drawing.Color]::FromArgb($shadowAlpha, 0, 0, 0))
    $sg.FillPath($shadowBrush, $shapeForShadow)
    $shadowBrush.Dispose(); $sg.Dispose()
    [IconShadow]::BlurAlpha($shadowBmp, $shadowSigma * $scale)
    $g.ResetTransform()
    $g.DrawImage($shadowBmp, 0, 0)
    $shadowBmp.Dispose()
    Set-IconTransform $g $scale
  }

  if ($null -ne $sourceClip) { $g.SetClip($sourceClip) }

  # Background (solid or linear gradient).
  if ($null -ne $bg) {
    if ($null -ne $bgGradient) {
      $p1 = New-Object System.Drawing.PointF([single]$bgGradient.startX, [single]$bgGradient.startY)
      $p2 = New-Object System.Drawing.PointF([single]$bgGradient.endX, [single]$bgGradient.endY)
      $brush = New-Object System.Drawing.Drawing2D.LinearGradientBrush($p1, $p2, $bgGradient.colors[0], $bgGradient.colors[1])
      $cb = New-Object System.Drawing.Drawing2D.ColorBlend
      $cb.Colors = $bgGradient.colors
      $cb.Positions = $bgGradient.positions
      $brush.InterpolationColors = $cb
      $g.FillPath($brush, $bgPath)
      $brush.Dispose()
    } elseif ($null -ne $bgColor) {
      $brush = New-Object System.Drawing.SolidBrush($bgColor)
      $g.FillPath($brush, $bgPath)
      $brush.Dispose()
    }
  }

  # Icon path.
  $brush = New-Object System.Drawing.SolidBrush($pathColor)
  $g.FillPath($brush, $iconPath)
  $brush.Dispose()

  $g.ResetClip()
  $g.Dispose()
  $bmp.Save($path, [System.Drawing.Imaging.ImageFormat]::Png)
  $bmp.Dispose()
}

# 1) Render all needed sizes.
$sizes = @(512, 256, 128, 64, 48, 32, 24, 16)
$png = @{}
foreach ($s in $sizes) {
  $p = Join-Path $tmpDir ("icon_{0}.png" -f $s)
  Save-Icon $s $p
  $png[$s] = $p
}

# 2) build/icon.png = 512.
Copy-Item -LiteralPath $png[512] -Destination (Join-Path $buildDir 'icon.png') -Force

# 3) build/icon.ico = multi-size.
$icoSizes = @(256, 128, 64, 48, 32, 24, 16)
$entries = @()
foreach ($s in $icoSizes) {
  $entries += ,@{ size = $s; bytes = [System.IO.File]::ReadAllBytes($png[$s]) }
}
$count = $entries.Count
$dataOffset = 6 + 16 * $count
$ms = New-Object System.IO.MemoryStream
$bw = New-Object System.IO.BinaryWriter($ms)
$bw.Write([uint16]0)        # reserved
$bw.Write([uint16]1)        # type: icon
$bw.Write([uint16]$count)
$offset = $dataOffset
foreach ($e in $entries) {
  $dim = [byte]$(if ($e.size -ge 256) { 0 } else { $e.size })   # 0 => 256
  $bw.Write([byte]$dim)      # width
  $bw.Write([byte]$dim)      # height
  $bw.Write([byte]0)         # color count
  $bw.Write([byte]0)         # reserved
  $bw.Write([uint16]1)       # planes
  $bw.Write([uint16]32)      # bit count (RGBA)
  $bw.Write([uint32]$e.bytes.Length)
  $bw.Write([uint32]$offset)
  $offset += $e.bytes.Length
}
foreach ($e in $entries) { $bw.Write($e.bytes) }
$bw.Flush()
[System.IO.File]::WriteAllBytes((Join-Path $buildDir 'icon.ico'), $ms.ToArray())
$bw.Dispose(); $ms.Dispose()

# 4) Tray (32) and window (256) icon copies + base64.
$trayPath = Join-Path $buildDir 'tray-32.png'
Copy-Item -LiteralPath $png[32] -Destination $trayPath -Force
$trayB64 = [Convert]::ToBase64String([System.IO.File]::ReadAllBytes($trayPath))

$windowPath = Join-Path $buildDir 'window-icon.png'
Copy-Item -LiteralPath $png[256] -Destination $windowPath -Force
$windowB64 = [Convert]::ToBase64String([System.IO.File]::ReadAllBytes($windowPath))

# 5) Keep the renderer favicon in sync, cropped to the same artwork bounds so
#    the browser tab icon is not padded down by the shadow margin.
$rendererFavicon = Join-Path $root 'src\renderer\public\favicon.svg'
$svgTag = [regex]::Match($svg, '<svg\b[^>]*>').Value
$cropViewBox = '{0} {1} {2} {3}' -f $contentX, $contentY, $contentW, $contentH
$rendererSvgTag = $svgTag -replace '\bviewBox="[^"]*"', ('viewBox="{0}"' -f $cropViewBox)
$rendererSvgTag = $rendererSvgTag -replace '\bwidth="[^"]*"', ('width="{0}"' -f $contentW)
$rendererSvgTag = $rendererSvgTag -replace '\bheight="[^"]*"', ('height="{0}"' -f $contentH)
$rendererSvg = $svg.Replace($svgTag, $rendererSvgTag)
Set-Content -LiteralPath $rendererFavicon -Value $rendererSvg -NoNewline

# 6) Update the embedded icon data URLs in the main process.
$mainPath = Join-Path $root 'src\main\index.ts'
$main = Get-Content -LiteralPath $mainPath -Raw
$trayNew = "const TRAY_ICON_DATA_URL =`n  'data:image/png;base64,$trayB64'"
$windowNew = "const WINDOW_ICON_DATA_URL =`n  'data:image/png;base64,$windowB64'"
$main = [regex]::Replace($main, "const TRAY_ICON_DATA_URL =\r?\n  'data:image/png;base64,[^']*'", { param($m) $trayNew })
$main = [regex]::Replace($main, "const WINDOW_ICON_DATA_URL =\r?\n  'data:image/png;base64,[^']*'", { param($m) $windowNew })
if (-not $main.Contains($trayNew) -or -not $main.Contains($windowNew)) {
  throw 'Failed to update TRAY_ICON_DATA_URL / WINDOW_ICON_DATA_URL in src/main/index.ts'
}
Set-Content -LiteralPath $mainPath -Value $main -NoNewline

"Wrote $buildDir\icon.png"
"Wrote $buildDir\icon.ico"
"Wrote $buildDir\tray-32.png"
"Wrote $buildDir\window-icon.png"
"Synced $rendererFavicon"
"Updated $mainPath"
