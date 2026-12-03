<#
.SYNOPSIS
  为 AO 鸿蒙客户端（ao-harmony）零摩擦准备华为 AppGallery Connect (AGC) 手动调试签名与 Push Kit 联调材料。

.DESCRIPTION
  1. 自动定位本机 DevEco Studio 内置的 hdc.exe 与 keytool.exe（亦支持通过参数显式覆盖）。
  2. 只读检测已连接的 HarmonyOS NEXT 真机并执行 `hdc shell bm get --udid` 读取 64 位设备 UDID；
     精确过滤 `[Empty]`，显式指定 `-DeviceTarget` 未命中时立即停止采集且不枚举其他设备。
  3. 在本地已被 .gitignore 忽略的 `harmony/.sign/` 目录下，使用华为 AGC 官方要求的
     ECDSA P-256（-keyalg EC -keysize 256 -sigalg SHA256withECDSA -storetype PKCS12）生成
     `.p12` 密钥库与 `.csr` 证书请求文件；通过 `-storepass:env` 传递密码，绝不将明文密码写入命令参数或日志。
  4. 安全轮换与路径边界：
     - 全程使用 `-LiteralPath` 与 .NET 字面文件 API，杜绝 `[` `]` 通配符扩删。
     - 在独占临时目录生成并验证 `.p12` / `.csr` 成对公钥一致后，才备份旧副本并原子替换；任一步失败均完整保留旧密钥。
     - 口令二次确认严格区分大小写（`-cne`）。
     - Git 不可用时如实显示“未验证”状态；目标文件在 Git 仓库内已跟踪或未被忽略时硬拒绝写入/覆盖私钥。
  5. 比对 `.cer` 证书公钥（SubjectPublicKeyInfo DER）与当前 `.p12`/`.csr` 公钥是否一致，
     仅在公钥匹配时将其列作当前密钥对应的 AGC 权威 SHA-256 指纹，否则明确标示未匹配。
  6. 安全红线：
     - 严格支持 `-DryRun` 预览（不创建目录、不写入任何文件）。
     - 不带 `-Force` 绝不覆盖已有 `.p12` 或 `.csr` 文件。
     - 绝不修改 `harmony/AppScope/app.json5` 默认包名 `com.ao.harmony` 或任何仓库受控源码。
     - 绝不访问 `127.0.0.1:3001`。

.EXAMPLE
  # 1. 预览环境探测、真机 UDID、计划命令与 AGC 填写对照表（零写入）
  powershell -ExecutionPolicy Bypass -File .\scripts\prepare-agc-signing.ps1 -DryRun

.EXAMPLE
  # 2. 在 harmony/.sign/ 生成 .p12 与 .csr（交互输入密码；已有文件不覆盖）
  powershell -ExecutionPolicy Bypass -File .\scripts\prepare-agc-signing.ps1

.EXAMPLE
  # 3. 安全轮换已有 .p12 与 .csr（独占临时目录生成验证通过后，备份旧副本并原子替换）
  powershell -ExecutionPolicy Bypass -File .\scripts\prepare-agc-signing.ps1 -Force

.EXAMPLE
  # 4. 下载 AGC 调试证书 .cer 放入 harmony/.sign/ 后，核验公钥匹配并查看权威 .cer SHA-256 指纹
  powershell -ExecutionPolicy Bypass -File .\scripts\prepare-agc-signing.ps1 -DryRun -CertPath .\harmony\.sign\debug.cer
#>

[CmdletBinding()]
param(
  [switch]$DryRun,
  [switch]$Force,
  [string]$DevEcoHome = "",
  [string]$HdcPath = "",
  [string]$KeytoolPath = "",
  [string]$SignDir = "",
  [string]$FilePrefix = "ao-harmony-agc-debug",
  [string]$Alias = "ao_harmony_debug",
  [string]$DName = "CN=AO Harmony Debug, OU=Personal, O=AO, L=Shenzhen, ST=Guangdong, C=CN",
  [int]$ValidityDays = 9125,
  [string]$PrivateBundleName = "com.<你的私有前缀>.aoharmony",
  [string]$CertPath = "",
  [string]$DeviceTarget = "",
  [SecureString]$StorePassword,
  [SecureString]$ConfirmStorePassword
)

Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"

$RepoRoot = [System.IO.Path]::GetFullPath((Split-Path -Parent $PSScriptRoot))
$HarmonyRoot = [System.IO.Path]::Combine($RepoRoot, "harmony")
$DefaultSignDir = [System.IO.Path]::GetFullPath([System.IO.Path]::Combine($HarmonyRoot, ".sign"))
$AppJson5Path = [System.IO.Path]::Combine($HarmonyRoot, "AppScope", "app.json5")

if ([string]::IsNullOrWhiteSpace($SignDir)) {
  $SignDir = $DefaultSignDir
} else {
  $SignDir = [System.IO.Path]::GetFullPath($SignDir)
}

if ([string]::IsNullOrWhiteSpace($FilePrefix) -or $FilePrefix -match '[\\/:*?"<>|]' -or $FilePrefix -eq "." -or $FilePrefix -eq "..") {
  throw "非法的 -FilePrefix 参数: '$FilePrefix'（禁止包含路径分隔符或特殊字符）"
}
if ([string]::IsNullOrWhiteSpace($Alias) -or $Alias -match '[\s"''`]') {
  throw "非法的 -Alias 参数: '$Alias'（请使用字母、数字、下划线或连字符）"
}
if ($ValidityDays -lt 1 -or $ValidityDays -gt 36500) {
  throw "非法的 -ValidityDays 参数: $ValidityDays（合法范围 1 ~ 36500）"
}

$P12Path = [System.IO.Path]::Combine($SignDir, "$FilePrefix.p12")
$CsrPath = [System.IO.Path]::Combine($SignDir, "$FilePrefix.csr")

