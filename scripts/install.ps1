# RustCode Installer for Windows
# Usage: irm https://rustcode.lhagfoss.com/install.ps1 | iex
#        & ([scriptblock]::Create((irm https://rustcode.lhagfoss.com/install.ps1))) -NoApp
#
# Installs the RustCode orchestrator CLI (`rc`) to %USERPROFILE%\.rustcode\bin
# and the RustCode desktop app with its per-user installer (Start menu entry,
# no admin rights). Every download is checked against the release SHA256SUMS.
#
#   -NoApp       install only the CLI      (or $env:RUSTCODE_NO_APP = "1")
#   -NoCli       install only the app      (or $env:RUSTCODE_NO_CLI = "1")
#   -WithHarness also install the standalone `rustcode` TUI/harness binary
#                (or $env:RUSTCODE_WITH_HARNESS = "1")
#   -Version 1.31.4  install that release instead of the latest one
#                    (or $env:RUSTCODE_VERSION = "1.31.4")
#   $env:RUSTCODE_INSTALL_ARTIFACTS = "<dir>" installs from a directory of
#   release assets and their SHA256SUMS instead of GitHub (docs/install.md).

param(
    [switch]$Yes,
    [switch]$NoApp,
    [switch]$NoCli,
    [switch]$WithHarness,
    [string]$Version = $env:RUSTCODE_VERSION
)

$ErrorActionPreference = 'Stop'

$Repo = "LHagfoss/rustcode"
$CliAssetName = "rc-windows-x86_64.zip"
$HarnessAssetName = "rustcode-windows-x86_64.zip"
$InstallCli = -not ($NoCli -or $env:RUSTCODE_NO_CLI -eq "1")
$InstallApp = -not ($NoApp -or $env:RUSTCODE_NO_APP -eq "1")
$InstallHarness = $WithHarness -or ($env:RUSTCODE_WITH_HARNESS -eq "1")
$Artifacts = $env:RUSTCODE_INSTALL_ARTIFACTS

function Write-Tone ($Prefix, $Message, $Color) {
    if ((Test-Path Env:NO_COLOR) -or [Console]::IsOutputRedirected -or $env:TERM -eq 'dumb') {
        Write-Host "$Prefix $Message"
    } else {
        Write-Host "$Prefix " -ForegroundColor $Color -NoNewline
        Write-Host $Message
    }
}
function Write-Info ($Message) { Write-Tone '==>' $Message Cyan }
function Write-Success ($Message) { Write-Tone '[ok]' $Message Green }
function Write-Warn ($Message) { Write-Tone 'Warning:' $Message Yellow }
function Write-Err ($Message) { Write-Tone 'Error:' $Message Red; throw $Message }

$Interactive = -not ($Yes -or (Test-Path Env:CI) -or $env:TERM -eq 'dumb')
try {
    $Interactive = $Interactive -and [Environment]::UserInteractive -and
        -not [Console]::IsInputRedirected -and -not [Console]::IsOutputRedirected
    $OriginalCursorVisible = [Console]::CursorVisible
} catch { $Interactive = $false }
$Animate = $Interactive
$InstalledSummary = @()

function Test-VersionBefore ($Left, $Right) {
    if (-not $Left -or -not $Right) { return $false }
    $L = $Left -replace '^v', ''
    $R = $Right -replace '^v', ''
    if ($L -notmatch '^\d+\.\d+\.\d+' -or $R -notmatch '^\d+\.\d+\.\d+') { return $false }
    $LV = [version]($L.Split('-')[0])
    $RV = [version]($R.Split('-')[0])
    return ($LV -lt $RV -or ($LV -eq $RV -and $L.Contains('-') -and -not $R.Contains('-')))
}

