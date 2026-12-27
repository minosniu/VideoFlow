# VideoFlow (vf) one-line installer for Windows PowerShell (5.1 and 7+).
# Usage:
#   irm https://github.com/minosniu/VideoFlow/releases/latest/download/install.ps1 | iex
#   & ([scriptblock]::Create((irm https://github.com/minosniu/VideoFlow/releases/latest/download/install.ps1))) -Version v0.5.27
#   & ([scriptblock]::Create((irm https://github.com/minosniu/VideoFlow/releases/latest/download/install.ps1))) -Uninstall

[CmdletBinding()]
param(
    [string]$Version = $(if ($env:VF_VERSION) { $env:VF_VERSION } else { "latest" }),
    [string]$InstallDir = $(if ($env:VF_INSTALL_DIR) { $env:VF_INSTALL_DIR } else { Join-Path $env:LOCALAPPDATA "VideoFlow" }),
    [string]$BinDir = $(if ($env:VF_BIN_DIR) { $env:VF_BIN_DIR } else { "" }),
    [switch]$NoModifyPath,
    [switch]$Uninstall
)

Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"

if ($PSVersionTable.PSVersion.Major -lt 6) {
    [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
}

$Repo = if ($env:VF_REPO) { $env:VF_REPO } else { "minosniu/VideoFlow" }
$GitHubBase = if ($env:VF_GITHUB_BASE) { $env:VF_GITHUB_BASE.TrimEnd('/') } else { "https://github.com" }
$NodeDistBase = if ($env:VF_NODE_DIST_BASE) { $env:VF_NODE_DIST_BASE.TrimEnd('/') } else { "https://nodejs.org/dist" }
$NodeVersion = if ($env:VF_NODE_VERSION) { $env:VF_NODE_VERSION } else { "22.14.0" }
$ForcePortableNode = ($env:VF_FORCE_PORTABLE_NODE -eq "1")
if (-not $NoModifyPath -and $env:VF_NO_MODIFY_PATH -eq "1") {
    $NoModifyPath = $true
}
if ([string]::IsNullOrWhiteSpace($BinDir)) {
    $BinDir = Join-Path $InstallDir "bin"
}

$MinNodeVersion = [Version]"22.13.0"
$MinGitVersion = [Version]"2.40.0"

function Write-Info([string]$Message) {
    Write-Host "[videoflow] $Message"
}

function Write-Warn([string]$Message) {
    Write-Warning "[videoflow] $Message"
}

function Parse-SemVer([string]$Raw) {
    if ([string]::IsNullOrWhiteSpace($Raw)) { return $null }
    if ($Raw -match '(\d+)\.(\d+)\.(\d+)') {
        return [Version]"$($Matches[1]).$($Matches[2]).$($Matches[3])"
    }
    return $null
}

function Get-FileSha256([string]$Path) {
    return (Get-FileHash -Path $Path -Algorithm SHA256).Hash.ToLowerInvariant()
}

function Verify-Checksum([string]$FilePath, [string]$ChecksumsFile, [string]$FileName) {
    $expected = $null
    foreach ($line in (Get-Content -Path $ChecksumsFile)) {
        if ($line -match '^\s*([0-9a-fA-F]{64})\s+\*?(.+?)\s*$') {
            if ($Matches[2] -eq $FileName) {
                $expected = $Matches[1].ToLowerInvariant()
                break
            }
        }
    }
    if (-not $expected) {
        throw "Checksum entry for $FileName not found in $ChecksumsFile"
    }
    $actual = Get-FileSha256 -Path $FilePath
    if ($actual -ne $expected) {
        throw "SHA256 mismatch for $FileName (expected $expected, got $actual)"
    }
}

function Set-DirectoryLink([string]$LinkPath, [string]$TargetPath) {
    if (Test-Path -LiteralPath $LinkPath) {
        $item = Get-Item -LiteralPath $LinkPath -Force
        if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) {
            $item.Delete()
        } else {
            Remove-Item -LiteralPath $LinkPath -Recurse -Force
        }
    }
    try {
        New-Item -ItemType Junction -Path $LinkPath -Target $TargetPath | Out-Null
    } catch {
        # Fallback if junctions are blocked in a restricted environment
        Copy-Item -LiteralPath $TargetPath -Destination $LinkPath -Recurse -Force
    }
}

