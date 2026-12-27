param(
  [string]$ZenInstallDir = "C:\Program Files\Zen Browser",
  [string]$ProfilePath = "",
  [switch]$AddAutostart
)

$ErrorActionPreference = "Stop"
$RepoRoot = Split-Path -Parent $PSScriptRoot
$ZenModSrc = Join-Path $RepoRoot "zen-mod"

function Resolve-ZenProfile {
  if ($ProfilePath -and (Test-Path $ProfilePath)) { return $ProfilePath }
  $zenRoaming = Join-Path $env:APPDATA "zen"
  $profilesIni = Join-Path $zenRoaming "profiles.ini"
  if (Test-Path $profilesIni) {
    $lines = Get-Content $profilesIni
    foreach ($line in $lines) {
      if ($line -match '^Default=(.+)$') {
        $rel = ($Matches[1].Trim() -replace '/', '\')
        $candidate = if ([IO.Path]::IsPathRooted($rel)) { $rel } else { Join-Path $zenRoaming $rel }
        if (Test-Path $candidate) { return $candidate }
      }
    }
  }
  $first = Get-ChildItem (Join-Path $zenRoaming "Profiles") -Directory -ErrorAction SilentlyContinue | Select-Object -First 1
  if ($first) { return $first.FullName }
  throw "Could not find Zen Browser profile folder. Pass -ProfilePath explicitly."
}

function New-RandomHex([int]$ByteCount = 24) {
  $bytes = New-Object byte[] $ByteCount
  [Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($bytes)
  return (($bytes | ForEach-Object { $_.ToString("x2") }) -join "")
}

$profileDir = Resolve-ZenProfile
$chromeDir = Join-Path $profileDir "chrome"
$destModDir = Join-Path $chromeDir "zen-agent"
New-Item -ItemType Directory -Force -Path $chromeDir | Out-Null
New-Item -ItemType Directory -Force -Path $destModDir | Out-Null

# 1. Copy zen-mod files into <profile>/chrome/zen-agent/
Copy-Item -Path (Join-Path $ZenModSrc "*") -Destination $destModDir -Recurse -Force
Write-Host "[zen-agent] Installed mod files to $destModDir"

# If user already has fx-autoconfig JS folder, also copy script there
$existingJsDir = Join-Path $chromeDir "JS"
if (Test-Path $existingJsDir) {
  Copy-Item -Path (Join-Path $ZenModSrc "zen-agent.uc.mjs") -Destination (Join-Path $existingJsDir "zen-agent.uc.mjs") -Force
  Write-Host "[zen-agent] Detected existing fx-autoconfig JS folder; copied zen-agent.uc.mjs there."
}

# 2. Ensure userChrome.css imports zen-agent.css inside a marked block
$userChrome = Join-Path $chromeDir "userChrome.css"
$cssBlock = "/* zen-agent begin */`r`n@import url(""zen-agent/zen-agent.css"");`r`n/* zen-agent end */"
if (Test-Path $userChrome) {
  $css = Get-Content -Raw $userChrome
  if ($css -notlike "*zen-agent/zen-agent.css*") {
    [IO.File]::WriteAllText($userChrome, "$cssBlock`r`n$css", [Text.UTF8Encoding]::new($false))
  }
} else {
  [IO.File]::WriteAllText($userChrome, "$cssBlock`r`n", [Text.UTF8Encoding]::new($false))
}

# 3. Enable legacy stylesheets in user.js inside a marked block
$userJs = Join-Path $profileDir "user.js"
$jsBlock = "// zen-agent begin`r`nuser_pref(""toolkit.legacyUserProfileCustomizations.stylesheets"", true);`r`n// zen-agent end"
if (Test-Path $userJs) {
  $js = Get-Content -Raw $userJs
  if ($js -notlike "*toolkit.legacyUserProfileCustomizations.stylesheets*") {
    [IO.File]::WriteAllText($userJs, "$js`r`n$jsBlock`r`n", [Text.UTF8Encoding]::new($false))
  }
} else {
  [IO.File]::WriteAllText($userJs, "$jsBlock`r`n", [Text.UTF8Encoding]::new($false))
}

# 4. Install minimal autoconfig hook in Zen install dir without overwriting foreign config.js/prefs
$configJsPath = Join-Path $ZenInstallDir "config.js"
$prefDir = Join-Path $ZenInstallDir "defaults\pref"
$configPrefsPath = Join-Path $prefDir "config-prefs.js"

$configJsContent = @'
// skip 1st line
// zen-agent-autoconfig-v1
try {
  const dirSvc = Cc["@mozilla.org/file/directory_service;1"].getService(Ci.nsIProperties);
  const reg = Components.manager.QueryInterface(Ci.nsIComponentRegistrar);

  const utilsManifest = dirSvc.get("UChrm", Ci.nsIFile);
  utilsManifest.append("utils");
  utilsManifest.append("chrome.manifest");
  if (utilsManifest.exists()) {
    reg.autoRegister(utilsManifest);
    ChromeUtils.importESModule("chrome://userchromejs/content/boot.sys.mjs");
  }

  const zaManifest = dirSvc.get("UChrm", Ci.nsIFile);
  zaManifest.append("zen-agent");
  zaManifest.append("chrome.manifest");
  if (zaManifest.exists()) {
    reg.autoRegister(zaManifest);
    ChromeUtils.importESModule("chrome://zen-agent/content/boot.sys.mjs");
  }
} catch (ex) {}
'@

$configPrefsContent = @'
// zen-agent-autoconfig-v1
pref("general.config.obscure_value", 0);
pref("general.config.filename", "config.js");
pref("general.config.sandbox_enabled", false);
'@

function Normalize-Text([string]$Text) {
  if ($null -eq $Text) { return "" }
  return (($Text -replace "`r`n", "`n").TrimEnd())
}

$legacyConfigJsContent = ($configJsContent -replace "// zen-agent-autoconfig-v1`r?`n", "")
$legacyConfigPrefsContent = ($configPrefsContent -replace "// zen-agent-autoconfig-v1`r?`n", "")

if (Test-Path $ZenInstallDir) {
  $writeConfigJs = $true
  $writeConfigPrefs = $true
  $blockedByForeign = $false

  if (Test-Path $configJsPath) {
    $existingCfgNorm = Normalize-Text (Get-Content -Raw $configJsPath -ErrorAction SilentlyContinue)
    $isManagedCfg =
      [string]::Equals($existingCfgNorm, (Normalize-Text $configJsContent), [StringComparison]::Ordinal) -or
      [string]::Equals($existingCfgNorm, (Normalize-Text $legacyConfigJsContent), [StringComparison]::Ordinal)
    if ($isManagedCfg) {
      $writeConfigJs = $true
    } elseif ($existingCfgNorm -like "*zen-agent/content/boot.sys.mjs*" -or (Test-Path $existingJsDir)) {
      $writeConfigJs = $false
      Write-Host "[zen-agent] Existing config.js already loads Zen Agent or userChrome scripts; keeping it untouched."
    } else {
      $blockedByForeign = $true
      Write-Warning "[zen-agent] Found an existing custom config.js at $configJsPath that is not managed by Zen Agent."
      Write-Warning "            Refusing to overwrite it. Add Zen Agent's boot.sys.mjs loader to your config.js manually or install via Sine."
    }
  }

  if (-not $blockedByForeign -and (Test-Path $configPrefsPath)) {
    $existingPrefsNorm = Normalize-Text (Get-Content -Raw $configPrefsPath -ErrorAction SilentlyContinue)
    $isManagedPrefs =
      [string]::Equals($existingPrefsNorm, (Normalize-Text $configPrefsContent), [StringComparison]::Ordinal) -or
      [string]::Equals($existingPrefsNorm, (Normalize-Text $legacyConfigPrefsContent), [StringComparison]::Ordinal)
    if ($isManagedPrefs) {
      $writeConfigPrefs = $true
    } elseif ($existingPrefsNorm -like '*general.config.filename*' -and $existingPrefsNorm -like '*config.js*') {
      $writeConfigPrefs = $false
      Write-Host "[zen-agent] Existing config-prefs.js already points to config.js; keeping it untouched."
    } else {
      $blockedByForeign = $true
      Write-Warning "[zen-agent] Found an existing custom config-prefs.js at $configPrefsPath. Refusing to overwrite it."
    }
  }

  if (-not $blockedByForeign -and ($writeConfigJs -or $writeConfigPrefs)) {
    try {
      New-Item -ItemType Directory -Force -Path $prefDir | Out-Null
      if ($writeConfigJs) {
        [IO.File]::WriteAllText($configJsPath, $configJsContent, [Text.UTF8Encoding]::new($false))
      }
      if ($writeConfigPrefs) {
        [IO.File]::WriteAllText($configPrefsPath, $configPrefsContent, [Text.UTF8Encoding]::new($false))
      }
      Write-Host "[zen-agent] Installed autoconfig hook into $ZenInstallDir"
    } catch {
      Write-Host "[zen-agent] Writing to $ZenInstallDir requires Administrator permission; requesting UAC..."
      # Pass Base64-encoded command directly to elevated PowerShell (no writable temp script on disk)
      $cfgB64 = [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($configJsContent))
      $prefB64 = [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($configPrefsContent))
      $prefDirEsc = $prefDir.Replace("'", "''")
      $cfgPathEsc = $configJsPath.Replace("'", "''")
      $prefPathEsc = $configPrefsPath.Replace("'", "''")

      $lines = @(
        "`$ErrorActionPreference = 'Stop'"
        "New-Item -ItemType Directory -Force -Path '$prefDirEsc' | Out-Null"
      )
      if ($writeConfigJs) {
        $lines += "[IO.File]::WriteAllBytes('$cfgPathEsc', [Convert]::FromBase64String('$cfgB64'))"
      }
      if ($writeConfigPrefs) {
        $lines += "[IO.File]::WriteAllBytes('$prefPathEsc', [Convert]::FromBase64String('$prefB64'))"
      }
      $elevatedCmd = ($lines -join "; ")
      $encoded = [Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes($elevatedCmd))

      Start-Process powershell -Verb RunAs -Wait -ArgumentList "-NoProfile -ExecutionPolicy Bypass -EncodedCommand $encoded"
      if (Test-Path $configJsPath) {
        Write-Host "[zen-agent] Autoconfig hook installed with elevation."
      } else {
        Write-Warning "[zen-agent] Autoconfig hook was not written. Run this script as Administrator to finish."
      }
    }
  }
} else {
  Write-Warning "Zen Browser install directory not found at $ZenInstallDir. Pass -ZenInstallDir if installed elsewhere."
}

# 5. Write ~/.zen-agent/bridge.json with owner-only ACL and separate chrome/UI tokens
$meSid = [Security.Principal.WindowsIdentity]::GetCurrent().User
$daclSection = [Security.AccessControl.AccessControlSections]::Access
function Get-DaclOnly([string]$TargetPath, [bool]$IsDir) {
  if ($IsDir) {
    $item = [IO.DirectoryInfo]::new($TargetPath)
  } else {
    $item = [IO.FileInfo]::new($TargetPath)
  }
  if ($PSVersionTable.PSVersion.Major -ge 6) {
    return [IO.FileSystemAclExtensions]::GetAccessControl($item, $daclSection)
  }
  return $item.GetAccessControl($daclSection)
}

function Test-OwnerOnlyAcl([string]$TargetPath, [bool]$IsDir) {
  if (-not (Test-Path -LiteralPath $TargetPath)) { return $false }
  try {
    $acl = Get-DaclOnly $TargetPath $IsDir
    if (-not $acl.AreAccessRulesProtected) { return $false }
    $rules = @($acl.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier]))
    if ($rules.Count -eq 0) { return $false }
    foreach ($r in $rules) {
      if ($r.IsInherited) { return $false }
      if ($r.IdentityReference -ne $meSid) { return $false }
      if ($r.AccessControlType -ne [Security.AccessControl.AccessControlType]::Allow) { return $false }
    }
    return $true
  } catch {
    return $false
  }
}

