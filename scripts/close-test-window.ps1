# Close the requested test window, not an IME window that Process.MainWindowHandle may return.
param([int] $WindowPid,[string] $ExpectedExe)
$ErrorActionPreference='Stop'
if (-not $env:SC_TEST_DESKTOP -or -not $env:SC_TEST_DESKTOP.StartsWith('SuperCodex-QA-')) { throw 'Requires test desktop' }
if ((Get-Process -Id $WindowPid).Path -ne $ExpectedExe) { throw 'Not the isolated executable' }
Add-Type -TypeDefinition @"
using System;
using System.Text;
using System.Runtime.InteropServices;
public static class NativeTestWindow {
    delegate bool EnumProc(IntPtr h, IntPtr param);
    [DllImport("user32.dll")] static extern bool EnumWindows(EnumProc cb, IntPtr param);
    [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr h, out int pid);
    [DllImport("user32.dll",CharSet=CharSet.Unicode)] static extern int GetWindowText(IntPtr h, StringBuilder text, int len);
    [DllImport("user32.dll",CharSet=CharSet.Unicode)] static extern int GetClassName(IntPtr h, StringBuilder text, int len);
    [DllImport("user32.dll")] static extern bool PostMessage(IntPtr h,int message,IntPtr w,IntPtr l);
    [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr h);
    public static bool Close(int expected) {
        bool closed=false;
        EnumWindows(delegate(IntPtr h,IntPtr unused) {
            int pid; GetWindowThreadProcessId(h,out pid);
            if(pid!=expected) return true;
            var name=new StringBuilder(512);var cls=new StringBuilder(512);
            GetWindowText(h,name,512); GetClassName(h,cls,512);
            if(name.ToString().EndsWith("Super Codex") && cls.ToString().StartsWith("HwndWrapper[") && IsWindowVisible(h)) {
                closed=PostMessage(h,0x0010,IntPtr.Zero,IntPtr.Zero); return false;
            }
            return true;
        },IntPtr.Zero);
        return closed;
    }
}
"@
if (-not [NativeTestWindow]::Close($WindowPid)) { throw 'Missing WPF test window' }