function Resolve-ReleaseTag([string]$RequestedVersion) {
    if ($RequestedVersion -eq "latest") {
        Write-Info "Resolving latest VideoFlow release..."
        $url = "$GitHubBase/$Repo/releases/latest"
        $req = [Net.HttpWebRequest]::Create($url)
        $req.Method = "HEAD"
        $req.AllowAutoRedirect = $true
        $req.UserAgent = "VideoFlow-Installer"
        $resp = $req.GetResponse()
        try {
            $finalUrl = $resp.ResponseUri.AbsoluteUri
        } finally {
            $resp.Close()
        }
        if ($finalUrl -match '/tag/([^/?#]+)$') {
            return $Matches[1]
        }
        throw "Could not determine latest release tag from URL: $finalUrl"
    }
    if ($RequestedVersion.StartsWith("v")) {
        return $RequestedVersion
    }
    return "v$RequestedVersion"
}

function Get-WindowsArch {
    $arch = $env:PROCESSOR_ARCHITECTURE
    if ($env:PROCESSOR_ARCHITEW6432) {
        $arch = $env:PROCESSOR_ARCHITEW6432
    }
    switch ($arch.ToUpperInvariant()) {
        "AMD64" { return "x64" }
        "ARM64" { return "arm64" }
        default { throw "Unsupported Windows architecture: $arch" }
    }
}

function Ensure-Node([string]$TempDir) {
    $portableNode = Join-Path $InstallDir "runtime\current\node.exe"

    if (-not $ForcePortableNode) {
        $sysNode = Get-Command node -ErrorAction SilentlyContinue
        if ($sysNode) {
            try {
                $sysVerRaw = (& $sysNode.Source --version 2>$null | Select-Object -First 1)
                $sysVer = Parse-SemVer $sysVerRaw
                if ($sysVer -and $sysVer -ge $MinNodeVersion) {
                    Write-Info "Using system Node.js $sysVerRaw"
                    return
                }
                Write-Info "System Node.js ($sysVerRaw) is older than required v$MinNodeVersion."
            } catch {
                # Fall through to portable Node
            }
        }

        if (Test-Path -LiteralPath $portableNode) {
            try {
                $portVerRaw = (& $portableNode --version 2>$null | Select-Object -First 1)
                $portVer = Parse-SemVer $portVerRaw
                if ($portVer -and $portVer -ge $MinNodeVersion) {
                    Write-Info "Using existing portable Node.js $portVerRaw"
                    return
                }
            } catch {
                # Re-provision portable Node
            }
        }
    }

    $arch = Get-WindowsArch
    $zipName = "node-v$NodeVersion-win-$arch.zip"
    $baseUrl = "$NodeDistBase/v$NodeVersion"
    $shasumsPath = Join-Path $TempDir "NODE_SHASUMS256.txt"
    $zipPath = Join-Path $TempDir $zipName

    Write-Info "Downloading portable Node.js v$NodeVersion (win-$arch)..."
    Invoke-WebRequest -Uri "$baseUrl/SHASUMS256.txt" -OutFile $shasumsPath -UseBasicParsing
    Invoke-WebRequest -Uri "$baseUrl/$zipName" -OutFile $zipPath -UseBasicParsing

    Verify-Checksum -FilePath $zipPath -ChecksumsFile $shasumsPath -FileName $zipName

    $extractRoot = Join-Path $TempDir "node-extract"
    Expand-Archive -Path $zipPath -DestinationPath $extractRoot -Force

    $innerDir = Join-Path $extractRoot "node-v$NodeVersion-win-$arch"
    if (-not (Test-Path -LiteralPath (Join-Path $innerDir "node.exe"))) {
        throw "Extracted Node.js archive is missing node.exe"
    }

    $runtimeRoot = Join-Path $InstallDir "runtime"
    New-Item -ItemType Directory -Path $runtimeRoot -Force | Out-Null
    $nodeTarget = Join-Path $runtimeRoot "v$NodeVersion"
    if (Test-Path -LiteralPath $nodeTarget) {
        Remove-Item -LiteralPath $nodeTarget -Recurse -Force
    }
    Move-Item -LiteralPath $innerDir -Destination $nodeTarget
    Set-DirectoryLink -LinkPath (Join-Path $runtimeRoot "current") -TargetPath $nodeTarget

    $installedVerRaw = (& $portableNode --version 2>$null | Select-Object -First 1)
    $installedVer = Parse-SemVer $installedVerRaw
    if (-not $installedVer -or $installedVer -lt $MinNodeVersion) {
        throw "Provisioned portable Node.js ($installedVerRaw) does not meet >= v$MinNodeVersion"
    }
    Write-Info "Provisioned portable Node.js $installedVerRaw at $(Join-Path $runtimeRoot 'current')"
}