function Read-Choice ($Title, $Choices, $Default = 0) {
    Write-Host "`n$Title"
    for ($I = 0; $I -lt $Choices.Count; $I++) { Write-Host "  $($I + 1). $($Choices[$I])" }
    $Selected = $Default
    $Changed = $false
    try {
        [Console]::CursorVisible = $false
        while ($true) {
            $Width = [Math]::Max(1, [Console]::WindowWidth - 4)
            $Label = $Choices[$Selected]
            if ($Label.Length -gt $Width) { $Label = $Label.Substring(0, $Width) }
            Write-Host ("`r> " + $Label.PadRight($Width)) -NoNewline
            $Key = [Console]::ReadKey($true)
            if ($Key.KeyChar -eq 'q' -or ($Key.Key -eq 'C' -and ($Key.Modifiers -band [ConsoleModifiers]::Control))) {
                throw [System.OperationCanceledException]::new('Cancelled; nothing installed.')
            }
            if ($Key.Key -eq 'UpArrow' -or $Key.KeyChar -eq 'k') {
                $Selected = ($Selected + $Choices.Count - 1) % $Choices.Count; $Changed = $true
            } elseif ($Key.Key -eq 'DownArrow' -or $Key.KeyChar -eq 'j') {
                $Selected = ($Selected + 1) % $Choices.Count; $Changed = $true
            } elseif ($Key.KeyChar -match '^[1-9]$' -and [int][string]$Key.KeyChar -le $Choices.Count) {
                $Selected = [int][string]$Key.KeyChar - 1; $Changed = $true; break
            } elseif ($Key.Key -eq 'Enter') { break }
        }
        Write-Host "`rSelected: $($Choices[$Selected])"
        return [PSCustomObject]@{ Index = $Selected; Changed = $Changed }
    } finally {
        [Console]::CursorVisible = $OriginalCursorVisible
    }
}

function Get-InstalledProgram ($Name) {
    $Local = Join-Path $InstallDir "$Name.exe"
    $Command = Get-Command "$Name.exe" -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
    $Path = if (Test-Path -PathType Leaf $Local) { $Local } elseif ($Command) { $Command.Source } else { '' }
    $DetectedVersion = ''
    if ($Path) {
        $Output = try { & $Path --version 2>$null } catch { '' }
        if ("$Output" -match '(\d+\.\d+\.\d+(-[0-9A-Za-z.]+)?)') { $DetectedVersion = $Matches[1] }
    }
    return [PSCustomObject]@{ Path = $Path; Version = $DetectedVersion }
}

