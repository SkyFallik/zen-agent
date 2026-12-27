param(
  [string]$ProfilePath = "",
  [string]$ZenInstallDir = "C:\Program Files\Zen Browser"
)

$ErrorActionPreference = "Stop"

function Resolve-ZenProfile {
  if ($ProfilePath -and (Test-Path $ProfilePath)) { return $ProfilePath }
  $zenRoaming = Join-Path $env:APPDATA "zen"
  $profilesIni = Join-Path $zenRoaming "profiles.ini"
  if (Test-Path $profilesIni) {
    foreach ($line in (Get-Content $profilesIni)) {
      if ($line -match '^Default=(.+)$') {
        $rel = ($Matches[1].Trim() -replace '/', '\')
        $candidate = if ([IO.Path]::IsPathRooted($rel)) { $rel } else { Join-Path $zenRoaming $rel }
        if (Test-Path $candidate) { return $candidate }
      }
    }
  }
  $first = Get-ChildItem (Join-Path $zenRoaming "Profiles") -Directory -ErrorAction SilentlyContinue | Select-Object -First 1
  if ($first) { return $first.FullName }
  return ""
}

$resolvedProfile = Resolve-ZenProfile

if ($resolvedProfile -and (Test-Path $resolvedProfile)) {
  $chromeDir = Join-Path $resolvedProfile "chrome"
  Remove-Item (Join-Path $chromeDir "zen-agent") -Recurse -Force -ErrorAction SilentlyContinue
  Remove-Item (Join-Path $chromeDir "JS\zen-agent.uc.mjs") -Force -ErrorAction SilentlyContinue

  $userChrome = Join-Path $chromeDir "userChrome.css"
  if (Test-Path $userChrome) {
    $raw = Get-Content -Raw $userChrome
    if ($raw -match '/\* zen-agent begin \*/') {
      $cleaned = [regex]::Replace($raw, '(?s)/\* zen-agent begin \*/.*?/\* zen-agent end \*/\r?\n?', '')
    } else {
      $cleaned = ($raw -split "`r?`n" | Where-Object { $_ -notmatch '^\s*@import\s+url\(["'']?zen-agent/zen-agent\.css["'']?\)\s*;\s*$' }) -join "`r`n"
    }
    [IO.File]::WriteAllText($userChrome, $cleaned, [Text.UTF8Encoding]::new($false))
  }

  $userJs = Join-Path $resolvedProfile "user.js"
  if (Test-Path $userJs) {
    $rawJs = Get-Content -Raw $userJs
    if ($rawJs -match '// zen-agent begin') {
      $cleanedJs = [regex]::Replace($rawJs, '(?s)\r?\n?// zen-agent begin.*?// zen-agent end\r?\n?', '')
      [IO.File]::WriteAllText($userJs, $cleanedJs, [Text.UTF8Encoding]::new($false))
    }
  }
  Write-Host "[zen-agent] Removed mod files from $chromeDir"
}

function Normalize-Text([string]$Text) {
  if ($null -eq $Text) { return "" }
  return (($Text -replace "`r`n", "`n").TrimEnd())
}

$managedConfigJs = @'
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

$managedConfigPrefs = @'
// zen-agent-autoconfig-v1
pref("general.config.obscure_value", 0);
pref("general.config.filename", "config.js");
pref("general.config.sandbox_enabled", false);
'@

# Remove autoconfig files ONLY when the entire file matches a Zen Agent managed template
$targets = @(
  @{ Path = (Join-Path $ZenInstallDir "config.js"); Templates = @($managedConfigJs, ($managedConfigJs -replace "// zen-agent-autoconfig-v1`r?`n", "")) },
  @{ Path = (Join-Path $ZenInstallDir "defaults\pref\config-prefs.js"); Templates = @($managedConfigPrefs, ($managedConfigPrefs -replace "// zen-agent-autoconfig-v1`r?`n", "")) }
)
foreach ($entry in $targets) {
  if (Test-Path $entry.Path) {
    $norm = Normalize-Text (Get-Content -Raw $entry.Path -ErrorAction SilentlyContinue)
    $exactMatch = $false
    foreach ($tpl in $entry.Templates) {
      if ([string]::Equals($norm, (Normalize-Text $tpl), [StringComparison]::Ordinal)) { $exactMatch = $true; break }
    }
    if ($exactMatch) {
      try {
        Remove-Item $entry.Path -Force
        Write-Host "[zen-agent] Removed managed autoconfig file $($entry.Path)"
      } catch {
        Write-Warning "[zen-agent] Run as Administrator to remove $($entry.Path) (harmless if left behind)."
      }
    } else {
      Write-Host "[zen-agent] Leaving customized $($entry.Path) untouched."
    }
  }
}

$runKey = "HKCU:\Software\Microsoft\Windows\CurrentVersion\Run"
Remove-ItemProperty -Path $runKey -Name "ZenAgentBridge" -ErrorAction SilentlyContinue
Write-Host "[zen-agent] Uninstalled. Restart Zen Browser to apply."