function Install-VideoFlow([string]$Tag, [string]$TempDir) {
    $ver = $Tag.TrimStart("v")
    if ($ver -notmatch '^\d+\.\d+\.\d+') {
        throw "Invalid version format: $Tag"
    }

    $tarCmd = Get-Command tar.exe -ErrorAction SilentlyContinue
    if (-not $tarCmd) {
        $tarCmd = Get-Command tar -ErrorAction SilentlyContinue
    }
    if (-not $tarCmd) {
        throw "tar.exe is required to extract VideoFlow archives (built into Windows 10 1803+ / Windows 11)."
    }

    $tgzName = "videoflow-$ver.tgz"
    $releaseBase = "$GitHubBase/$Repo/releases/download/$Tag"
    $sumsPath = Join-Path $TempDir "SHA256SUMS"
    $tgzPath = Join-Path $TempDir $tgzName

    Write-Info "Downloading VideoFlow $Tag..."
    Invoke-WebRequest -Uri "$releaseBase/SHA256SUMS" -OutFile $sumsPath -UseBasicParsing
    Invoke-WebRequest -Uri "$releaseBase/$tgzName" -OutFile $tgzPath -UseBasicParsing

    Verify-Checksum -FilePath $tgzPath -ChecksumsFile $sumsPath -FileName $tgzName

    $extractDir = Join-Path $TempDir "vf-extract"
    New-Item -ItemType Directory -Path $extractDir -Force | Out-Null
    & $tarCmd.Source -xzf $tgzPath --strip-components=1 -C $extractDir
    if ($LASTEXITCODE -ne 0) {
        throw "Failed to extract $tgzName (tar exit code $LASTEXITCODE)"
    }

    if (-not (Test-Path -LiteralPath (Join-Path $extractDir "dist\cli.js"))) {
        throw "Archive missing dist/cli.js"
    }
    if (-not (Test-Path -LiteralPath (Join-Path $extractDir "package.json"))) {
        throw "Archive missing package.json"
    }

    $versionsDir = Join-Path $InstallDir "versions"
    New-Item -ItemType Directory -Path $versionsDir -Force | Out-Null
    $versionTarget = Join-Path $versionsDir $ver
    if (Test-Path -LiteralPath $versionTarget) {
        Remove-Item -LiteralPath $versionTarget -Recurse -Force
    }
    Move-Item -LiteralPath $extractDir -Destination $versionTarget
    Set-DirectoryLink -LinkPath (Join-Path $InstallDir "current") -TargetPath $versionTarget

    New-Item -ItemType Directory -Path $BinDir -Force | Out-Null

    $cmdWrapper = @"
@echo off
setlocal
set "VF_HOME=%VF_INSTALL_DIR%"
if "%VF_HOME%"=="" set "VF_HOME=$InstallDir"
set "PORTABLE_NODE=%VF_HOME%\runtime\current\node.exe"
if exist "%PORTABLE_NODE%" (
  "%PORTABLE_NODE%" "%VF_HOME%\current\dist\cli.js" %*
  exit /b %ERRORLEVEL%
)
where node >nul 2>nul
if %ERRORLEVEL%==0 (
  node "%VF_HOME%\current\dist\cli.js" %*
  exit /b %ERRORLEVEL%
)
echo Error: Node.js ^>= 22.13.0 is required to run vf. Re-run the installer to provision Node automatically. 1>&2
exit /b 1
"@
    Set-Content -LiteralPath (Join-Path $BinDir "vf.cmd") -Value $cmdWrapper -Encoding ASCII

    $ps1Wrapper = @"
`$vfHome = if (`$env:VF_INSTALL_DIR) { `$env:VF_INSTALL_DIR } else { '$($InstallDir.Replace("'", "''"))' }
`$portableNode = Join-Path `$vfHome 'runtime\current\node.exe'
`$cliJs = Join-Path `$vfHome 'current\dist\cli.js'
if (Test-Path -LiteralPath `$portableNode) {
    & `$portableNode `$cliJs @args
    exit `$LASTEXITCODE
}
`$sysNode = Get-Command node -ErrorAction SilentlyContinue
if (`$sysNode) {
    & `$sysNode.Source `$cliJs @args
    exit `$LASTEXITCODE
}
[Console]::Error.WriteLine('Error: Node.js >= 22.13.0 is required to run vf. Re-run the installer to provision Node automatically.')
exit 1
"@
    Set-Content -LiteralPath (Join-Path $BinDir "vf.ps1") -Value $ps1Wrapper -Encoding UTF8
}

