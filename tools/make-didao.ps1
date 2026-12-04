Add-Type -AssemblyName System.Speech

$out = Join-Path $PSScriptRoot "..\web\audio\didao.wav"
$dir = Split-Path $out -Parent
if (-not (Test-Path $dir)) { New-Item -ItemType Directory -Force -Path $dir | Out-Null }

$s = New-Object System.Speech.Synthesis.SpeechSynthesizer
# 男声 + 降调 + 拖长音，尽量贴近老北京腔调；儿化音用"儿"字收尾
$voice = $s.GetInstalledVoices() | Where-Object { $_.VoiceInfo.Name -like "*Kangkang*" } | Select-Object -First 1
if ($voice) { $s.SelectVoice($voice.VoiceInfo.Name) }
$s.Rate = -2
$s.Volume = 100

$ssml = @'
<speak version="1.0" xmlns="http://www.w3.org/2001/10/synthesis" xml:lang="zh-CN">
  <prosody rate="-15%" pitch="-8%">地地道道儿</prosody>
  <break time="160ms"/>
  <prosody rate="-28%" pitch="-16%">地道</prosody>
</speak>
'@

$s.SetOutputToWaveFile($out)
try { $s.SpeakSsml($ssml) } catch { $s.Speak("地地道道儿，地道") }
$s.SetOutputToDefaultAudioDevice()
$s.Dispose()

$info = Get-Item $out
"生成完成: $($info.FullName)  大小: $([math]::Round($info.Length/1KB,1)) KB"