function Set-OwnerOnlyAcl([string]$TargetPath, [bool]$IsDir) {
  $acl = Get-DaclOnly $TargetPath $IsDir
  $acl.SetAccessRuleProtection($true, $false)
  foreach ($r in @($acl.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier]))) {
    [void]$acl.RemoveAccessRuleSpecific($r)
  }
  $inherit = if ($IsDir) {
    [Security.AccessControl.InheritanceFlags]::ContainerInherit -bor [Security.AccessControl.InheritanceFlags]::ObjectInherit
  } else {
    [Security.AccessControl.InheritanceFlags]::None
  }
  $rule = New-Object Security.AccessControl.FileSystemAccessRule(
    $meSid,
    [Security.AccessControl.FileSystemRights]::FullControl,
    $inherit,
    [Security.AccessControl.PropagationFlags]::None,
    [Security.AccessControl.AccessControlType]::Allow
  )
  $acl.SetAccessRule($rule)
  $item = if ($IsDir) { [IO.DirectoryInfo]::new($TargetPath) } else { [IO.FileInfo]::new($TargetPath) }
  if ($PSVersionTable.PSVersion.Major -ge 6) {
    [IO.FileSystemAclExtensions]::SetAccessControl($item, $acl)
  } else {
    $item.SetAccessControl($acl)
  }
  if (-not (Test-OwnerOnlyAcl $TargetPath $IsDir)) {
    throw "Failed to verify owner-only ACL on $TargetPath"
  }
}