function Check-GitPrereqs {
    $gitCmd = Get-Command git -ErrorAction SilentlyContinue
    if (-not $gitCmd) {
        Write-Warn "git is not installed. VideoFlow requires Git >= $MinGitVersion and Git LFS."
        Write-Warn "Install on Windows: winget install Git.Git GitHub.GitLFS"
        return
    }
    $gitVerRaw = (& $gitCmd.Source --version 2>$null | Select-Object -First 1)
    $gitVer = Parse-SemVer $gitVerRaw
    if (-not $gitVer -or $gitVer -lt $MinGitVersion) {
        Write-Warn "Detected $gitVerRaw, but VideoFlow requires Git >= $MinGitVersion."
        Write-Warn "Upgrade on Windows: winget upgrade Git.Git"
    }
    & $gitCmd.Source lfs version *> $null
    if ($LASTEXITCODE -ne 0) {
        Write-Warn "git-lfs is not installed. Install with: winget install GitHub.GitLFS && git lfs install"
    }
}

function Configure-UserPath {
    $currentEntries = ($env:PATH -split ';') | Where-Object { $_ -ne '' }
    $inSession = $currentEntries | Where-Object { $_.TrimEnd('\') -ieq $BinDir.TrimEnd('\') }
    if (-not $inSession) {
        $env:PATH = "$BinDir;$env:PATH"
    }

    if ($NoModifyPath) {
        Write-Info "Add $BinDir to your PATH to run 'vf' in new terminals."
        return
    }

    $userPath = [Environment]::GetEnvironmentVariable("Path", "User")
    $entries = @()
    if ($userPath) {
        $entries = ($userPath -split ';') | Where-Object { $_ -ne '' }
    }
    $exists = $entries | Where-Object { $_.TrimEnd('\') -ieq $BinDir.TrimEnd('\') }
    if (-not $exists) {
        $newPath = if ($entries.Count -gt 0) { ($entries + $BinDir) -join ';' } else { $BinDir }
        [Environment]::SetEnvironmentVariable("Path", $newPath, "User")
        Write-Info "Added $BinDir to your User PATH. Restart your terminal if 'vf' is not found."
    }
}

function Invoke-Uninstall {
    $removed = $false
    foreach ($wrapper in @("vf.cmd", "vf.ps1")) {
        $p = Join-Path $BinDir $wrapper
        if (Test-Path -LiteralPath $p) {
            Remove-Item -LiteralPath $p -Force
            Write-Info "Removed $p"
            $removed = $true
        }
    }
    if (Test-Path -LiteralPath $InstallDir) {
        Remove-Item -LiteralPath $InstallDir -Recurse -Force
        Write-Info "Removed $InstallDir"
        $removed = $true
    }

    if (-not $NoModifyPath) {
        $userPath = [Environment]::GetEnvironmentVariable("Path", "User")
        if ($userPath) {
            $entries = ($userPath -split ';') | Where-Object { $_ -ne '' -and $_.TrimEnd('\') -ine $BinDir.TrimEnd('\') }
            $newPath = $entries -join ';'
            if ($newPath -ne $userPath) {
                [Environment]::SetEnvironmentVariable("Path", $newPath, "User")
                Write-Info "Removed $BinDir from User PATH."
            }
        }
    }

    if (-not $removed) {
        Write-Info "VideoFlow is not installed in $InstallDir."
    } else {
        Write-Info "VideoFlow uninstalled."
    }
}

if ($Uninstall) {
    Invoke-Uninstall
    exit 0
}

$tempDir = Join-Path ([IO.Path]::GetTempPath()) ("videoflow-install-" + [Guid]::NewGuid().ToString("N"))
New-Item -ItemType Directory -Path $tempDir -Force | Out-Null

try {
    $tag = Resolve-ReleaseTag -RequestedVersion $Version
    Ensure-Node -TempDir $tempDir
    Install-VideoFlow -Tag $tag -TempDir $tempDir
    Check-GitPrereqs
    Configure-UserPath

    $installedVer = (& (Join-Path $BinDir "vf.cmd") --version 2>&1 | Select-Object -First 1)
    if ($LASTEXITCODE -ne 0) {
        throw "Installation verification failed: vf --version exited with $LASTEXITCODE ($installedVer)"
    }
    Write-Info "Successfully installed VideoFlow v$installedVer!"
    Write-Info "Run 'vf --help' to get started."
} finally {
    if (Test-Path -LiteralPath $tempDir) {
        Remove-Item -LiteralPath $tempDir -Recurse -Force -ErrorAction SilentlyContinue
    }
}
