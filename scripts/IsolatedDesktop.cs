// Start one Node test process on a new, non-interactive window-station desktop.
// Deliberately never switch the user's input desktop or fall back if creation fails.
using System;
using System.ComponentModel;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;

internal static class IsolatedDesktop {
    [StructLayout(LayoutKind.Sequential, CharSet=CharSet.Unicode)]
    struct Startup {
        internal int Size;
        internal string Reserved, Desktop, Title;
        internal int X,Y,Width,Height,Columns,Rows,Fill,Flags;
        internal short Show,ReservedLength;
        internal IntPtr ReservedPointer,Input,Output,Error;
    }
    [StructLayout(LayoutKind.Sequential)]
    struct Proc { internal IntPtr Process, Thread; internal int Id,ThreadId; }
    [DllImport("user32.dll",CharSet=CharSet.Unicode,SetLastError=true)]
    static extern IntPtr CreateDesktop(string desktop, IntPtr device, IntPtr mode, uint flags, uint access, IntPtr security);
    [DllImport("user32.dll")] static extern bool CloseDesktop(IntPtr desktop);
    [DllImport("kernel32.dll",CharSet=CharSet.Unicode,SetLastError=true)]
    static extern bool CreateProcess(string app,StringBuilder cmd,IntPtr pa,IntPtr ta,bool inherit,uint flags,IntPtr env,string cwd,ref Startup startup,out Proc p);
    [DllImport("kernel32.dll")] static extern uint WaitForSingleObject(IntPtr handle,uint ms);
    [DllImport("kernel32.dll")] static extern bool GetExitCodeProcess(IntPtr handle,out int code);
    [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr handle);
    [DllImport("kernel32.dll")] static extern IntPtr GetStdHandle(int n);
    static string Quote(string arg) {
        var b=new StringBuilder("\""); int count=0;
        foreach (char c in arg) {
            if(c=='\\') { count++; continue; }
            b.Append('\\',c=='"' ? count*2+1:count).Append(c); count=0;
        }
        return b.Append('\\',2*count).Append('"').ToString();
    }
    public static int Main(string[] args) {
        if(args.Length<2 || !String.Equals(Path.GetFileName(args[0]),"node.exe",StringComparison.OrdinalIgnoreCase) || !File.Exists(args[0])) return 2;
        string name="SuperCodex-QA-"+Guid.NewGuid().ToString("N");
        // CREATEWINDOW, CREATEMENU, READOBJECTS, WRITEOBJECTS, ENUMERATE. No SWITCHDESKTOP.
        IntPtr desk=CreateDesktop(name,IntPtr.Zero,IntPtr.Zero,0,0xC7,IntPtr.Zero);
        if(desk==IntPtr.Zero) { Console.Error.WriteLine(new Win32Exception(Marshal.GetLastWin32Error())); return 3; }
        try {
            var start=new Startup { Size=Marshal.SizeOf(typeof(Startup)), Desktop=name, Flags=0x100,Input=GetStdHandle(-10),Output=GetStdHandle(-11),Error=GetStdHandle(-12) };
            Environment.SetEnvironmentVariable("SC_TEST_DESKTOP",name);
            var cmd=new StringBuilder(String.Join(" ",Array.ConvertAll(args,Quote))); Proc child;
            if (!CreateProcess(args[0],cmd,IntPtr.Zero,IntPtr.Zero,true,0x08000000,IntPtr.Zero,Environment.CurrentDirectory,ref start,out child)) {
                Console.Error.WriteLine(new Win32Exception(Marshal.GetLastWin32Error())); return 4;
            }
            CloseHandle(child.Thread);
            try {
                Console.Error.WriteLine("Test desktop: "+name+" (Node PID "+child.Id+")");
                int code; return WaitForSingleObject(child.Process,0xffffffff)==0 && GetExitCodeProcess(child.Process,out code) ? code : 5;
            } finally { CloseHandle(child.Process); }
        } finally { CloseDesktop(desk); }
    }
}
