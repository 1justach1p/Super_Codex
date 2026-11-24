# Creates (or refreshes) the "Super Codex" shortcut on the current user's desktop.
#
#   powershell -NoProfile -ExecutionPolicy Bypass -File scripts\create-shortcut.ps1   (= npm run shortcut)
#
# Target: node_modules\electron\dist\electron.exe "<project>\desktop" (no console window).
# Without the Electron binary it points at start.cmd instead (server + Edge/Chrome app window).
# Running it again simply overwrites the shortcut. Keep this file ASCII: Windows PowerShell 5.1
# reads BOM-less scripts in the ANSI code page.

param(
  [string]$Name = 'Super Codex',
  # Where to put it; defaults to the real Desktop folder (which may be redirected, e.g. to OneDrive).
  [string]$Folder = [Environment]::GetFolderPath('Desktop')
)

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$electron = Join-Path $root 'node_modules\electron\dist\electron.exe'
$desktopDir = Join-Path $root 'desktop'
$icon = Join-Path $desktopDir 'icon.ico'
$startCmd = Join-Path $root 'start.cmd'
$appId = 'com.supercodex.desktop'   # same AppUserModelID as desktop/main.cjs

if (-not $Folder -or -not (Test-Path -LiteralPath $Folder)) { throw "Desktop folder not found: '$Folder'" }
$lnkPath = Join-Path $Folder ($Name + '.lnk')

$shell = New-Object -ComObject WScript.Shell
$lnk = $shell.CreateShortcut($lnkPath)
if (Test-Path -LiteralPath $electron) {
  $mode = 'electron'
  $lnk.TargetPath = $electron
  $lnk.Arguments = '"' + $desktopDir + '"'
  $lnk.WindowStyle = 1
} else {
  $mode = 'start.cmd'
  $lnk.TargetPath = $startCmd
  $lnk.Arguments = ''
  $lnk.WindowStyle = 7   # minimised: the console only hosts the server
}
$lnk.WorkingDirectory = $root
$lnk.IconLocation = $icon + ',0'
$lnk.Description = 'Super Codex - multi-model coding agent (desktop window)'
$lnk.Save()

# Give the shortcut the window's AppUserModelID, so that a pinned shortcut and the running
# window share one taskbar button. Best effort: the shortcut works without it.
$aumid = 'not set'
try {
  if (-not ('ScShortcut.PropStore' -as [type])) {
    Add-Type -Language CSharp -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
namespace ScShortcut {
  [StructLayout(LayoutKind.Sequential, Pack = 4)]
  public struct PropertyKey { public Guid fmtid; public uint pid; }
  [StructLayout(LayoutKind.Sequential)]
  public struct PropVariant { public ushort vt; public ushort r1, r2, r3; public IntPtr p; public IntPtr p2; }
  [ComImport, Guid("886D8EEB-8CF2-4446-8D02-CDBA1DBDCF99"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  public interface IPropertyStore {
    void GetCount(out uint count);
    void GetAt(uint index, out PropertyKey key);
    void GetValue(ref PropertyKey key, out PropVariant value);
    void SetValue(ref PropertyKey key, ref PropVariant value);
    void Commit();
  }
  public static class PropStore {
    [DllImport("shell32.dll", CharSet = CharSet.Unicode, PreserveSig = false)]
    static extern void SHGetPropertyStoreFromParsingName(string path, IntPtr bindCtx, int flags, ref Guid iid, [MarshalAs(UnmanagedType.Interface)] out IPropertyStore store);
    [DllImport("ole32.dll")] static extern int PropVariantClear(ref PropVariant v);
    static PropertyKey AppId() { var k = new PropertyKey(); k.fmtid = new Guid("9F4C2855-9F79-4B39-A8D0-E1D42DE1D5F3"); k.pid = 5; return k; }
    static IPropertyStore Open(string path, int flags) {
      Guid iid = typeof(IPropertyStore).GUID; IPropertyStore s;
      SHGetPropertyStoreFromParsingName(path, IntPtr.Zero, flags, ref iid, out s); return s;
    }
    public static void SetAppId(string path, string id) {
      IPropertyStore s = Open(path, 2 /* GPS_READWRITE */);
      try {
        var k = AppId(); var v = new PropVariant(); v.vt = 31 /* VT_LPWSTR */; v.p = Marshal.StringToCoTaskMemUni(id);
        try { s.SetValue(ref k, ref v); s.Commit(); } finally { PropVariantClear(ref v); }
      } finally { Marshal.ReleaseComObject(s); }
    }
    public static string GetAppId(string path) {
      IPropertyStore s = Open(path, 0 /* GPS_DEFAULT */);
      try {
        var k = AppId(); PropVariant v; s.GetValue(ref k, out v);
        try { return v.vt == 31 ? Marshal.PtrToStringUni(v.p) : null; } finally { PropVariantClear(ref v); }
      } finally { Marshal.ReleaseComObject(s); }
    }
  }
}
'@
  }
  [ScShortcut.PropStore]::SetAppId($lnkPath, $appId)
  $aumid = [ScShortcut.PropStore]::GetAppId($lnkPath)
} catch {
  $aumid = 'not set (' + $_.Exception.Message + ')'
}

# Read the shortcut back so the output shows what Windows will actually run.
$check = $shell.CreateShortcut($lnkPath)
Write-Output ('Shortcut:     ' + $lnkPath)
Write-Output ('Mode:         ' + $mode)
Write-Output ('Target:       ' + $check.TargetPath)
Write-Output ('Arguments:    ' + $check.Arguments)
Write-Output ('Working dir:  ' + $check.WorkingDirectory)
Write-Output ('Icon:         ' + $check.IconLocation)
Write-Output ('AppUserModel: ' + $aumid)
if ($mode -ne 'electron') {
  Write-Output 'Electron is not installed: the shortcut uses start.cmd. Run "npm run desktop:install", then this script again.'
}
