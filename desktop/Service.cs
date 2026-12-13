using System;
using System.Diagnostics;
using System.IO;
using System.Linq;
using System.Net;
using System.Net.NetworkInformation;
using System.Text;
using System.Threading;
using System.Threading.Tasks;
using System.Windows;
using System.Windows.Threading;

namespace SuperCodex {
    internal sealed class Service : IDisposable {
        readonly string home, metadata, logPath;
        readonly string[] args;
        readonly Dispatcher ui;
        readonly object gate = new object(), logLock = new object();
        readonly CancellationTokenSource stopping = new CancellationTokenSource();
        Task<Api> connecting;
        Task shutdown;
        Process child;
        Api api;
        volatile string lastError = "";

        internal Service(string home, string[] args) {
            this.home = home;
            this.args = args;
            metadata = Path.Combine(home, "server.json");
            logPath = Path.Combine(home, "logs", "server.log");
            ui = Application.Current == null ? Dispatcher.CurrentDispatcher : Application.Current.Dispatcher;
            ui.ShutdownStarted += OnShutdown;
        }

        void Log(string text) {
            lock (logLock) {
                try { File.AppendAllText(logPath, text + Environment.NewLine, Encoding.UTF8); }
                catch (IOException) { }
                catch (UnauthorizedAccessException) { }
            }
        }

        void OpenLog() {
            Directory.CreateDirectory(Path.GetDirectoryName(logPath));
            try {
                if (File.Exists(logPath) && new FileInfo(logPath).Length > 4 * 1024 * 1024) {
                    if (File.Exists(logPath + ".old")) File.Replace(logPath, logPath + ".old", null);
                    else File.Move(logPath, logPath + ".old");
                }
            } catch (IOException) { /* An open log viewer must not block startup. */ }
            catch (UnauthorizedAccessException) { }
            Log("=== " + DateTime.Now.ToString("s") + " · Super Codex ===");
        }

        void OnOutput(object sender, DataReceivedEventArgs line) {
            if (String.IsNullOrWhiteSpace(line.Data)) return;
            // Preserve the actual diagnostic before the CLI prints usage or a stack trace.
            if (lastError.Length == 0 && !line.Data.StartsWith("  ", StringComparison.Ordinal) &&
                !line.Data.StartsWith("[super-codex]", StringComparison.Ordinal)) lastError = line.Data;
            Log(line.Data);
        }

        // The launcher exits with 3 if another instance holds the data directory.
        // That is the only case in which we accept metadata from a different PID.
        Uri ReadEndpoint() {
            object info;
            try {
                // Don't prevent the server from atomically replacing its file on a port change.
                using (var file = new FileStream(metadata, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete))
                using (var reader = new StreamReader(file, Encoding.UTF8)) {
                    if (file.Length > 16384) return null;
                    info = J.Parse(reader.ReadToEnd());
                }
                long pid = J.N(info, "pid"), port = J.N(info, "port");
                if (pid < 1 || pid > Int32.MaxValue || port < 1 || port > 65535) return null;
                if (child.HasExited) {
                    if (child.ExitCode != 3) return null;
                    using (var other = Process.GetProcessById((int)pid)) { if (other.HasExited) return null; }
                } else if (pid != child.Id) return null;

                // Never navigate to an advertised URL or discover services by probing ports.
                string host = J.S(info, "host");
                if (host == "" || host == "0.0.0.0" || host == "::") host = "127.0.0.1";
                if (host != "localhost") {
                    IPAddress ip;
                    if (!IPAddress.TryParse(host, out ip)) return null;
                    if (!IPAddress.IsLoopback(ip) && !NetworkInterface.GetAllNetworkInterfaces().Any(adapter =>
                        adapter.GetIPProperties().UnicastAddresses.Any(a => a.Address.Equals(ip)))) return null;
                    host = ip.ToString();
                }
                string scheme = J.S(info, "url").StartsWith("https:", StringComparison.OrdinalIgnoreCase) ? "https" : "http";
                return new UriBuilder(scheme, host, (int)port).Uri;
            } catch (IOException) { } // Missing or being published; retry on the next poll.
            catch (UnauthorizedAccessException) { }
            catch (ArgumentException) { }
            catch (InvalidOperationException) { }
            catch (System.ComponentModel.Win32Exception) { }
            return null;
        }