function Test-PathInsideDirectory {
  param(
    [string]$BaseDir,
    [string]$TargetPath
  )
  $normBase = [System.IO.Path]::GetFullPath($BaseDir).TrimEnd('\', '/')
  $normTarget = [System.IO.Path]::GetFullPath($TargetPath).TrimEnd('\', '/')
  if ($normTarget.Equals($normBase, [System.StringComparison]::OrdinalIgnoreCase)) {
    return $true
  }
  $prefix = $normBase + [System.IO.Path]::DirectorySeparatorChar
  return $normTarget.StartsWith($prefix, [System.StringComparison]::OrdinalIgnoreCase)
}

function Find-DevEcoRoots {
  param([string]$ExplicitRoot)
  $candidates = New-Object System.Collections.Generic.List[string]
  if (-not [string]::IsNullOrWhiteSpace($ExplicitRoot)) {
    $candidates.Add($ExplicitRoot)
  }
  if (-not [string]::IsNullOrWhiteSpace($env:DEVECO_STUDIO_HOME)) {
    $candidates.Add($env:DEVECO_STUDIO_HOME)
  }
  if (-not [string]::IsNullOrWhiteSpace($env:DEVECO_SDK_HOME)) {
    $sdkParent = Split-Path -Parent $env:DEVECO_SDK_HOME
    if (-not [string]::IsNullOrWhiteSpace($sdkParent)) { $candidates.Add($sdkParent) }
  }
  if (-not [string]::IsNullOrWhiteSpace($env:JAVA_HOME)) {
    $javaParent = Split-Path -Parent $env:JAVA_HOME
    if (-not [string]::IsNullOrWhiteSpace($javaParent)) { $candidates.Add($javaParent) }
  }
  $commonRoots = @(
    "C:\Program Files\Huawei\DevEco Studio",
    "D:\Program Files\Huawei\DevEco Studio",
    ([System.IO.Path]::Combine($env:LOCALAPPDATA, "Huawei", "DevEco Studio"))
  )
  foreach ($r in $commonRoots) {
    if (-not [string]::IsNullOrWhiteSpace($r)) { $candidates.Add($r) }
  }

  $seen = New-Object 'System.Collections.Generic.HashSet[string]' ([System.StringComparer]::OrdinalIgnoreCase)
  $result = New-Object System.Collections.Generic.List[string]
  foreach ($c in $candidates) {
    if (Test-Path -LiteralPath $c) {
      $full = [System.IO.Path]::GetFullPath($c)
      if ($seen.Add($full)) {
        $result.Add($full)
      }
    }
  }
  return ,([string[]]$result.ToArray())
}

function Resolve-HdcExecutable {
  param(
    [string]$ExplicitPath,
    [string[]]$Roots
  )
  if (-not [string]::IsNullOrWhiteSpace($ExplicitPath)) {
    if (-not (Test-Path -LiteralPath $ExplicitPath -PathType Leaf)) {
      throw "指定的 -HdcPath 不存在: $ExplicitPath"
    }
    return [System.IO.Path]::GetFullPath($ExplicitPath)
  }

  $directChecks = New-Object System.Collections.Generic.List[string]
  if (-not [string]::IsNullOrWhiteSpace($env:DEVECO_SDK_HOME)) {
    $directChecks.Add(([System.IO.Path]::Combine($env:DEVECO_SDK_HOME, "default", "openharmony", "toolchains", "hdc.exe")))
    $directChecks.Add(([System.IO.Path]::Combine($env:DEVECO_SDK_HOME, "openharmony", "toolchains", "hdc.exe")))
  }
  foreach ($root in $Roots) {
    $directChecks.Add(([System.IO.Path]::Combine($root, "sdk", "default", "openharmony", "toolchains", "hdc.exe")))
    $directChecks.Add(([System.IO.Path]::Combine($root, "sdk", "openharmony", "toolchains", "hdc.exe")))
  }
  foreach ($p in $directChecks) {
    if (Test-Path -LiteralPath $p -PathType Leaf) {
      return [System.IO.Path]::GetFullPath($p)
    }
  }

  foreach ($root in $Roots) {
    $sdkDir = [System.IO.Path]::Combine($root, "sdk")
    if (Test-Path -LiteralPath $sdkDir -PathType Container) {
      $found = Get-ChildItem -LiteralPath $sdkDir -Filter "hdc.exe" -Recurse -File -ErrorAction SilentlyContinue | Select-Object -First 1
      if ($null -ne $found) {
        return $found.FullName
      }
    }
  }

  $cmd = Get-Command hdc.exe -ErrorAction SilentlyContinue
  if ($null -eq $cmd) { $cmd = Get-Command hdc -ErrorAction SilentlyContinue }
  if ($null -ne $cmd) {
    return $cmd.Source
  }
  return ""
}

function Resolve-KeytoolExecutable {
  param(
    [string]$ExplicitPath,
    [string[]]$Roots
  )
  if (-not [string]::IsNullOrWhiteSpace($ExplicitPath)) {
    if (-not (Test-Path -LiteralPath $ExplicitPath -PathType Leaf)) {
      throw "指定的 -KeytoolPath 不存在: $ExplicitPath"
    }
    return [System.IO.Path]::GetFullPath($ExplicitPath)
  }

  $directChecks = New-Object System.Collections.Generic.List[string]
  foreach ($root in $Roots) {
    $directChecks.Add(([System.IO.Path]::Combine($root, "jbr", "bin", "keytool.exe")))
    $directChecks.Add(([System.IO.Path]::Combine($root, "jdk", "bin", "keytool.exe")))
  }
  if (-not [string]::IsNullOrWhiteSpace($env:JAVA_HOME)) {
    $directChecks.Add(([System.IO.Path]::Combine($env:JAVA_HOME, "bin", "keytool.exe")))
  }
  foreach ($p in $directChecks) {
    if (Test-Path -LiteralPath $p -PathType Leaf) {
      return [System.IO.Path]::GetFullPath($p)
    }
  }

  $cmd = Get-Command keytool.exe -ErrorAction SilentlyContinue
  if ($null -eq $cmd) { $cmd = Get-Command keytool -ErrorAction SilentlyContinue }
  if ($null -ne $cmd) {
    return $cmd.Source
  }
  return ""
}

function Read-AppJson5Summary {
  param([string]$Path)
  $info = [ordered]@{
    BundleName  = "(未读取)"
    VersionCode = "(未读取)"
    VersionName = "(未读取)"
  }
  if (-not (Test-Path -LiteralPath $Path -PathType Leaf)) {
    return $info
  }
  $raw = Get-Content -LiteralPath $Path -Raw -Encoding UTF8
  if ($raw -match '"bundleName"\s*:\s*"([^"]+)"') { $info.BundleName = $Matches[1] }
  if ($raw -match '"versionCode"\s*:\s*(\d+)') { $info.VersionCode = $Matches[1] }
  if ($raw -match '"versionName"\s*:\s*"([^"]+)"') { $info.VersionName = $Matches[1] }
  return $info
}

function Get-ConnectedDeviceUdids {
  param(
    [string]$HdcExe,
    [string]$PreferredTarget
  )
  $result = [ordered]@{
    HdcVersion = "(未找到 hdc.exe)"
    Targets    = @()
    Devices    = @()
    Note       = ""
  }
  if ([string]::IsNullOrWhiteSpace($HdcExe)) {
    $result.Note = "未找到 hdc.exe，跳过真机 UDID 检测"
    return $result
  }

  $prevEap = $ErrorActionPreference
  $ErrorActionPreference = "Continue"
  try {
    $verOut = (& $HdcExe -v 2>&1 | Out-String).Trim()
    if (-not [string]::IsNullOrWhiteSpace($verOut)) {
      $result.HdcVersion = ($verOut -split "`r?`n")[0].Trim()
    }

    $targetsRaw = & $HdcExe list targets 2>&1
    $parsedTargets = @()
    foreach ($line in $targetsRaw) {
      $trimmed = ([string]$line).Trim()
      if ([string]::IsNullOrWhiteSpace($trimmed)) { continue }
      # N08: exact literal comparison for "[Empty]" (never wildcard -like matching on square brackets)
      if ($trimmed.Equals("[Empty]", [System.StringComparison]::OrdinalIgnoreCase)) { continue }
      if ($trimmed -match '(?i)^\[(empty|fail|error)\]') { continue }
      if ($trimmed -match '\s' -and $trimmed -match '(?i)\b(fail|failed|error)\b') { continue }
      $parsedTargets += $trimmed
    }

    # N08: when -DeviceTarget is explicitly specified and not present, abort device collection
    # immediately without enumerating or disclosing UDIDs of other connected devices.
    if (-not [string]::IsNullOrWhiteSpace($PreferredTarget)) {
      $wanted = $PreferredTarget.Trim()
      $matchedTarget = $null
      foreach ($candidate in $parsedTargets) {
        if ($candidate -ceq $wanted) {
          $matchedTarget = $candidate
          break
        }
      }
      if ($null -eq $matchedTarget) {
        foreach ($candidate in $parsedTargets) {
          if ($candidate.Equals($wanted, [System.StringComparison]::OrdinalIgnoreCase)) {
            $matchedTarget = $candidate
            break
          }
        }
      }
      if ($null -eq $matchedTarget) {
        $result.Targets = @()
        $result.Devices = @()
        $result.Note = "指定设备 $wanted 当前不在 hdc list targets 列表中，已立即停止设备采集（未枚举其他设备 UDID）"
        return $result
      }
      $parsedTargets = @($matchedTarget)
    }

    $result.Targets = $parsedTargets
    if (@($parsedTargets).Count -eq 0) {
      if ([string]::IsNullOrWhiteSpace($result.Note)) {
        $result.Note = "当前未检测到已连接真机（hdc list targets 返回 [Empty]）；连接手机并开启 USB 调试后重跑即可自动读取 UDID"
      }
      return $result
    }

    $devices = @()
    foreach ($t in $parsedTargets) {
      $udidRaw = (& $HdcExe -t $t shell bm get --udid 2>&1 | Out-String).Trim()
      $udid = ""
      if ($udidRaw -match '([0-9A-Fa-f]{64})') {
        $udid = $Matches[1].ToUpperInvariant()
      }
      $modelRaw = (& $HdcExe -t $t shell param get const.product.model 2>&1 | Out-String).Trim()
      $model = if ([string]::IsNullOrWhiteSpace($modelRaw)) { "(未知型号)" } else { ($modelRaw -split "`r?`n")[0].Trim() }
      $devices += [pscustomobject]@{
        Target = $t
        Model  = $model
        UDID   = if ($udid) { $udid } else { "(读取失败: $udidRaw)" }
      }
    }
    $result.Devices = $devices
  } finally {
    $ErrorActionPreference = $prevEap
  }
  return $result
}

function Extract-Sha256FromKeytoolOutput {
  param([string]$Text)
  if ($Text -match 'SHA256:\s*([0-9A-Fa-f:]{64,95})') {
    $colon = $Matches[1].Trim().ToUpperInvariant()
    $compact = $colon -replace ':', ''
    return [pscustomobject]@{
      Colon   = $colon
      Compact = $compact
    }
  }
  return $null
}

# --- ASN.1 DER SubjectPublicKeyInfo (SPKI) extraction for exact .cer / .p12 / .csr public-key matching (N05 & N09) ---
function Read-DerTlv {
  param(
    [byte[]]$Bytes,
    [int]$Offset,
    [int]$Limit
  )
  if ($Offset + 2 -gt $Limit) { return $null }
  $tag = [int]$Bytes[$Offset]
  $lenByte = [int]$Bytes[$Offset + 1]
  $headerLen = 2
  $contentLen = 0
  if (($lenByte -band 0x80) -eq 0) {
    $contentLen = $lenByte
  } else {
    $numLenBytes = $lenByte -band 0x7F
    if ($numLenBytes -lt 1 -or $numLenBytes -gt 4) { return $null }
    if ($Offset + 2 + $numLenBytes -gt $Limit) { return $null }
    for ($i = 0; $i -lt $numLenBytes; $i++) {
      $contentLen = ($contentLen -shl 8) -bor ([int]$Bytes[$Offset + 2 + $i])
    }
    $headerLen = 2 + $numLenBytes
  }
  $contentOffset = $Offset + $headerLen
  $totalLen = $headerLen + $contentLen
  if ($contentLen -lt 0 -or ($contentOffset + $contentLen) -gt $Limit) { return $null }
  return [pscustomobject]@{
    Tag           = $tag
    RawStart      = $Offset
    RawLength     = $totalLen
    ContentOffset = $contentOffset
    ContentLength = $contentLen
  }
}

function Get-DerChildren {
  param(
    [byte[]]$Bytes,
    [int]$ContentOffset,
    [int]$ContentLength
  )
  $children = New-Object System.Collections.Generic.List[object]
  $cursor = $ContentOffset
  $end = $ContentOffset + $ContentLength
  while ($cursor -lt $end) {
    $tlv = Read-DerTlv -Bytes $Bytes -Offset $cursor -Limit $end
    if ($null -eq $tlv -or $tlv.RawLength -le 0) { return $null }
    $children.Add($tlv)
    $cursor += $tlv.RawLength
  }
  return ,($children.ToArray())
}

function Convert-PemOrDerToBytes {
  param(
    [byte[]]$RawBytes,
    [string]$ExpectedPemTypeRegex = ""
  )
  if ($null -eq $RawBytes -or $RawBytes.Length -eq 0) { return $null }
  $text = [System.Text.Encoding]::ASCII.GetString($RawBytes)
  if ($text -match '-----BEGIN ([^-]+)-----') {
    $pattern = if ([string]::IsNullOrWhiteSpace($ExpectedPemTypeRegex)) {
      '-----BEGIN [^-]+-----(?<body>[\s\S]*?)-----END [^-]+-----'
    } else {
      "-----BEGIN ($ExpectedPemTypeRegex)-----(?<body>[\s\S]*?)-----END \1-----"
    }
    $m = [regex]::Match($text, $pattern)
    if (-not $m.Success) { return $null }
    $b64 = ($m.Groups['body'].Value -replace '\s+', '')
    if ([string]::IsNullOrWhiteSpace($b64)) { return $null }
    try {
      return ,([Convert]::FromBase64String($b64))
    } catch {
      return $null
    }
  }
  return ,$RawBytes
}

function Compute-BytesSha256Hex {
  param([byte[]]$Data)
  $sha = [System.Security.Cryptography.SHA256]::Create()
  try {
    $hash = $sha.ComputeHash($Data)
    return ([BitConverter]::ToString($hash) -replace '-', '').ToUpperInvariant()
  } finally {
    $sha.Dispose()
  }
}

function Get-SpkiSha256FromX509Der {
  param([byte[]]$DerBytes)
  if ($null -eq $DerBytes -or $DerBytes.Length -lt 16) { return $null }
  $outer = Read-DerTlv -Bytes $DerBytes -Offset 0 -Limit $DerBytes.Length
  if ($null -eq $outer -or $outer.Tag -ne 0x30) { return $null }
  $outerChildren = Get-DerChildren -Bytes $DerBytes -ContentOffset $outer.ContentOffset -ContentLength $outer.ContentLength
  if ($null -eq $outerChildren -or $outerChildren.Length -lt 1) { return $null }
  $tbs = $outerChildren[0]
  if ($tbs.Tag -ne 0x30) { return $null }
  $tbsChildren = Get-DerChildren -Bytes $DerBytes -ContentOffset $tbs.ContentOffset -ContentLength $tbs.ContentLength
  if ($null -eq $tbsChildren -or $tbsChildren.Length -lt 6) { return $null }

  # TBSCertificate has optional [0] EXPLICIT version (tag 0xA0) at index 0
  $spkiIndex = if ($tbsChildren[0].Tag -eq 0xA0) { 6 } else { 5 }
  if ($tbsChildren.Length -le $spkiIndex) { return $null }
  $spki = $tbsChildren[$spkiIndex]
  if ($spki.Tag -ne 0x30) { return $null }

  $spkiBytes = New-Object byte[] $spki.RawLength
  [Array]::Copy($DerBytes, $spki.RawStart, $spkiBytes, 0, $spki.RawLength)
  return Compute-BytesSha256Hex -Data $spkiBytes
}

function Get-SpkiSha256FromCsrDer {
  param([byte[]]$DerBytes)
  if ($null -eq $DerBytes -or $DerBytes.Length -lt 16) { return $null }
  $outer = Read-DerTlv -Bytes $DerBytes -Offset 0 -Limit $DerBytes.Length
  if ($null -eq $outer -or $outer.Tag -ne 0x30) { return $null }
  $outerChildren = Get-DerChildren -Bytes $DerBytes -ContentOffset $outer.ContentOffset -ContentLength $outer.ContentLength
  if ($null -eq $outerChildren -or $outerChildren.Length -lt 1) { return $null }
  $cri = $outerChildren[0]
  if ($cri.Tag -ne 0x30) { return $null }
  $criChildren = Get-DerChildren -Bytes $DerBytes -ContentOffset $cri.ContentOffset -ContentLength $cri.ContentLength
  if ($null -eq $criChildren -or $criChildren.Length -lt 3) { return $null }

  # CertificationRequestInfo: [0]=version INTEGER, [1]=subject Name, [2]=subjectPKInfo SEQUENCE
  $spki = $criChildren[2]
  if ($spki.Tag -ne 0x30) { return $null }

  $spkiBytes = New-Object byte[] $spki.RawLength
  [Array]::Copy($DerBytes, $spki.RawStart, $spkiBytes, 0, $spki.RawLength)
  return Compute-BytesSha256Hex -Data $spkiBytes
}

function Get-CertSpkiSha256 {
  param([string]$CerFile)
  if ([string]::IsNullOrWhiteSpace($CerFile) -or -not (Test-Path -LiteralPath $CerFile -PathType Leaf)) {
    return $null
  }
  try {
    $raw = [System.IO.File]::ReadAllBytes($CerFile)
    $der = Convert-PemOrDerToBytes -RawBytes $raw -ExpectedPemTypeRegex 'CERTIFICATE'
    return Get-SpkiSha256FromX509Der -DerBytes $der
  } catch {
    return $null
  }
}

function Get-CsrSpkiSha256 {
  param([string]$CsrFile)
  if ([string]::IsNullOrWhiteSpace($CsrFile) -or -not (Test-Path -LiteralPath $CsrFile -PathType Leaf)) {
    return $null
  }
  try {
    $raw = [System.IO.File]::ReadAllBytes($CsrFile)
    $der = Convert-PemOrDerToBytes -RawBytes $raw -ExpectedPemTypeRegex '(?:NEW )?CERTIFICATE REQUEST'
    return Get-SpkiSha256FromCsrDer -DerBytes $der
  } catch {
    return $null
  }
}

function Get-P12SpkiSha256 {
  param(
    [string]$KeytoolExe,
    [string]$KeystoreFile,
    [string]$KeyAlias,
    [string]$PassEnvName
  )
  if ([string]::IsNullOrWhiteSpace($KeytoolExe) -or -not (Test-Path -LiteralPath $KeystoreFile -PathType Leaf)) {
    return $null
  }
  $prevEap = $ErrorActionPreference
  $ErrorActionPreference = "Continue"
  try {
    $pemOut = (& $KeytoolExe "-J-Duser.language=en" "-J-Duser.country=US" `
      -exportcert -rfc `
      -alias $KeyAlias `
      -keystore $KeystoreFile `
      -storetype PKCS12 `
      "-storepass:env" $PassEnvName 2>&1 | Out-String)
    if ($LASTEXITCODE -ne 0) {
      return $null
    }
    $rawBytes = [System.Text.Encoding]::ASCII.GetBytes($pemOut)
    $der = Convert-PemOrDerToBytes -RawBytes $rawBytes -ExpectedPemTypeRegex 'CERTIFICATE'
    return Get-SpkiSha256FromX509Der -DerBytes $der
  } catch {
    return $null
  } finally {
    $ErrorActionPreference = $prevEap
  }
}

function Get-CertSha256 {
  param(
    [string]$KeytoolExe,
    [string]$CerFile
  )
  if ([string]::IsNullOrWhiteSpace($KeytoolExe) -or -not (Test-Path -LiteralPath $CerFile -PathType Leaf)) {
    return $null
  }
  $prevEap = $ErrorActionPreference
  $ErrorActionPreference = "Continue"
  try {
    $out = (& $KeytoolExe "-J-Duser.language=en" "-J-Duser.country=US" -printcert -file $CerFile 2>&1 | Out-String)
    if ($LASTEXITCODE -ne 0) {
      return $null
    }
    return Extract-Sha256FromKeytoolOutput -Text $out
  } finally {
    $ErrorActionPreference = $prevEap
  }
}

function Resolve-CerInspection {
  param(
    [string]$ExplicitCertPath,
    [string]$SearchDir,
    [string]$KeytoolExe,
    [string]$ReferenceSpkiSha256,
    [string]$ReferenceSourceLabel,
    [bool]$WillRotateKeys
  )
  $info = [ordered]@{
    Path                 = ""
    Fingerprint          = $null
    SpkiSha256           = $null
    MatchStatus          = "None"   # None | Matched | Mismatched | Unverified | PendingRotation
    ReferenceSourceLabel = $ReferenceSourceLabel
    Detail               = ""
  }

  $candidates = @()
  if (-not [string]::IsNullOrWhiteSpace($ExplicitCertPath)) {
    if (-not (Test-Path -LiteralPath $ExplicitCertPath -PathType Leaf)) {
      Write-Warning "指定的 -CertPath 不存在: $ExplicitCertPath"
      return $info
    }
    $candidates = @([System.IO.Path]::GetFullPath($ExplicitCertPath))
  } elseif (Test-Path -LiteralPath $SearchDir -PathType Container) {
    $cerItems = @(Get-ChildItem -LiteralPath $SearchDir -Filter "*.cer" -File -ErrorAction SilentlyContinue | Sort-Object LastWriteTime -Descending)
    foreach ($item in $cerItems) {
      $candidates += $item.FullName
    }
  }

  if (@($candidates).Count -eq 0) {
    return $info
  }

  # N09: if multiple .cer files exist and we have a reference public key (not pending rotation),
  # prefer the newest .cer whose public key actually matches the current .p12/.csr.
  $chosenPath = $candidates[0]
  $chosenSpki = Get-CertSpkiSha256 -CerFile $chosenPath
  if (-not $WillRotateKeys -and -not [string]::IsNullOrWhiteSpace($ReferenceSpkiSha256)) {
    foreach ($cand in $candidates) {
      $candSpki = Get-CertSpkiSha256 -CerFile $cand
      if (-not [string]::IsNullOrWhiteSpace($candSpki) -and ($candSpki -ceq $ReferenceSpkiSha256)) {
        $chosenPath = $cand
        $chosenSpki = $candSpki
        break
      }
    }
  }

  $info.Path = $chosenPath
  $info.SpkiSha256 = $chosenSpki
  $info.Fingerprint = Get-CertSha256 -KeytoolExe $KeytoolExe -CerFile $chosenPath

  if ($WillRotateKeys) {
    $info.MatchStatus = "PendingRotation"
    $info.Detail = "当前已传 -Force 计划轮换密钥，现有 .cer 属于旧密钥；轮换后须重新上传新 .csr 到 AGC 并下载新 .cer"
    return $info
  }

  if ([string]::IsNullOrWhiteSpace($ReferenceSpkiSha256)) {
    $info.MatchStatus = "Unverified"
    $info.Detail = "未核验匹配：尚无当前 .p12/.csr 公钥可供比对（切勿在未核对匹配前将旧 .cer 指纹填入 AGC）"
    return $info
  }

  if ([string]::IsNullOrWhiteSpace($chosenSpki)) {
    $info.MatchStatus = "Unverified"
    $info.Detail = "未核验匹配：无法从 $(Split-Path -Leaf $chosenPath) 解析公钥（SubjectPublicKeyInfo）"
    return $info
  }

  if ($chosenSpki -ceq $ReferenceSpkiSha256) {
    $info.MatchStatus = "Matched"
    $info.Detail = "已确认与当前 $ReferenceSourceLabel 公钥完全一致"
  } else {
    $info.MatchStatus = "Mismatched"
    $info.Detail = "未匹配：$(Split-Path -Leaf $chosenPath) 的公钥与当前 $ReferenceSourceLabel 不一致，切勿作为新密钥指纹填入 AGC"
  }
  return $info
}

function ConvertFrom-SecureStringPlain {
  param([SecureString]$Secure)
  $bstr = [System.Runtime.InteropServices.Marshal]::SecureStringToBSTR($Secure)
  try {
    return [System.Runtime.InteropServices.Marshal]::PtrToStringBSTR($bstr)
  } finally {
    [System.Runtime.InteropServices.Marshal]::ZeroFreeBSTR($bstr)
  }
}

function Resolve-KeystorePassword {
  param(
    [SecureString]$ProvidedSecure,
    [SecureString]$ProvidedConfirmSecure
  )
  if ($null -ne $ProvidedSecure -and $ProvidedSecure.Length -gt 0) {
    $plain = ConvertFrom-SecureStringPlain -Secure $ProvidedSecure
    if ($null -ne $ProvidedConfirmSecure -and $ProvidedConfirmSecure.Length -gt 0) {
      $confirmPlain = ConvertFrom-SecureStringPlain -Secure $ProvidedConfirmSecure
      # N10: strictly case-sensitive comparison (-cne)
      if ($plain -cne $confirmPlain) {
        throw "两次输入的密钥库密码不一致（区分大小写），已中止生成"
      }
    }
    if ($plain.Length -lt 8) {
      throw "密钥库密码长度至少需要 8 位字符（华为 DevEco 推荐字母+数字组合）"
    }
    return $plain
  }

  if (-not [string]::IsNullOrWhiteSpace($env:AO_SIGN_STOREPASS)) {
    if ($env:AO_SIGN_STOREPASS.Length -lt 8) {
      throw "环境变量 AO_SIGN_STOREPASS 长度至少需要 8 位字符"
    }
    return $env:AO_SIGN_STOREPASS
  }

  if (-not [Environment]::UserInteractive) {
    throw "非交互终端下生成 .p12 需传入 -StorePassword（SecureString）或设置临时环境变量 `$env:AO_SIGN_STOREPASS（至少 8 位）"
  }

  $sec1 = Read-Host -Prompt "请输入新建 .p12 密钥库密码（至少 8 位，不回显）" -AsSecureString
  $sec2 = Read-Host -Prompt "请再次确认 .p12 密钥库密码（区分大小写）" -AsSecureString
  $p1 = ConvertFrom-SecureStringPlain -Secure $sec1
  $p2 = ConvertFrom-SecureStringPlain -Secure $sec2
  # N10: strictly case-sensitive comparison (-cne)
  if ($p1 -cne $p2) {
    throw "两次输入的密钥库密码不一致（区分大小写），已中止生成"
  }
  if ($p1.Length -lt 8) {
    throw "密钥库密码长度至少需要 8 位字符，已中止生成"
  }
  return $p1
}

function Find-NearestExistingAncestor {
  param([string]$Path)
  $cur = [System.IO.Path]::GetFullPath($Path)
  while (-not [string]::IsNullOrWhiteSpace($cur)) {
    if (Test-Path -LiteralPath $cur -PathType Container) {
      return $cur
    }
    $parent = Split-Path -Parent $cur
    if ([string]::IsNullOrWhiteSpace($parent) -or $parent -eq $cur) {
      break
    }
    $cur = $parent
  }
  return ""
}

function Test-HasGitMarkerAncestor {
  param([string]$Path)
  $cur = Find-NearestExistingAncestor -Path $Path
  while (-not [string]::IsNullOrWhiteSpace($cur)) {
    $gitEntry = [System.IO.Path]::Combine($cur, ".git")
    if (Test-Path -LiteralPath $gitEntry) {
      return $true
    }
    $parent = Split-Path -Parent $cur
    if ([string]::IsNullOrWhiteSpace($parent) -or $parent -eq $cur) {
      break
    }
    $cur = $parent
  }
  return $false
}

function Get-GitIgnoreGuardStatus {
  param(
    [string]$DefaultRepoRoot,
    [string]$TargetPath
  )
  $fullTarget = [System.IO.Path]::GetFullPath($TargetPath)
  $inDefaultRepo = Test-PathInsideDirectory -BaseDir $DefaultRepoRoot -TargetPath $fullTarget
  $hasGitMarker = $inDefaultRepo -or (Test-HasGitMarkerAncestor -Path $fullTarget)

  $gitCmd = Get-Command git -ErrorAction SilentlyContinue
  if ($null -eq $gitCmd) {
    if (-not $hasGitMarker) {
      return [pscustomobject]@{
        Status      = "OutsideRepo"
        SafeToWrite = $true
        InRepo      = $false
        Detail      = "位于仓库外部"
      }
    }
    # N12: never claim "已确认" when git is unavailable!
    return [pscustomobject]@{
      Status      = "Unverified"
      SafeToWrite = $false
      InRepo      = $true
      Detail      = "未验证（未找到 git 命令，无法确认仓库内目标文件的跟踪与忽略状态）"
    }
  }

  $probeDir = if ($inDefaultRepo) { $DefaultRepoRoot } else { Find-NearestExistingAncestor -Path $fullTarget }
  if ([string]::IsNullOrWhiteSpace($probeDir)) {
    return [pscustomobject]@{
      Status      = "OutsideRepo"
      SafeToWrite = $true
      InRepo      = $false
      Detail      = "位于仓库外部"
    }
  }

  $prevEap = $ErrorActionPreference
  $ErrorActionPreference = "Continue"
  try {
    $topLevelRaw = (& $gitCmd.Source -C $probeDir rev-parse --show-toplevel 2>$null | Out-String).Trim()
    if ($LASTEXITCODE -ne 0 -or [string]::IsNullOrWhiteSpace($topLevelRaw)) {
      if ($inDefaultRepo) {
        return [pscustomobject]@{
          Status      = "Unverified"
          SafeToWrite = $false
          InRepo      = $true
          Detail      = "未验证（当前工作目录不是有效的 Git 工作树，无法检查忽略状态）"
        }
      }
      return [pscustomobject]@{
        Status      = "OutsideRepo"
        SafeToWrite = $true
        InRepo      = $false
        Detail      = "位于 Git 仓库外部"
      }
    }

    $repoTop = [System.IO.Path]::GetFullPath($topLevelRaw).TrimEnd('\', '/')
    if (-not (Test-PathInsideDirectory -BaseDir $repoTop -TargetPath $fullTarget)) {
      return [pscustomobject]@{
        Status      = "OutsideRepo"
        SafeToWrite = $true
        InRepo      = $false
        Detail      = "位于 Git 仓库外部"
      }
    }

    $relPath = $fullTarget.Substring($repoTop.Length).TrimStart('\', '/') -replace '\\', '/'
    if ([string]::IsNullOrWhiteSpace($relPath)) {
      return [pscustomobject]@{
        Status      = "Unignored"
        SafeToWrite = $false
        InRepo      = $true
        Detail      = "目标路径指向仓库根目录本身"
      }
    }

    # 1. Check whether the file is ALREADY tracked by Git (even if .gitignore matches, tracked files remain committable!)
    & $gitCmd.Source --literal-pathspecs -C $repoTop ls-files --error-unmatch -- $relPath 2>$null | Out-Null
    $lsExit = $LASTEXITCODE
    if ($lsExit -eq 0) {
      return [pscustomobject]@{
        Status      = "Tracked"
        SafeToWrite = $false
        InRepo      = $true
        Detail      = "文件已被 Git 跟踪（$relPath）"
      }
    } elseif ($lsExit -ne 1) {
      return [pscustomobject]@{
        Status      = "Unverified"
        SafeToWrite = $false
        InRepo      = $true
        Detail      = "未验证（git ls-files 返回异常退出码 $lsExit）"
      }
    }

    # 2. Check whether the untracked file is ignored by .gitignore
    & $gitCmd.Source -C $repoTop check-ignore -q -- $relPath 2>$null
    $ignoreExit = $LASTEXITCODE
    if ($ignoreExit -eq 0) {
      return [pscustomobject]@{
        Status      = "Ignored"
        SafeToWrite = $true
        InRepo      = $true
        Detail      = "已确认未被跟踪且命中 .gitignore（$relPath）"
      }
    } elseif ($ignoreExit -eq 1) {
      return [pscustomobject]@{
        Status      = "Unignored"
        SafeToWrite = $false
        InRepo      = $true
        Detail      = "文件位于仓库内且未被 .gitignore 忽略（$relPath）"
      }
    }

    return [pscustomobject]@{
      Status      = "Unverified"
      SafeToWrite = $false
      InRepo      = $true
      Detail      = "未验证（git check-ignore 返回异常退出码 $ignoreExit）"
    }
  } finally {
    $ErrorActionPreference = $prevEap
  }
}

function Write-AgcMappingTable {
  param(
    [hashtable]$AppSummary,
    [hashtable]$DeviceInfo,
    [string]$ResolvedP12,
    [string]$ResolvedCsr,
    [hashtable]$CerInfo,
    $P12Fingerprint,
    [string]$KeyAlias,
    [string]$SuggestedBundleName,
    [string]$GitGuardFooter
  )

  $udidDisplay = if (@($DeviceInfo.Devices).Count -gt 0) {
    (@($DeviceInfo.Devices) | ForEach-Object { "$($_.UDID) ($($_.Model))" }) -join "; "
  } elseif (-not [string]::IsNullOrWhiteSpace($DeviceInfo.Note)) {
    "<$($DeviceInfo.Note)>"
  } else {
    "<插线授权后执行 hdc shell bm get --udid 获取 64 位 UDID>"
  }

  $p12FpDisplay = if ($null -ne $P12Fingerprint) {
    "$($P12Fingerprint.Colon) (无冒号: $($P12Fingerprint.Compact))"
  } else {
    "<生成 .p12 后自动输出>"
  }

  # N09: only present .cer fingerprint as matching AGC fingerprint when public key matched!
  $cerFpDisplay = switch ($CerInfo.MatchStatus) {
    "Matched" {
      if ($null -ne $CerInfo.Fingerprint) {
        "$($CerInfo.Fingerprint.Colon) [公钥已核验匹配 · 来自 $(Split-Path -Leaf $CerInfo.Path)]"
      } else {
        "<已找到匹配的 $(Split-Path -Leaf $CerInfo.Path)，但未能经 keytool 解析 SHA256>"
      }
    }
    "Mismatched" {
      "<未匹配当前密钥！发现 $(Split-Path -Leaf $CerInfo.Path) 但公钥与当前 .p12/.csr 不一致，请上传当前 .csr 重新下载 .cer>"
    }
    "PendingRotation" {
      "<未匹配（计划 -Force 轮换密钥）：现有 $(Split-Path -Leaf $CerInfo.Path) 属于旧密钥，轮换后须重新上传新 .csr 获取新 .cer>"
    }
    "Unverified" {
      "<未核验匹配：发现 $(Split-Path -Leaf $CerInfo.Path)，但尚无当前 .p12/.csr 可比对公钥>"
    }
    default {
      "<上传 .csr 从 AGC 下载 .cer 放入 harmony\.sign\ 后，重跑本脚本加 -DryRun 自动核验并提取>"
    }
  }

  $nextVersionCode = if ($AppSummary.VersionCode -match '^\d+$') {
    [string]([int64]$AppSummary.VersionCode + 1)
  } else {
    "1000001"
  }

  Write-Host ""
  Write-Host "========================================================================"
  Write-Host " 华为 AppGallery Connect (AGC) 手动调试签名 & Push Kit 填写对照表"
  Write-Host "========================================================================"
  $rows = @(
    [pscustomobject]@{ 项目 = "1. 当前仓库默认包名"; 本地值_路径 = "$($AppSummary.BundleName) (versionCode=$($AppSummary.VersionCode))"; AGC_DevEco填写位置 = "仅参考；本脚本严禁修改 app.json5，联调时再手动切私有包名并递增 versionCode -> $nextVersionCode" },
    [pscustomobject]@{ 项目 = "2. AGC 私有包名"; 本地值_路径 = $SuggestedBundleName; AGC_DevEco填写位置 = "AGC「我的项目 -> 添加应用(HarmonyOS)」& 联调时写入 harmony/AppScope/app.json5" },
    [pscustomobject]@{ 项目 = "3. 调试设备 UDID"; 本地值_路径 = $udidDisplay; AGC_DevEco填写位置 = "AGC「用户与访问 -> 设备管理 -> 添加设备」" },
    [pscustomobject]@{ 项目 = "4. CSR 证书请求"; 本地值_路径 = $ResolvedCsr; AGC_DevEco填写位置 = "AGC「证书、APP ID 和 Profile -> 证书 -> 新增调试证书」上传后下载 .cer 放 harmony\.sign\" },
    [pscustomobject]@{ 项目 = "5. 本地密钥库 (.p12)"; 本地值_路径 = "$ResolvedP12 (alias=$KeyAlias)"; AGC_DevEco填写位置 = "DevEco「Project Structure -> Signing Configs -> Manual」Store file & Key alias" },
    [pscustomobject]@{ 项目 = "6. .p12 自签 SHA256"; 本地值_路径 = $p12FpDisplay; AGC_DevEco填写位置 = "仅作本地密钥指纹留存核对（AGC 云端权威指纹请以第 7 项已匹配 .cer 为准）" },
    [pscustomobject]@{ 项目 = "7. AGC .cer 公钥指纹"; 本地值_路径 = $cerFpDisplay; AGC_DevEco填写位置 = "AGC「项目设置 -> 常规 -> 应用信息 -> SHA256 证书/公钥指纹」（约 10 分钟生效）" },
    [pscustomobject]@{ 项目 = "8. 调试 Profile (.p7b)"; 本地值_路径 = "$(Split-Path -Parent $ResolvedP12)\<agc-debug>.p7b"; AGC_DevEco填写位置 = "AGC「Profile -> 新增调试 Profile（绑定应用+.cer+UDID）」下载后填 DevEco Profile file" },
    [pscustomobject]@{ 项目 = "9. AGC Client ID"; 本地值_路径 = "<AGC 项目设置 -> 常规 -> 应用信息 -> Client ID>"; AGC_DevEco填写位置 = "硬编码字面量写入 harmony/entry/src/main/module.json5 的 metadata（name=client_id，禁用 `$string:）" },
    [pscustomobject]@{ 项目 = "10. 服务账号密钥 JSON"; 本地值_路径 = "%LOCALAPPDATA%\ao-harmony-push-relay\service-account.local.json"; AGC_DevEco填写位置 = "AGC「凭据 -> 服务账号密钥」下载（含 project_id/key_id/private_key/sub_account）供 Sidecar 使用" }
  )
  foreach ($row in $rows) {
    Write-Host ""
    Write-Host "[$($row.项目)]"
    Write-Host "  本地值/路径 : $($row.本地值_路径)"
    Write-Host "  填写位置    : $($row.AGC_DevEco填写位置)"
  }
  Write-Host ""
  Write-Host "提醒：$GitGuardFooter"
  Write-Host "========================================================================"
}

# --- Main flow ---
Write-Host "========================================================================"
Write-Host " AO 鸿蒙客户端 - AGC 手动调试签名零摩擦准备工具"
Write-Host "========================================================================"
Write-Host "运行模式   : $(if ($DryRun) { 'DRY-RUN（只读预览，不写入任何文件）' } else { 'EXECUTE（生成 .p12 / .csr）' })"
Write-Host "覆盖策略   : $(if ($Force) { '-Force 已启用（独占临时目录验证后备份旧副本并原子替换）' } else { '保护模式（不带 -Force 绝不覆盖已有文件）' })"
Write-Host "仓库根目录 : $RepoRoot"
Write-Host "签名目录   : $SignDir"
Write-Host "目标 .p12  : $P12Path"
Write-Host "目标 .csr  : $CsrPath"
Write-Host "密钥算法   : EC (P-256 / 256-bit) + SHA256withECDSA + PKCS12 | 别名: $Alias | 有效期: $ValidityDays 天"

[string[]]$devEcoRoots = @(Find-DevEcoRoots -ExplicitRoot $DevEcoHome)
$resolvedHdc = Resolve-HdcExecutable -ExplicitPath $HdcPath -Roots $devEcoRoots
$resolvedKeytool = Resolve-KeytoolExecutable -ExplicitPath $KeytoolPath -Roots $devEcoRoots
$appSummary = Read-AppJson5Summary -Path $AppJson5Path

Write-Host ""
Write-Host "[1/4] DevEco 工具链定位"
Write-Host "  DevEco 目录 : $(if (@($devEcoRoots).Count -gt 0) { $devEcoRoots -join '; ' } else { '(未自动发现，可传 -DevEcoHome)' })"
Write-Host "  hdc.exe     : $(if ($resolvedHdc) { $resolvedHdc } else { '(未找到)' })"
Write-Host "  keytool.exe : $(if ($resolvedKeytool) { $resolvedKeytool } else { '(未找到)' })"

if (-not [string]::IsNullOrWhiteSpace($resolvedKeytool)) {
  $prevEap = $ErrorActionPreference
  $ErrorActionPreference = "Continue"
  $ktVer = (& $resolvedKeytool "-J-Duser.language=en" "-J-Duser.country=US" -version 2>&1 | Out-String).Trim()
  $ErrorActionPreference = $prevEap
  if (-not [string]::IsNullOrWhiteSpace($ktVer)) {
    Write-Host "  keytool 版本: $(($ktVer -split "`r?`n")[0].Trim())"
  }
}

# N12: honest Git ignore/tracking check — never report "已确认" when Git is unavailable
$p12GitStatus = Get-GitIgnoreGuardStatus -DefaultRepoRoot $RepoRoot -TargetPath $P12Path
$csrGitStatus = Get-GitIgnoreGuardStatus -DefaultRepoRoot $RepoRoot -TargetPath $CsrPath
$gitGuardBlocked = ($p12GitStatus.Status -in @("Tracked", "Unignored")) -or ($csrGitStatus.Status -in @("Tracked", "Unignored"))
$gitGuardUnverified = ($p12GitStatus.Status -eq "Unverified") -or ($csrGitStatus.Status -eq "Unverified")
$gitGuardFooter = "严禁使用 git add -f 提交任何签名或密钥文件。"

if ($gitGuardBlocked) {
  Write-Host "  Git 忽略检查: [阻断] .p12=$($p12GitStatus.Status) ($($p12GitStatus.Detail)) | .csr=$($csrGitStatus.Status) ($($csrGitStatus.Detail))"
  Write-Warning "安全守卫阻断：目标签名文件位于 Git 仓库内且已被跟踪或未被 .gitignore 忽略！正式执行时将硬拒绝写入/覆盖私钥。"
  $gitGuardFooter = "当前目标路径位于 Git 仓库内且未受忽略保护，脚本已阻断写入；请改用默认 harmony\.sign\ 或仓库外部目录。"
} elseif ($gitGuardUnverified) {
  Write-Host "  Git 忽略检查: [未验证] .p12=$($p12GitStatus.Status) ($($p12GitStatus.Detail)) | .csr=$($csrGitStatus.Status) ($($csrGitStatus.Detail))"
  Write-Warning "Git 不可用或仓库状态无法验证，未能确认目标文件是否已被 .gitignore 忽略；请人工核对后再提交任何变更。"
  $gitGuardFooter = "Git 忽略状态当前为【未验证】，请勿在确认 .gitignore 规则前执行任何 git add 操作。"
} else {
  Write-Host "  Git 忽略检查: 已确认（.p12: $($p12GitStatus.Detail)；.csr: $($csrGitStatus.Detail)）"
  $gitGuardFooter = "目标 .p12/.csr 已确认受 .gitignore 忽略或位于仓库外部，仍严禁使用 git add -f 提交任何签名或密钥文件。"
}

Write-Host ""
Write-Host "[2/4] 真机连接与 UDID 读取（只读）"
$deviceInfo = Get-ConnectedDeviceUdids -HdcExe $resolvedHdc -PreferredTarget $DeviceTarget
Write-Host "  hdc 版本    : $($deviceInfo.HdcVersion)"
if (@($deviceInfo.Devices).Count -gt 0) {
  foreach ($d in @($deviceInfo.Devices)) {
    Write-Host "  已连接真机  : Target=$($d.Target) | 型号=$($d.Model) | UDID=$($d.UDID)"
  }
} else {
  Write-Host "  检测结果    : $($deviceInfo.Note)"
}

Write-Host ""
Write-Host "[3/4] 密钥库 (.p12) 与证书请求 (.csr) 准备"
$p12Exists = Test-Path -LiteralPath $P12Path -PathType Leaf
$csrExists = Test-Path -LiteralPath $CsrPath -PathType Leaf
$p12Fingerprint = $null

$genCmdPreview = "`"$resolvedKeytool`" -J-Duser.language=en -J-Duser.country=US -genkeypair -alias `"$Alias`" -keyalg EC -keysize 256 -sigalg SHA256withECDSA -dname `"$DName`" -keystore `"<staging>\$FilePrefix.p12`" -storetype PKCS12 -validity $ValidityDays -storepass:env AO_KEYTOOL_PASS_TMP -keypass:env AO_KEYTOOL_PASS_TMP"
$csrCmdPreview = "`"$resolvedKeytool`" -J-Duser.language=en -J-Duser.country=US -certreq -alias `"$Alias`" -keystore `"<staging>\$FilePrefix.p12`" -storetype PKCS12 -sigalg SHA256withECDSA -file `"<staging>\$FilePrefix.csr`" -storepass:env AO_KEYTOOL_PASS_TMP -keypass:env AO_KEYTOOL_PASS_TMP"
$fpCmdPreview  = "`"$resolvedKeytool`" -J-Duser.language=en -J-Duser.country=US -list -v -keystore `"<staging>\$FilePrefix.p12`" -storetype PKCS12 -storepass:env AO_KEYTOOL_PASS_TMP"

if ($DryRun) {
  $existingRefSpki = if ($csrExists) { Get-CsrSpkiSha256 -CsrFile $CsrPath } else { $null }
  $cerInfo = Resolve-CerInspection `
    -ExplicitCertPath $CertPath `
    -SearchDir $SignDir `
    -KeytoolExe $resolvedKeytool `
    -ReferenceSpkiSha256 $existingRefSpki `
    -ReferenceSourceLabel ".csr" `
    -WillRotateKeys ([bool]($Force -and ($p12Exists -or $csrExists)))

  Write-Host "  [DRY-RUN] 当前为预览模式，未创建目录，未生成或修改任何文件。"
  if ($gitGuardBlocked) {
    Write-Host "  [DRY-RUN] 安全守卫提示：目标路径在 Git 仓库内已跟踪或未被忽略，正式执行时将硬拒绝写入。"
  }
  if ($p12Exists -or $csrExists) {
    if ($Force) {
      Write-Host "  [DRY-RUN] 检测到已有文件（.p12=$p12Exists, .csr=$csrExists）；已传 -Force，正式执行时将在独占临时目录生成并校验通过后备份旧副本并原子替换。"
    } else {
      Write-Host "  [DRY-RUN] 检测到已有文件（.p12=$p12Exists, .csr=$csrExists）；未传 -Force，正式执行时将拒绝覆盖并保护现有文件。"
    }
  } else {
    Write-Host "  [DRY-RUN] 目标 .p12 与 .csr 尚不存在，正式执行时将在独占临时目录生成并验证后移入目标路径。"
  }
  Write-Host "  计划命令 1 (临时目录生成 .p12): $genCmdPreview"
  Write-Host "  计划命令 2 (临时目录导出 .csr): $csrCmdPreview"
  Write-Host "  计划命令 3 (校验指纹与公钥)   : $fpCmdPreview"
  if ($cerInfo.MatchStatus -eq "Matched" -and $null -ne $cerInfo.Fingerprint) {
    Write-Host "  [OK] .cer 公钥匹配   : $($cerInfo.Fingerprint.Colon) (文件: $($cerInfo.Path))"
  } elseif ($cerInfo.MatchStatus -ne "None") {
    Write-Host "  [WARN] .cer 核验状态 : $($cerInfo.MatchStatus) - $($cerInfo.Detail) (文件: $($cerInfo.Path))"
  }

  Write-Host ""
  Write-Host "[4/4] 输出 AGC 填写对照表"
  Write-AgcMappingTable `
    -AppSummary $appSummary `
    -DeviceInfo $deviceInfo `
    -ResolvedP12 $P12Path `
    -ResolvedCsr $CsrPath `
    -CerInfo $cerInfo `
    -P12Fingerprint $null `
    -KeyAlias $Alias `
    -SuggestedBundleName $PrivateBundleName `
    -GitGuardFooter $gitGuardFooter
  exit 0
}

# --- Non-DryRun execution path ---
# N12: hard-refuse writing/overwriting private keys to tracked or unignored paths inside a Git repository.
if ($gitGuardBlocked) {
  throw "安全守卫硬拒绝：目标路径位于 Git 仓库内且已被跟踪或未被 .gitignore 忽略（.p12=$($p12GitStatus.Status), .csr=$($csrGitStatus.Status)），严禁写入或覆盖私钥！请改用默认 harmony\.sign\ 目录或仓库外部路径。"
}
if ($gitGuardUnverified -and (-not (Test-PathInsideDirectory -BaseDir $DefaultSignDir -TargetPath $P12Path) -or -not (Test-PathInsideDirectory -BaseDir $DefaultSignDir -TargetPath $CsrPath))) {
  throw "安全守卫硬拒绝：Git 不可用，无法验证仓库内自定义路径（$SignDir）是否已被 .gitignore 忽略；请先确保 git 可用，或改用默认 harmony\.sign\ 或仓库外部路径。"
}

if ([string]::IsNullOrWhiteSpace($resolvedKeytool)) {
  throw "未找到 keytool.exe。请确认 DevEco Studio 已安装，或通过 -DevEcoHome / -KeytoolPath 显式指定路径。"
}

if (($p12Exists -or $csrExists) -and (-not $Force)) {
  $existingRefSpki = if ($csrExists) { Get-CsrSpkiSha256 -CsrFile $CsrPath } else { $null }
  $cerInfo = Resolve-CerInspection `
    -ExplicitCertPath $CertPath `
    -SearchDir $SignDir `
    -KeytoolExe $resolvedKeytool `
    -ReferenceSpkiSha256 $existingRefSpki `
    -ReferenceSourceLabel ".csr" `
    -WillRotateKeys $false

  Write-Warning "检测到目标签名文件已存在，且未传入 -Force，已拒绝覆盖以保护现有密钥材料："
  if ($p12Exists) { Write-Host "  已有 .p12 : $P12Path" }
  if ($csrExists) { Write-Host "  已有 .csr : $CsrPath" }
  Write-Host "  如需轮换重建，请显式追加 -Force（会先在临时目录生成验证，再备份旧副本并原子替换）；若仅需核对对照表，请使用 -DryRun。"

  Write-AgcMappingTable `
    -AppSummary $appSummary `
    -DeviceInfo $deviceInfo `
    -ResolvedP12 $P12Path `
    -ResolvedCsr $CsrPath `
    -CerInfo $cerInfo `
    -P12Fingerprint $null `
    -KeyAlias $Alias `
    -SuggestedBundleName $PrivateBundleName `
    -GitGuardFooter $gitGuardFooter
  exit 2
}

$plainPass = Resolve-KeystorePassword -ProvidedSecure $StorePassword -ProvidedConfirmSecure $ConfirmStorePassword

# N05: create SignDir using .NET literal API (no wildcard interpretation of '[' or ']')
if (-not [System.IO.Directory]::Exists($SignDir)) {
  [void][System.IO.Directory]::CreateDirectory($SignDir)
}

# N05: allocate an exclusive staging directory on the SAME volume so atomic File.Replace works
# and failed generation/export/verification NEVER touches or deletes existing .p12/.csr files.
$stagingDir = [System.IO.Path]::Combine($SignDir, ".tmp-agc-staging-" + [Guid]::NewGuid().ToString("N"))
if ([System.IO.Directory]::Exists($stagingDir)) {
  throw "临时目录冲突：$stagingDir"
}
[void][System.IO.Directory]::CreateDirectory($stagingDir)

$stagedP12 = [System.IO.Path]::Combine($stagingDir, "$FilePrefix.p12")
$stagedCsr = [System.IO.Path]::Combine($stagingDir, "$FilePrefix.csr")

$tempPassEnvName = "AO_KEYTOOL_PASS_TMP"
$prevPassEnv = [Environment]::GetEnvironmentVariable($tempPassEnvName, "Process")
$prevEap = $ErrorActionPreference
$generatedSpkiSha256 = $null
$p12BackupPath = ""
$csrBackupPath = ""

try {
  [Environment]::SetEnvironmentVariable($tempPassEnvName, $plainPass, "Process")
  $ErrorActionPreference = "Continue"

  # Step A: generate new keystore into isolated staging path (old .p12/.csr remain untouched!)
  $genOut = (& $resolvedKeytool "-J-Duser.language=en" "-J-Duser.country=US" `
    -genkeypair `
    -alias $Alias `
    -keyalg EC `
    -keysize 256 `
    -sigalg SHA256withECDSA `
    -dname $DName `
    -keystore $stagedP12 `
    -storetype PKCS12 `
    -validity $ValidityDays `
    "-storepass:env" $tempPassEnvName `
    "-keypass:env" $tempPassEnvName 2>&1 | Out-String)
  if ($LASTEXITCODE -ne 0 -or -not [System.IO.File]::Exists($stagedP12) -or (Get-Item -LiteralPath $stagedP12).Length -le 0) {
    throw "keytool -genkeypair 失败 (exit=$LASTEXITCODE，旧密钥材料已完整保留): $genOut"
  }

  # Step B: export paired CSR into isolated staging path
  $csrOut = (& $resolvedKeytool "-J-Duser.language=en" "-J-Duser.country=US" `
    -certreq `
    -alias $Alias `
    -keystore $stagedP12 `
    -storetype PKCS12 `
    -sigalg SHA256withECDSA `
    -file $stagedCsr `
    "-storepass:env" $tempPassEnvName `
    "-keypass:env" $tempPassEnvName 2>&1 | Out-String)
  if ($LASTEXITCODE -ne 0 -or -not [System.IO.File]::Exists($stagedCsr) -or (Get-Item -LiteralPath $stagedCsr).Length -le 0) {
    throw "keytool -certreq 失败 (exit=$LASTEXITCODE，旧密钥材料已完整保留): $csrOut"
  }

  # Step C: validate BOTH staged .p12 and staged .csr and confirm their public keys match before replacing anything
  $listOut = (& $resolvedKeytool "-J-Duser.language=en" "-J-Duser.country=US" `
    -list -v `
    -alias $Alias `
    -keystore $stagedP12 `
    -storetype PKCS12 `
    "-storepass:env" $tempPassEnvName 2>&1 | Out-String)
  if ($LASTEXITCODE -ne 0) {
    throw "keytool -list 校验失败 (exit=$LASTEXITCODE，旧密钥材料已完整保留): $listOut"
  }
  $p12Fingerprint = Extract-Sha256FromKeytoolOutput -Text $listOut

  $verifyCsrOut = (& $resolvedKeytool "-J-Duser.language=en" "-J-Duser.country=US" `
    -printcertreq -file $stagedCsr 2>&1 | Out-String)
  if ($LASTEXITCODE -ne 0) {
    throw "keytool -printcertreq 校验新 CSR 失败 (exit=$LASTEXITCODE，旧密钥材料已完整保留): $verifyCsrOut"
  }

  $stagedP12Spki = Get-P12SpkiSha256 -KeytoolExe $resolvedKeytool -KeystoreFile $stagedP12 -KeyAlias $Alias -PassEnvName $tempPassEnvName
  $stagedCsrSpki = Get-CsrSpkiSha256 -CsrFile $stagedCsr
  if ([string]::IsNullOrWhiteSpace($stagedP12Spki) -or [string]::IsNullOrWhiteSpace($stagedCsrSpki) -or ($stagedP12Spki -cne $stagedCsrSpki)) {
    throw "新生成的 .p12 与 .csr 公钥一致性校验未通过（旧密钥材料已完整保留）"
  }
  $generatedSpkiSha256 = $stagedP12Spki

  # Step D: commit staged pair atomically with backup & rollback protection (N05)
  $ErrorActionPreference = "Stop"
  $stamp = Get-Date -Format "yyyyMMdd-HHmmss"
  $bakTag = [Guid]::NewGuid().ToString("N").Substring(0, 6)
  $p12Replaced = $false
  $p12ExistedBeforeCommit = [System.IO.File]::Exists($P12Path)
  $csrExistedBeforeCommit = [System.IO.File]::Exists($CsrPath)

  try {
    if ($p12ExistedBeforeCommit) {
      # Keep .p12 extension so backup also matches *.p12 in .gitignore
      $p12BackupPath = [System.IO.Path]::Combine($SignDir, "$FilePrefix.bak-$stamp-$bakTag.p12")
      [System.IO.File]::Replace($stagedP12, $P12Path, $p12BackupPath, $true)
    } else {
      [System.IO.File]::Move($stagedP12, $P12Path)
    }
    $p12Replaced = $true

    if ($csrExistedBeforeCommit) {
      # Keep .csr extension so backup also matches *.csr in .gitignore
      $csrBackupPath = [System.IO.Path]::Combine($SignDir, "$FilePrefix.bak-$stamp-$bakTag.csr")
      [System.IO.File]::Replace($stagedCsr, $CsrPath, $csrBackupPath, $true)
    } else {
      [System.IO.File]::Move($stagedCsr, $CsrPath)
    }
  } catch {
    # Roll back P12 if CSR replacement failed so .p12/.csr are never left mismatched
    if ($p12Replaced) {
      try {
        if ($p12ExistedBeforeCommit -and -not [string]::IsNullOrWhiteSpace($p12BackupPath) -and [System.IO.File]::Exists($p12BackupPath)) {
          [System.IO.File]::Copy($p12BackupPath, $P12Path, $true)
        } elseif (-not $p12ExistedBeforeCommit -and [System.IO.File]::Exists($P12Path)) {
          [System.IO.File]::Delete($P12Path)
        }
      } catch {
        Write-Warning "回滚 .p12 时出现异常，旧密钥备份位于: $p12BackupPath"
      }
    }
    throw "原子替换签名材料失败（已尝试回滚保留旧密钥）: $($_.Exception.Message)"
  }
} finally {
  $ErrorActionPreference = $prevEap
  if ($null -eq $prevPassEnv) {
    [Environment]::SetEnvironmentVariable($tempPassEnvName, $null, "Process")
  } else {
    [Environment]::SetEnvironmentVariable($tempPassEnvName, $prevPassEnv, "Process")
  }
  $plainPass = $null
  if ([System.IO.Directory]::Exists($stagingDir)) {
    try {
      Remove-Item -LiteralPath $stagingDir -Recurse -Force -ErrorAction SilentlyContinue
    } catch {
      # Best-effort staging cleanup
    }
  }
}

# N09: inspect any existing .cer AFTER new .p12/.csr are committed, comparing against the new public key!
$cerInfo = Resolve-CerInspection `
  -ExplicitCertPath $CertPath `
  -SearchDir $SignDir `
  -KeytoolExe $resolvedKeytool `
  -ReferenceSpkiSha256 $generatedSpkiSha256 `
  -ReferenceSourceLabel "新 .p12/.csr" `
  -WillRotateKeys $false

Write-Host "  [OK] 已生成 PKCS12 密钥库: $P12Path"
Write-Host "  [OK] 已生成 CSR 证书请求 : $CsrPath"
if (-not [string]::IsNullOrWhiteSpace($p12BackupPath)) {
  Write-Host "  [OK] 旧 .p12 已备份至    : $p12BackupPath"
}
if (-not [string]::IsNullOrWhiteSpace($csrBackupPath)) {
  Write-Host "  [OK] 旧 .csr 已备份至    : $csrBackupPath"
}
if ($null -ne $p12Fingerprint) {
  Write-Host "  [OK] .p12 自签证书 SHA256: $($p12Fingerprint.Colon)"
  Write-Host "       （去冒号紧凑格式）  : $($p12Fingerprint.Compact)"
}
if ($cerInfo.MatchStatus -eq "Matched" -and $null -ne $cerInfo.Fingerprint) {
  Write-Host "  [OK] 已匹配 .cer 权威 SHA256: $($cerInfo.Fingerprint.Colon) ($($cerInfo.Path))"
} elseif ($cerInfo.MatchStatus -eq "Mismatched") {
  Write-Warning "检测到已有证书 $($cerInfo.Path)，但其公钥与本次新生成的 .p12/.csr 不匹配！切勿将旧 .cer 指纹填入 AGC，请重新上传新 .csr 下载新 .cer。"
} elseif ($cerInfo.MatchStatus -eq "Unverified") {
  Write-Warning "检测到已有证书 $($cerInfo.Path)，但未能核验其公钥是否与当前密钥匹配。"
}

Write-Host ""
Write-Host "[4/4] 输出 AGC 填写对照表"
Write-AgcMappingTable `
  -AppSummary $appSummary `
  -DeviceInfo $deviceInfo `
  -ResolvedP12 $P12Path `
  -ResolvedCsr $CsrPath `
  -CerInfo $cerInfo `
  -P12Fingerprint $p12Fingerprint `
  -KeyAlias $Alias `
  -SuggestedBundleName $PrivateBundleName `
  -GitGuardFooter $gitGuardFooter
exit 0
