using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Linq;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Text;
using System.Threading;
using System.Windows;

[assembly: System.Runtime.Versioning.TargetFramework(".NETFramework,Version=v4.8")]
[assembly: AssemblyTitle("Super Codex")]
[assembly: AssemblyProduct("Super Codex")]
[assembly: AssemblyVersion("0.1.0.0")]

namespace SuperCodex {
    internal static class Program {
        internal static readonly string Root = Path.GetFullPath(Path.Combine(AppDomain.CurrentDomain.BaseDirectory, ".."));
        internal static readonly string Capture = Environment.GetEnvironmentVariable("SC_WINDOW_CAPTURE");
        internal static int ExitCode;

        // Match serverHome() for selecting the window and server metadata.
        static string Home(string[] args) {
            string home = Environment.GetEnvironmentVariable("SUPER_CODEX_HOME");
            for (int i = 0; i < args.Length; i++) {
                if (args[i] == "--data-dir") {
                    if (++i >= args.Length || String.IsNullOrEmpty(args[i]) || args[i].StartsWith("-", StringComparison.Ordinal))
                        throw new ArgumentException("--data-dir needs a directory.");
                    home = args[i];
                } else if (args[i].StartsWith("--data-dir=", StringComparison.Ordinal)) {
                    home = args[i].Substring(11);
                    if (home.Length == 0) throw new ArgumentException("--data-dir needs a directory.");
                }
            }
            string user = Environment.GetFolderPath(Environment.SpecialFolder.UserProfile);
            if (String.IsNullOrEmpty(home)) home = Path.Combine(user, ".super-codex");
            if (home == "~") home = user;
            if (home.StartsWith("~/") || home.StartsWith(@"~\")) home = Path.Combine(user, home.Substring(2));
            return Path.GetFullPath(home);
        }

        static string WindowKey(string home) {
            using (var sha = SHA256.Create()) {
                byte[] name = Encoding.UTF8.GetBytes(home.TrimEnd('\\', '/').ToUpperInvariant());
                return @"Local\SuperCodex.Wpf.Window." + BitConverter.ToString(sha.ComputeHash(name)).Replace("-", "");
            }
        }

        // Windows argv quoting for CreateProcess, not a shell command.
        static string Quote(string arg) {
            var text = new StringBuilder("\"");
            int slashes = 0;
            foreach (char c in arg) {
                if (c == '\\') { slashes++; continue; }
                text.Append('\\', c == '"' ? 2 * slashes + 1 : slashes);
                text.Append(c);
                slashes = 0;
            }
            return text.Append('\\', 2 * slashes).Append('"').ToString();
        }

        static string NodePath() {
            var configured = Environment.GetEnvironmentVariable("SUPER_CODEX_NODE");
            if (!String.IsNullOrWhiteSpace(configured)) return Path.GetFullPath(configured);
            foreach (string dir in (Environment.GetEnvironmentVariable("PATH") ?? "").Split(';')) {
                string folder = dir.Trim().Trim('"');
                if (folder.Length == 0 || !Path.IsPathRooted(folder)) continue;
                string file = Path.Combine(folder, "node.exe");
                if (File.Exists(file)) return file;
            }
            throw new FileNotFoundException(L.T("请先安装 Node.js 22.18+，或设置 SUPER_CODEX_NODE 指向 node.exe。","Install Node.js 22.18+ or set SUPER_CODEX_NODE to node.exe.","Installez Node.js 22.18 ou définissez SUPER_CODEX_NODE sur le chemin de node.exe."));
        }

        internal static Process StartService(string[] args, string home) {
            var launch = new List<string> { Path.Combine(Root, "bin", "super-codex.mjs") };
            launch.AddRange(args);
            int port;
            if (Int32.TryParse(Environment.GetEnvironmentVariable("SUPER_CODEX_PORT"), out port) && port > 0 && port < 65536 &&
                !args.Any(a => a == "-p" || a == "--port" || a.StartsWith("--port="))) launch.Add("--port=" + port);
            var psi = new ProcessStartInfo(NodePath(), String.Join(" ", launch.Select(Quote))) {
                UseShellExecute = false, CreateNoWindow = true,
                WorkingDirectory = Environment.CurrentDirectory,
                RedirectStandardInput = true, RedirectStandardOutput = true, RedirectStandardError = true,
                StandardOutputEncoding = Encoding.UTF8, StandardErrorEncoding = Encoding.UTF8
            };
            psi.EnvironmentVariables["SUPER_CODEX_HOME"] = home;
            psi.EnvironmentVariables["SUPER_CODEX_NATIVE"] = "1";
            psi.EnvironmentVariables["SUPER_CODEX_EXIT_ON_STDIN_CLOSE"] = "1";
            psi.EnvironmentVariables.Remove("SC_WINDOW_CAPTURE");
            return Process.Start(psi);
        }

        [DllImport("kernel32.dll")] static extern uint GetCurrentThreadId();
        [DllImport("user32.dll")] static extern IntPtr GetThreadDesktop(uint id);
        [DllImport("user32.dll",CharSet=CharSet.Unicode)]
        static extern bool GetUserObjectInformation(IntPtr obj,int index,StringBuilder name,int size,out int needed);

        // Fail closed before creating a single WPF control when a QA process is not
        // on the desktop selected by the test launcher (including child processes).
        internal static bool OnTestDesktop(string name) {
            var actual=new StringBuilder(256); int needed;
            return name.StartsWith("SuperCodex-QA-",StringComparison.Ordinal) &&
                GetUserObjectInformation(GetThreadDesktop(GetCurrentThreadId()),2,actual,512,out needed) &&
                String.Equals(actual.ToString(),name,StringComparison.Ordinal);
        }

        [STAThread]
        static int Main(string[] argv) {
            string testDesk=Environment.GetEnvironmentVariable("SC_TEST_DESKTOP");
            if (!String.IsNullOrEmpty(testDesk) && !OnTestDesktop(testDesk)) {
                Console.Error.WriteLine("Test desktop mismatch; refusing to display a window."); return 5;
            }
            try {
                var args = argv.Where(a => a != "--start" && a != "--app" && a != "--desktop" && a != "--open").ToArray();
                string home = Home(args);
                bool first;
                using (var wake = new EventWaitHandle(false, EventResetMode.AutoReset, WindowKey(home), out first)) {
                    if (!first) { if (String.IsNullOrEmpty(Capture) && String.IsNullOrEmpty(testDesk)) wake.Set(); return 0; }
                    new Application().Run(new MainWindow(home, args, wake));
                }
                return ExitCode;
            } catch (Exception ex) {
                if (String.IsNullOrEmpty(Capture) && String.IsNullOrEmpty(testDesk)) MessageBox.Show(ex.Message, "Super Codex", MessageBoxButton.OK, MessageBoxImage.Error);
                else Console.Error.WriteLine(ex.ToString());
                return 1;
            }
        }
    }
}