        internal Task<Api> ConnectAsync() {
            lock (gate) {
                if (shutdown != null) throw new ObjectDisposedException("Service");
                return connecting ?? (connecting = Task.Run(() => StartAsync()));
            }
        }

        async Task<Api> StartAsync() {
            var token = stopping.Token;
            try {
                token.ThrowIfCancellationRequested();
                OpenLog();
                token.ThrowIfCancellationRequested();
                child = Program.StartService(args, home);
                child.OutputDataReceived += OnOutput;
                child.ErrorDataReceived += OnOutput;
                child.BeginOutputReadLine();
                child.BeginErrorReadLine();
                api = new Api(ReadEndpoint, ui, token);
                var clock = Stopwatch.StartNew();
                while (clock.Elapsed < TimeSpan.FromSeconds(60)) {
                    token.ThrowIfCancellationRequested();
                    if (child.HasExited && child.ExitCode != 3)
                        throw new InvalidOperationException(L.T("本地服务已退出 (","Local service exited (","Le service local s’est arrêté (") + child.ExitCode + ")。\r\n" + lastError);
                    if (File.Exists(metadata)) {
                        try {
                            object status = await api.ProbeAsync().ConfigureAwait(false);
                            // --require-auth can legitimately report false. Return the same cookie
                            // session for /api/auth/pair instead of bypassing the pairing requirement.
                            if (J.Get(status, "version") is string && J.Get(status, "authorized") is bool) {
                                token.ThrowIfCancellationRequested();
                                return api;
                            }
                        } catch (IOException) { }
                        catch (WebException e) {
                            if (e.Status == WebExceptionStatus.TrustFailure || e.Status == WebExceptionStatus.SecureChannelFailure) throw;
                        } catch (TimeoutException) { }
                    }
                    await Task.Delay(150, token).ConfigureAwait(false);
                }
                throw new TimeoutException(L.T("本地服务启动超时，请检查日志：","Local service startup timed out. Log: ","Délai de démarrage dépassé. Journal : ") + logPath + "\r\n" + lastError);
            } catch (Exception ex) {
                if (!token.IsCancellationRequested) Log("[window] " + ex.Message);
                CloseChild();
                throw;
            }
        }

        // Only close the pipe and, if a graceful shutdown times out, the exact process
        // returned by Start. Never stop anything identified by server.json.
        void CloseChild() {
            if (api != null) api.Dispose();
            if (child == null) return;
            using (child) {
                try { child.StandardInput.Close(); } catch (IOException) { }
                try {
                    if (!child.WaitForExit(10000)) {
                        Log(L.T("[window] 本地子进程未按时退出，正在结束该子进程。","[window] Local service did not stop in time; ending the child process.","[window] Le service local n’a pas répondu à temps. Arrêt du processus enfant."));
                        child.Kill();
                        child.WaitForExit(2000);
                    }
                } catch (InvalidOperationException) { /* Already gone. */ }
                catch (System.ComponentModel.Win32Exception ex) { Log("[window] " + ex.Message); }
            }
        }

        internal Task StopAsync() {
            lock (gate) {
                if (shutdown == null) {
                    stopping.Cancel();
                    shutdown = Task.Run(() => StopCoreAsync());
                }
                return shutdown;
            }
        }

        async Task StopCoreAsync() {
            try {
                if (connecting == null) return;
                try { await connecting.ConfigureAwait(false); }
                catch (Exception) { return; } // StartAsync already cleaned up the failed start.
                CloseChild();
            } finally {
                ui.ShutdownStarted -= OnShutdown;
                stopping.Dispose();
            }
        }

        void OnShutdown(object sender, EventArgs e) { Dispose(); }
        public void Dispose() { StopAsync().GetAwaiter().GetResult(); }
    }
}