function Select-Installation {
    if (-not $Interactive) { return }
    $Rc = Get-InstalledProgram rc
    $Harness = Get-InstalledProgram rustcode
    $AppPath = Join-Path $env:LOCALAPPDATA 'RustCode\rustcode-desktop.exe'
    $AppInstalled = Test-Path -PathType Leaf $AppPath
    $AppVersion = if ($AppInstalled) { (Get-Item $AppPath).VersionInfo.ProductVersion } else { '' }
    $Legacy = (Test-VersionBefore $Harness.Version '1.45.0') -or (Test-LegacyServerService)
    $HarnessInstalled = $Harness.Path -and -not (Test-VersionBefore $Harness.Version '1.45.0')
    $ReleaseVersion = if ($Version) { $Version } else { $LatestTag -replace '^v', '' }
    if ($Artifacts -and -not $Version) {
        $AppAsset = Get-ManifestNames | Where-Object { $_ -match '^RustCode-([0-9.]+(-[0-9A-Za-z.]+)?)-windows-x64-setup\.exe$' } | Select-Object -First 1
        if ($AppAsset -and $AppAsset -match '^RustCode-(.+)-windows-x64-setup\.exe$') { $ReleaseVersion = $Matches[1] }
    }
    Write-Host "`nRustCode on this machine (release $ReleaseVersion)"
    Write-Host "  App CLI rc: $($Rc.Version) $($Rc.Path)"
    Write-Host "  Desktop: $AppVersion $(if ($AppInstalled) { $AppPath } else { 'not installed' })"
    Write-Host "  Harness rustcode: $($Harness.Version) $($Harness.Path)"
    if ($Legacy) { Write-Host '  Legacy app CLI/service detected; migrate it to rc.' }
    Write-Host 'Use arrows or j/k, Enter; numbers select; q cancels.'
    $Actions = @()
    $Default = 0
    if (-not $Rc.Path -or -not $AppInstalled -or -not $HarnessInstalled) { $Actions += 'Install' }
    if ((Test-VersionBefore $Rc.Version $ReleaseVersion) -or (Test-VersionBefore $AppVersion $ReleaseVersion) -or
        ($HarnessInstalled -and (Test-VersionBefore $Harness.Version $ReleaseVersion))) {
        $Actions += 'Upgrade'; $Default = $Actions.Count - 1
    }
    if ($Legacy) { $Actions += 'Migrate'; $Default = $Actions.Count - 1 }
    $Action = 'Install'
    if (-not $Version) {
        if (-not $Actions.Count) { Write-Info 'All products are up to date.'; $script:InstallCli = $false; $script:InstallApp = $false; $script:InstallHarness = $false; return }
        $Choice = Read-Choice 'What would you like to do?' $Actions $Default
        $Action = $Actions[$Choice.Index]
    }
    if (-not ($NoApp -or $NoCli -or $WithHarness -or (Test-Path Env:RUSTCODE_NO_APP) -or
        (Test-Path Env:RUSTCODE_NO_CLI) -or (Test-Path Env:RUSTCODE_WITH_HARNESS))) {
        $Default = 0
        if ($Action -eq 'Upgrade') {
            if ($HarnessInstalled) { $Default = if ($Rc.Path -or $AppInstalled) { 2 } else { 1 } }
            Write-Host 'Upgrade defaults to installed components; select a number to add components.'
        }
        $Choice = Read-Choice 'Which product?' @('RustCode app (desktop app + rc, its CLI)',
            'RustCode harness (rustcode, the standalone terminal agent)', 'Both') $Default
        $script:InstallCli = $Choice.Index -ne 1
        $script:InstallApp = $Choice.Index -ne 1
        $script:InstallHarness = $Choice.Index -ne 0
        if (-not $Choice.Changed -and $Action -in @('Upgrade', 'Migrate')) {
            $script:InstallApp = $script:InstallApp -and $AppInstalled
            if ($Action -eq 'Upgrade') {
                $script:InstallCli = $script:InstallCli -and [bool]$Rc.Path
                $script:InstallHarness = $script:InstallHarness -and $HarnessInstalled
            }
        }
    }
}

if (-not $InstallCli -and -not $InstallApp -and -not $InstallHarness) {
    Write-Err "Nothing to install: -NoApp and -NoCli together without -WithHarness."
}
if ($Version) {
    $Version = $Version -replace '^v', ''
    # Digits and dots, with an optional prerelease suffix (1.32.0-beta.2).
    if ($Version -notmatch '^[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.]+)?$') {
        Write-Err "-Version must look like 1.31.4, not $Version"
    }
}

Write-Info "Checking system architecture..."
$Arch = $env:PROCESSOR_ARCHITECTURE
if ($Arch -eq "ARM64") {
    Write-Warn "Windows ARM64 detected; using the x86_64 RustCode binary through Windows emulation."
} elseif ($Arch -ne "AMD64") {
    Write-Warn "Detected architecture $Arch. RustCode provides x86_64 binaries for Windows."
}

