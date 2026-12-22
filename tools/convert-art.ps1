# 把生成的原图裁剪 / 缩放 / 压缩成 web/img 下的成品贴图
Add-Type -AssemblyName System.Drawing

$src = Join-Path $env:TEMP "miniarcade-art"
$dst = Join-Path $PSScriptRoot "..\web\img"
if (-not (Test-Path $dst)) { New-Item -ItemType Directory -Force -Path $dst | Out-Null }

function Save-Jpeg {
  param($Bitmap, $Path, [int]$Quality = 82)
  $codec = [System.Drawing.Imaging.ImageCodecInfo]::GetImageEncoders() | Where-Object { $_.MimeType -eq "image/jpeg" }
  $ep = New-Object System.Drawing.Imaging.EncoderParameters(1)
  $ep.Param[0] = New-Object System.Drawing.Imaging.EncoderParameter([System.Drawing.Imaging.Encoder]::Quality, $Quality)
  $Bitmap.Save($Path, $codec, $ep)
  $ep.Dispose()
}

function Convert-Image {
  param(
    [string]$In, [string]$Out,
    [int]$W, [int]$H,
    [double]$Crop = 1.0,      # 1.0 = 整张；0.9 = 居中裁掉四周
    [double]$Saturation = 1.0,
    [double]$Brightness = 1.0,
    [int]$Quality = 82
  )
  $img = [System.Drawing.Image]::FromFile($In)
  $sw = [int]($img.Width * $Crop)
  $sh = [int]($img.Height * $Crop)
  $sx = [int](($img.Width - $sw) / 2)
  $sy = [int](($img.Height - $sh) / 2)

  $bmp = New-Object System.Drawing.Bitmap($W, $H)
  $g = [System.Drawing.Graphics]::FromImage($bmp)
  $g.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
  $g.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::HighQuality
  $g.PixelOffsetMode = [System.Drawing.Drawing2D.PixelOffsetMode]::HighQuality

  $ia = New-Object System.Drawing.Imaging.ImageAttributes
  if ($Saturation -ne 1.0 -or $Brightness -ne 1.0) {
    $s = $Saturation
    $b = $Brightness
    $m = New-Object System.Drawing.Imaging.ColorMatrix
    $m.Matrix00 = 0.3086 * (1 - $s) + $s
    $m.Matrix01 = 0.3086 * (1 - $s)
    $m.Matrix02 = 0.3086 * (1 - $s)
    $m.Matrix10 = 0.6094 * (1 - $s)
    $m.Matrix11 = 0.6094 * (1 - $s) + $s
    $m.Matrix12 = 0.6094 * (1 - $s)
    $m.Matrix20 = 0.0820 * (1 - $s)
    $m.Matrix21 = 0.0820 * (1 - $s)
    $m.Matrix22 = 0.0820 * (1 - $s) + $s
    $m.Matrix33 = 1
    $m.Matrix44 = $b
    $ia.SetColorMatrix($m)
  }
  $rect = New-Object System.Drawing.Rectangle(0, 0, $W, $H)
  $g.DrawImage($img, $rect, $sx, $sy, $sw, $sh, [System.Drawing.GraphicsUnit]::Pixel, $ia)
  $g.Dispose(); $ia.Dispose(); $img.Dispose()

  Save-Jpeg -Bitmap $bmp -Path $Out -Quality $Quality
  $bmp.Dispose()
  $len = (Get-Item $Out).Length
  "{0,-22} {1,5}x{2,-5} {3,7:N1} KB" -f (Split-Path $Out -Leaf), $W, $H, ($len / 1KB)
}

# 棋盘灰砖底纹：降饱和 + 略暗，贴合现有灰砖棋盘
Convert-Image -In "$src\board-brick.jpg" -Out "$dst\board-brick.jpg" -W 512 -H 512 -Saturation 0.35 -Brightness 0.92 -Quality 80
# 地道门楼：居中裁掉外圈留白
Convert-Image -In "$src\ludo-gate.jpg"   -Out "$dst\ludo-gate.jpg"   -W 512 -H 512 -Crop 0.86 -Quality 82
# 首页背景
Convert-Image -In "$src\home-bg.jpg"     -Out "$dst\home-bg.jpg"     -W 1600 -H 900 -Quality 78
# UNO 牌面：裁掉外框与白色圆角，只留牌面
foreach ($c in @("r","y","g","b","w")) {
  Convert-Image -In "$src\card-$c.jpg" -Out "$dst\card-face-$c.jpg" -W 240 -H 336 -Crop 0.90 -Quality 82
}
