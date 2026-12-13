# Creates (or refreshes) the "Super Codex" shortcut on the current user's desktop.
#
#   powershell -NoProfile -ExecutionPolicy Bypass -File scripts\create-shortcut.ps1   (= npm run shortcut)
#
# Point directly at the WinExe so a shortcut opens no console or browser window.
param(
  [string]$Name = 'Super Codex',
  # Where to put it; defaults to the real Desktop folder (which may be redirected, e.g. to OneDrive).
  [string]$Folder = [Environment]::GetFolderPath('Desktop')
)

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$exe = Join-Path $root 'desktop-wpf\Super Codex.exe'
& node (Join-Path $root 'bin\desktop-entry.cjs') --required
if ($LASTEXITCODE -ne 0 -or -not (Test-Path -LiteralPath $exe -PathType Leaf)) { throw 'Build the Windows app first.' }

if (-not $Folder -or -not (Test-Path -LiteralPath $Folder)) { throw "Desktop folder not found: '$Folder'" }
$lnkPath = Join-Path $Folder ($Name + '.lnk')

$shell = New-Object -ComObject WScript.Shell
$lnk = $shell.CreateShortcut($lnkPath)
$mode = 'Native WPF desktop application'
$lnk.TargetPath = $exe
$lnk.Arguments = ''
$lnk.WindowStyle = 1
$lnk.WorkingDirectory = $root
$lnk.IconLocation = $exe + ',0'
$lnk.Description = 'Super Codex - multi-model coding agent'
$lnk.Save()

# Read the shortcut back so the output shows what Windows will actually run.
$check = $shell.CreateShortcut($lnkPath)
Write-Output ('Shortcut:     ' + $lnkPath)
Write-Output ('Mode:         ' + $mode)
Write-Output ('Target:       ' + $check.TargetPath)
Write-Output ('Arguments:    ' + $check.Arguments)
Write-Output ('Working dir:  ' + $check.WorkingDirectory)
Write-Output ('Icon:         ' + $check.IconLocation)