$LatestTag = $null
if ($Artifacts) {
    if (-not (Test-Path -PathType Container $Artifacts)) {
        Write-Err "RUSTCODE_INSTALL_ARTIFACTS=$Artifacts is not a directory."
    }
    $Artifacts = (Resolve-Path $Artifacts).Path
    $LatestTag = "(local artifacts in $Artifacts)"
    Write-Info "Installing from $Artifacts instead of GitHub."
} elseif ($Version) {
    # A named release needs no lookup; a tag that does not exist fails at
    # SHA256SUMS below with the tag in the message.
    $LatestTag = "v$Version"
    Write-Info "Installing release $LatestTag..."
} else {
    Write-Info "Fetching latest release information from GitHub..."
    try {
        $Release = Invoke-RestMethod -Uri "https://api.github.com/repos/$Repo/releases/latest" -Headers @{ "User-Agent" = "rustcode-installer" }
        $LatestTag = $Release.tag_name
    } catch {
        # Fallback if GitHub API is rate-limited
        try {
            $Req = [System.Net.WebRequest]::Create("https://github.com/$Repo/releases/latest")
            $Req.AllowAutoRedirect = $true
            $Resp = $Req.GetResponse()
            $LatestUrl = $Resp.ResponseUri.AbsoluteUri
            $LatestTag = $LatestUrl.Substring($LatestUrl.LastIndexOf('/') + 1)
            $Resp.Close()
        } catch {
            Write-Err "Could not retrieve the latest release information."
        }
    }

    if (-not $LatestTag) {
        Write-Err "Failed to determine latest release tag."
    }
}