$zaConfigDir = Join-Path $env:USERPROFILE ".zen-agent"
$bridgeJsonPath = Join-Path $zaConfigDir "bridge.json"
$dirExisted = Test-Path -LiteralPath $zaConfigDir
$dirWasPrivate = if ($dirExisted) { Test-OwnerOnlyAcl $zaConfigDir $true } else { $true }
$fileExisted = Test-Path -LiteralPath $bridgeJsonPath
$fileWasPrivate = if ($fileExisted) { Test-OwnerOnlyAcl $bridgeJsonPath $false } else { $true }

if (-not $dirExisted) {
  New-Item -ItemType Directory -Force -Path $zaConfigDir | Out-Null
}
Set-OwnerOnlyAcl $zaConfigDir $true

$existingCfg = $null
if ($fileExisted) {
  try { $existingCfg = Get-Content -Raw -LiteralPath $bridgeJsonPath | ConvertFrom-Json } catch {}
}
$hasValidSeparateTokens =
  $dirWasPrivate -and
  $fileWasPrivate -and
  $existingCfg -and
  $existingCfg.token -and $existingCfg.token.Length -ge 24 -and
  $existingCfg.uiToken -and $existingCfg.uiToken.Length -ge 24 -and
  $existingCfg.uiToken -ne $existingCfg.token

