# Build the native WPF window with the compiler shipped with .NET Framework 4.8.
# Use -OutDir .tmp-wpf-test to build beside an already running application.
[CmdletBinding()]
param(
  [Alias('OutputDir')][string]$OutDir = $env:SUPER_CODEX_DESKTOP_OUTDIR,
  [switch]$FlowTest,
  [switch]$MotionTest,
  [string]$SourceHash
)
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$src = Join-Path $root 'desktop'
if (-not $OutDir) { $OutDir = 'desktop-wpf' }
if (-not [IO.Path]::IsPathRooted($OutDir)) { $OutDir = Join-Path $root $OutDir }
$out = [IO.Path]::GetFullPath($OutDir)
$exe = Join-Path $out 'Super Codex.exe'
if ($FlowTest) { $exe = Join-Path $out 'DesktopFlowTest.exe' }
if ($MotionTest) { $exe = Join-Path $out 'DesktopMotionTest.exe' }
$arch = if ([Environment]::Is64BitOperatingSystem) { 'x64' } else { 'x86' }
$framework = if ($arch -eq 'x64') { 'Framework64' } else { 'Framework' }
$fx = Join-Path $env:WINDIR "Microsoft.NET\$framework\v4.0.30319"
$compiler = Join-Path $fx 'csc.exe'
$net = Get-ItemProperty -LiteralPath 'HKLM:\SOFTWARE\Microsoft\NET Framework Setup\NDP\v4\Full' -ErrorAction SilentlyContinue
if ($net.Release -lt 528040 -or -not (Test-Path -LiteralPath $compiler -PathType Leaf)) {
  throw 'Windows .NET Framework 4.8 or newer is required.'
}

# Direct PowerShell builds and npm use the same fingerprint, taken before compiling.
if (-not $SourceHash) {
  $SourceHash = & node (Join-Path $root 'bin\desktop-entry.cjs') --print-stamp
  if ($LASTEXITCODE -ne 0) { throw 'Could not hash desktop build inputs.' }
}
if ($SourceHash -notmatch '^[0-9a-f]{64}$') { throw 'Invalid desktop source hash.' }
$sources = @(Get-ChildItem -LiteralPath $src -File -Force -Filter '*.cs' | Where-Object Extension -eq '.cs' | Sort-Object Name)
if (-not $sources.Count) { throw "No C# sources in $src" }

# /noconfig suppresses csc.rsp, which implicitly references Windows Forms.
$references = @(
  'System.dll', 'System.Core.dll', 'System.Configuration.dll', 'System.Data.dll',
  'System.Xml.dll', 'System.Xml.Linq.dll', 'System.Runtime.Serialization.dll',
  'System.Security.dll', 'System.Drawing.dll', 'System.Xaml.dll', 'System.Net.Http.dll',
  'System.Web.dll', 'System.Web.Extensions.dll', 'Microsoft.CSharp.dll',
  'System.IO.Compression.dll', 'System.IO.Compression.FileSystem.dll',
  'WPF\PresentationCore.dll', 'WPF\PresentationFramework.dll', 'WPF\WindowsBase.dll',
  'WPF\UIAutomationProvider.dll', 'WPF\UIAutomationTypes.dll'
)
$flags = @(
  '/noconfig', '/nologo', '/target:winexe', '/optimize+', '/codepage:65001',
  "/platform:$arch", "/out:$exe", "/win32icon:$src\icon.ico",
  "/win32manifest:$src\app.manifest", "/resource:$src\Theme.xaml,Theme.xaml"
)
$flags += foreach ($dll in $references) { "/reference:$fx\$dll" }
$flags += $sources.FullName
if ($FlowTest) { $flags += @('/main:SuperCodex.FlowTest', (Join-Path $root 'tests\desktop-flow.cs')) }
if ($MotionTest) { $flags += @('/main:SuperCodex.MotionTest', (Join-Path $root 'tests\desktop-motion.cs')) }
[IO.Directory]::CreateDirectory($out) | Out-Null
& $compiler @flags
if ($LASTEXITCODE -ne 0) { throw 'WPF build failed. If the EXE is in use, choose a different -OutDir.' }

if (-not $FlowTest -and -not $MotionTest) { [IO.File]::WriteAllText((Join-Path $out '.build'), $SourceHash, [Text.Encoding]::ASCII) }
Write-Host "Built $exe (WPF $arch, .NET Framework 4.8)"