# A release asset by name: copied from RUSTCODE_INSTALL_ARTIFACTS, else downloaded.
function Get-Asset ($Name, $Destination) {
    if ($Artifacts) {
        $Source = Join-Path $Artifacts $Name
        if (-not (Test-Path -PathType Leaf $Source)) { throw "$Name is not in $Artifacts" }
        Copy-Item -Path $Source -Destination $Destination -Force
    } else {
        if (-not $Animate) {
            Invoke-WebRequest -Uri "https://github.com/$Repo/releases/download/$LatestTag/$Name" -OutFile $Destination -UseBasicParsing
            return
        }
        $Client = New-Object System.Net.WebClient
        try {
            $Task = $Client.DownloadFileTaskAsync([uri]"https://github.com/$Repo/releases/download/$LatestTag/$Name", $Destination)
            $Frames = @('|', '/', '-', '\')
            $Step = 0
            [Console]::CursorVisible = $false
            while (-not $Task.IsCompleted) {
                $Width = [Math]::Max(1, [Console]::WindowWidth - 6)
                $Label = "Downloading $Name"
                if ($Label.Length -gt $Width) { $Label = $Label.Substring(0, $Width) }
                Write-Host ("`r" + $Frames[$Step % 4] + ' ' + $Label) -NoNewline
                $Step++
                Start-Sleep -Milliseconds 80
            }
            $Task.GetAwaiter().GetResult()
            Write-Host "`r[ok] Downloaded $Name"
        } finally {
            [Console]::CursorVisible = $OriginalCursorVisible
            $Client.Dispose()
        }
    }
}

$TempDir = Join-Path ([System.IO.Path]::GetTempPath()) ("rustcode_install_" + [System.Guid]::NewGuid().ToString("N"))
New-Item -ItemType Directory -Path $TempDir -Force | Out-Null

try {
    [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12

    $ManifestName = "SHA256SUMS"
    $ManifestPath = Join-Path $TempDir $ManifestName
    $ManifestDownloaded = $true
    try {
        Get-Asset $ManifestName $ManifestPath
    } catch {
        $ManifestDownloaded = $false
    }

    # Names of every SHA256SUMS entry, for assets whose name carries the version.
    function Get-ManifestNames {
        if (-not $ManifestDownloaded) { return @() }
        @(Get-Content -Path $ManifestPath | ForEach-Object {
            $Parts = $_.Trim() -split '\s+'
            if ($Parts.Count -ge 2) { $Parts[1].TrimStart('*') }
        })
    }

    # Fetches an asset and checks it against SHA256SUMS; returns its path.
    function Get-VerifiedAsset ($Name) {
        $Path = Join-Path $TempDir $Name
        Write-Info "Downloading $Name..."
        Get-Asset $Name $Path
        Write-Info "Verifying $Name against $ManifestName..."
        if (-not $ManifestDownloaded) {
            # v0.36.0 predates the published SHA256SUMS asset. Keep this exact,
            # one-release mapping so existing installers remain verifiable.
            if ($LatestTag -eq "v0.36.0" -and $Name -eq "rustcode-windows-x86_64.zip") {
                $ExpectedHash = "dea6a42383dea5f04baa36f78e373b7faf0db303c084882e3dbb3d8d5d4a3786"
                Write-Warn "$ManifestName is unavailable for $LatestTag; using the embedded official one-release migration checksum."
            } else {
                Write-Err "Could not download $ManifestName for $LatestTag; refusing to install an unverified download."
            }
        } else {
            $ManifestEntries = @(
                Get-Content -Path $ManifestPath | ForEach-Object {
                    $Parts = $_.Trim() -split '\s+'
                    if ($Parts.Count -lt 2) {
                        return
                    }
                    $EntryName = $Parts[1].TrimStart('*')
                    if ($EntryName -ceq $Name) {
                        [PSCustomObject]@{
                            FieldCount = $Parts.Count
                            Hash = $Parts[0]
                        }
                    }
                }
            )
            if ($ManifestEntries.Count -ne 1) {
                Write-Err "$ManifestName has no single valid entry for $Name."
            }
            if ($ManifestEntries[0].FieldCount -ne 2) {
                Write-Err "$ManifestName contains a malformed entry for $Name."
            }
            $ExpectedHash = $ManifestEntries[0].Hash.ToLowerInvariant()
        }
        if ($ExpectedHash -notmatch '^[0-9a-f]{64}$') {
            Write-Err "$ManifestName contains a malformed checksum for $Name."
        }
        $ActualHash = (Get-FileHash -Algorithm SHA256 -Path $Path).Hash.ToLowerInvariant()
        if ($ActualHash -cne $ExpectedHash) {
            Write-Err "SHA-256 mismatch for $Name; refusing to install it."
        }
        return $Path
    }

    $InstallDir = Join-Path $env:USERPROFILE ".rustcode\bin"
    $PathUpdated = $false

    function Add-InstallDirToPath {
        if ($script:PathUpdated) { return }
        $UserPath = [Environment]::GetEnvironmentVariable("Path", [EnvironmentVariableTarget]::User)
        $PathParts = ($UserPath -split ';') | Where-Object { $_ -ne "" }

        if ($PathParts -notcontains $InstallDir) {
            Write-Info "Adding $InstallDir to your user PATH..."
            $NewUserPath = if ($UserPath) { "$UserPath;$InstallDir" } else { $InstallDir }
            [Environment]::SetEnvironmentVariable("Path", $NewUserPath, [EnvironmentVariableTarget]::User)
            $env:Path = "$env:Path;$InstallDir"
            Write-Success "Updated PATH. You may need to restart existing terminal windows for PATH to take effect."
        }
        $script:PathUpdated = $true
    }

    # Before 1.45.0 the app's CLI was `rustcode`, and `rustcode server install`
    # registered a logon task (or Run entry) that runs `rustcode.exe server run
    # --service`. Since 1.45.0 `rustcode.exe` is the standalone harness, which
    # has no `server` command: such a service fails at its next start, and the
    # old server keeps running, too old for the apps that talk to it.

    # The programs the RustCode server's logon tasks and Run entries start.
    function Get-ServerServicePrograms {
        $Programs = @()
        try {
            $Programs += @(Get-ScheduledTask -TaskPath '\RustCode\' -ErrorAction Stop |
                ForEach-Object { $_.Actions } | ForEach-Object { $_.Execute })
        } catch {}
        try {
            $Run = Get-ItemProperty -Path 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Run' -ErrorAction Stop
            foreach ($Entry in $Run.PSObject.Properties) {
                if ($Entry.Name -notlike 'RustCode-server*') { continue }
                $Line = "$($Entry.Value)".Trim()
                if ($Line.StartsWith('"')) {
                    $Programs += $Line.Substring(1).Split('"')[0]
                } else {
                    $Programs += $Line.Split(' ')[0]
                }
            }
        } catch {}
        @($Programs | Where-Object { $_ } | ForEach-Object { "$_".Trim('"') })
    }

    # Whether a server service runs a `rustcode.exe` from before the rename, or
    # a program that is gone.
    function Test-LegacyServerService {
        foreach ($Program in Get-ServerServicePrograms) {
            if ([System.IO.Path]::GetFileNameWithoutExtension($Program) -eq 'rustcode') { return $true }
            if (-not (Test-Path -PathType Leaf $Program)) { return $true }
        }
        return $false
    }

    # Point such a service at `rc` and restart it: `rc server repair` rewrites
    # and reloads it the way `rc server install` writes it.
    function Repair-ServerService ($Rc) {
        if (-not (Test-Path -PathType Leaf $Rc) -or -not (Test-LegacyServerService)) { return }
        Write-Warn "The RustCode server service runs the server CLI from before 1.45.0; pointing it at $Rc..."
        try {
            & $Rc server repair
            if ($LASTEXITCODE -ne 0) {
                Write-Warn "Could not repair the RustCode server service; run 'rc server install'."
            }
        } catch {
            Write-Warn "Could not repair the RustCode server service ($_); run 'rc server install'."
        }
    }

    Select-Installation
    if ($InstallHarness -and $Version -and (Test-VersionBefore $Version '1.45.0')) {
        Write-Err 'Releases before 1.45.0 have no standalone harness asset; choose a newer release.'
    }

    if ($InstallCli) {
        $ManifestNames = @(Get-ManifestNames)
        $LegacyRelease = $Version -and (Test-VersionBefore $Version '1.45.0')
        $SelectedCliAsset = if ($ManifestNames -ccontains $CliAssetName -or -not $LegacyRelease) { $CliAssetName } else { $HarnessAssetName }
        $ZipPath = Get-VerifiedAsset $SelectedCliAsset

        Write-Info "Extracting archive..."
        $CliDir = Join-Path $TempDir "cli"
        Expand-Archive -Path $ZipPath -DestinationPath $CliDir -Force

        $ExeFile = Get-ChildItem -Path $CliDir -Filter "rc.exe" -Recurse | Select-Object -First 1
        if (-not $ExeFile) {
            $ExeFile = Get-ChildItem -Path $CliDir -Filter "rc-windows-x86_64.exe" -Recurse | Select-Object -First 1
        }
        if (-not $ExeFile -and $SelectedCliAsset -eq $HarnessAssetName -and $LegacyRelease) {
            $ExeFile = Get-ChildItem -Path $CliDir -Recurse | Where-Object { $_.Name -in @('rustcode.exe', 'rustcode-windows-x86_64.exe') } | Select-Object -First 1
        }
        if (-not $ExeFile) {
            Write-Err "Could not find rc.exe inside downloaded archive."
        }

        if (-not (Test-Path $InstallDir)) {
            New-Item -ItemType Directory -Path $InstallDir -Force | Out-Null
        }

        $DestExe = Join-Path $InstallDir "rc.exe"
        Write-Info "Installing to $DestExe..."
        Copy-Item -Path $ExeFile.FullName -Destination $DestExe -Force

        Write-Success "RustCode CLI $LatestTag successfully installed to $DestExe!"
        Add-InstallDirToPath
        $InstalledSummary += "App CLI: $DestExe - run rc --help"
        Repair-ServerService $DestExe
    }

    if ($InstallHarness) {
        $HarnessZipPath = Get-VerifiedAsset $HarnessAssetName

        Write-Info "Extracting standalone harness archive..."
        $HarnessDir = Join-Path $TempDir "harness"
        Expand-Archive -Path $HarnessZipPath -DestinationPath $HarnessDir -Force

        $HarnessExeFile = Get-ChildItem -Path $HarnessDir -Filter "rustcode*.exe" -Recurse | Select-Object -First 1
        if (-not $HarnessExeFile) {
            Write-Err "Could not find rustcode.exe inside downloaded archive."
        }

        if (-not (Test-Path $InstallDir)) {
            New-Item -ItemType Directory -Path $InstallDir -Force | Out-Null
        }

        $DestHarnessExe = Join-Path $InstallDir "rustcode.exe"
        # The harness takes the name the server CLI had before 1.45.0: point a
        # service still running it at rc first, and never replace it while a
        # service runs it.
        Repair-ServerService (Join-Path $InstallDir "rc.exe")
        $ServiceRunsIt = @(Get-ServerServicePrograms | Where-Object { $_ -ieq $DestHarnessExe }).Count -gt 0
        $IsServerCli = $false
        if ($ServiceRunsIt -and (Test-Path -PathType Leaf $DestHarnessExe)) {
            & $DestHarnessExe server --help *> $null
            $IsServerCli = ($LASTEXITCODE -eq 0)
        }
        if ($IsServerCli) {
            Write-Warn "NOT installing the standalone harness to $DestHarnessExe."
            Write-Warn "The RustCode server service still runs $DestHarnessExe, the server CLI from before 1.45.0. The harness has no 'server' command, so the service would fail at its next start."
            Write-Warn "Install rc (run this installer without -NoCli), or run 'rc server install', then install the harness again."
        } else {
            Write-Info "Installing to $DestHarnessExe..."
            Copy-Item -Path $HarnessExeFile.FullName -Destination $DestHarnessExe -Force

            Write-Success "RustCode standalone harness $LatestTag successfully installed to $DestHarnessExe!"
            Add-InstallDirToPath
            $InstalledSummary += "Harness: $DestHarnessExe - run rustcode"
        }
    }

    if ($InstallApp) {
        $SetupName = @(Get-ManifestNames | Where-Object { $_ -cmatch '^RustCode-[0-9][^ ]*-windows-x64-setup\.exe$' })
        if ($SetupName.Count -ne 1) {
            Write-Warn "Release $LatestTag has no desktop app for Windows; skipping it."
        } else {
            $SetupPath = Get-VerifiedAsset $SetupName[0]
            # The per-user install lives in %LOCALAPPDATA%\RustCode; quit a
            # running copy so its files can be replaced.
            $AppDir = Join-Path $env:LOCALAPPDATA "RustCode"
            Get-Process -ErrorAction SilentlyContinue |
                Where-Object { $_.Path -and $_.Path.StartsWith($AppDir + "\", [StringComparison]::OrdinalIgnoreCase) } |
                Stop-Process -Force -ErrorAction SilentlyContinue
            Write-Info "Installing the RustCode app for this user..."
            $Setup = Start-Process -FilePath $SetupPath -ArgumentList "/S" -Wait -PassThru
            if ($Setup.ExitCode -ne 0) {
                Write-Err "The RustCode app installer failed (exit code $($Setup.ExitCode))."
            }
            Write-Success "RustCode app installed. Open it from the Start menu."
            $InstalledSummary += "Desktop: $AppDir - open RustCode from the Start menu"
        }
    }

    if ($InstalledSummary.Count) {
        Write-Success 'Installation complete'
        $InstalledSummary | ForEach-Object { Write-Host $_ }
    }
} catch [System.OperationCanceledException] {
    Write-Host $_.Exception.Message
    exit 130
} finally {
    if ($Interactive) { [Console]::CursorVisible = $OriginalCursorVisible }
    if (Test-Path $TempDir) {
        Remove-Item -Path $TempDir -Recurse -Force -ErrorAction SilentlyContinue
    }
}