$token = if ($hasValidSeparateTokens) { $existingCfg.token } else { New-RandomHex 24 }
$uiToken = if ($hasValidSeparateTokens) { $existingCfg.uiToken } else { New-RandomHex 24 }
$port = if ($existingCfg -and $existingCfg.port) { [int]$existingCfg.port } else { 47123 }
$nodeCmd = (Get-Command node -ErrorAction SilentlyContinue).Source
$bridgeCfg = [ordered]@{
  port        = $port
  token       = $token
  uiToken     = $uiToken
  repoRoot    = $RepoRoot
  nodePath    = if ($nodeCmd) { $nodeCmd } else { "node" }
  bridgeEntry = Join-Path $RepoRoot "dist\bridge\index.js"
  launcherVbs = Join-Path $RepoRoot "scripts\start-bridge-hidden.vbs"
}

$tmpBridgePath = Join-Path $zaConfigDir (".bridge." + [Guid]::NewGuid().ToString("N") + ".tmp")
try {
  [IO.File]::WriteAllText($tmpBridgePath, "", [Text.UTF8Encoding]::new($false))
  Set-OwnerOnlyAcl $tmpBridgePath $false
  [IO.File]::WriteAllText($tmpBridgePath, ($bridgeCfg | ConvertTo-Json -Depth 4), [Text.UTF8Encoding]::new($false))
  Move-Item -LiteralPath $tmpBridgePath -Destination $bridgeJsonPath -Force
  if (-not (Test-OwnerOnlyAcl $bridgeJsonPath $false)) {
    Set-OwnerOnlyAcl $bridgeJsonPath $false
  }
} catch {
  Remove-Item -LiteralPath $tmpBridgePath -Force -ErrorAction SilentlyContinue
  throw
}
Write-Host "[zen-agent] Saved silent auto-launch config to $bridgeJsonPath"

# 6. Optional Windows autostart for local bridge
if ($AddAutostart) {
  $vbs = Join-Path $RepoRoot "scripts\start-bridge-hidden.vbs"
  $runKey = "HKCU:\Software\Microsoft\Windows\CurrentVersion\Run"
  Set-ItemProperty -Path $runKey -Name "ZenAgentBridge" -Value "wscript.exe `"$vbs`""
  Write-Host "[zen-agent] Added ZenAgentBridge to Windows startup."
}

Write-Host ""
Write-Host "Done! Restart Zen Browser and press Alt+E (the local bridge starts automatically in the background with no CMD window)."
