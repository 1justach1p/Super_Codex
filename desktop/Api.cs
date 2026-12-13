using System;
using System.Collections.Generic;
using System.Globalization;
using System.IO;
using System.Net;
using System.Text;
using System.Threading;
using System.Threading.Tasks;
using System.Web.Script.Serialization;
using System.Windows.Threading;

namespace SuperCodex {
    // One serializer per operation: status, snapshots and SSE frames can arrive concurrently.
    internal static class J {
        static readonly object[] Empty = new object[0];

        static JavaScriptSerializer Serializer() {
            return new JavaScriptSerializer { MaxJsonLength = Int32.MaxValue, RecursionLimit = 256 };
        }

        internal static string Json(object o) { return Serializer().Serialize(o); }
        internal static object Parse(string json) { return Serializer().DeserializeObject(json); }
        internal static string Q(string text) { return Uri.EscapeDataString(text ?? ""); }

        internal static object Get(object o, string key) {
            var dict = o as IDictionary<string, object>;
            object value;
            return dict != null && key != null && dict.TryGetValue(key, out value) ? value : null;
        }

        internal static string S(object o, string key, string fallback = "") {
            object value = Get(o, key);
            return value == null ? fallback : Convert.ToString(value, CultureInfo.InvariantCulture);
        }

        internal static bool B(object o, string key, bool fallback = false) {
            object value = Get(o, key);
            bool flag;
            if (value is bool) return (bool)value;
            return Boolean.TryParse(value as string, out flag) ? flag : fallback;
        }

        internal static long N(object o, string key, long fallback = 0) {
            object value = Get(o, key);
            if (value is int) return (int)value;
            if (value is long) return (long)value;
            long n;
            return Int64.TryParse(Convert.ToString(value, CultureInfo.InvariantCulture), NumberStyles.Integer,
                CultureInfo.InvariantCulture, out n) ? n : fallback;
        }

        internal static object[] A(object o, string key = null) {
            return (key == null ? o : Get(o, key)) as object[] ?? Empty;
        }
    }

    internal sealed class ApiException : Exception {
        internal readonly int Status;
        internal readonly string Code;

        internal ApiException(int status, string message, string code) : base(message) {
            Status = status;
            Code = code;
        }
    }

    internal sealed class Api : IDisposable {
        readonly Func<Uri> endpoint;
        readonly Dispatcher ui;
        readonly CookieContainer cookies = new CookieContainer();
        readonly CancellationTokenSource lifetime;
        readonly CancellationToken closed;
        readonly string clientId = Guid.NewGuid().ToString("N");
        int listening, disposed;

        internal string ClientId { get { return clientId; } }
        internal event Action<object> Event;
        internal event Action<bool> Connected;

        internal Api(Func<Uri> endpoint, Dispatcher ui, CancellationToken stopping) {
            this.endpoint = endpoint;
            this.ui = ui;
            lifetime = CancellationTokenSource.CreateLinkedTokenSource(stopping);
            closed = lifetime.Token;
        }

        internal Task<object> Get(string path) { return Send("GET", path); }

        internal Task<object> Send(string method, string path, object body = null) {
            // Keep metadata I/O and large JSON snapshots off the window thread.
            return Task.Run(() => Request(method, path, body == null ? null : Encoding.UTF8.GetBytes(J.Json(body)),
                "application/json; charset=utf-8"));
        }

        internal Task<object> Upload(string name, string mediaType, byte[] data) {
            return Task.Run(() => Request("POST", "/api/upload?name=" + J.Q(name), data,
                String.IsNullOrWhiteSpace(mediaType) ? "application/octet-stream" : mediaType));
        }

        internal async Task<string> GetText(string path) {
            return (string)await Task.Run(() => Request("GET", path, null, null, asText: true)).ConfigureAwait(false);
        }

        internal Task<object> Transcribe(byte[] data) {
            return Task.Run(() => Request("POST", "/api/transcribe?lang="+(L.Locale=="zh-CN"?"zh":L.Locale), data, "audio/wav"));
        }

        internal Task<object> ProbeAsync() {
            return Request("GET", "/api/auth/status", null, null, 2000);
        }

        HttpWebRequest CreateRequest(string method, string path) {
            closed.ThrowIfCancellationRequested();
            if (path == null || !path.StartsWith("/api/", StringComparison.Ordinal))
                throw new ArgumentException(L.T("需要本地 /api/ 路径。","Expected a local /api/ path.","Un chemin local /api/ est requis."), "path");
            var origin = endpoint(); // server.json can change after PATCH /api/settings.
            if (origin == null) throw new IOException(L.T("本地服务尚未就绪。","The local service is not ready yet.","Le service local n’est pas encore prêt."));
            var url = new Uri(origin, path);
            if (url.Authority != origin.Authority || url.Scheme != origin.Scheme || !url.AbsolutePath.StartsWith("/api/", StringComparison.Ordinal))
                throw new ArgumentException(L.T("无效的本地 API 路径。","Invalid local API path.","Chemin d’API locale non valide."), "path");
            var req = WebRequest.CreateHttp(url);
            req.Method = method;
            req.Proxy = null;
            req.AllowAutoRedirect = false;
            req.CookieContainer = cookies;
            req.Accept = "application/json";
            req.AutomaticDecompression = DecompressionMethods.GZip | DecompressionMethods.Deflate;
            req.ServicePoint.Expect100Continue = false;
            // The default two connections would leave only one for every non-stream request.
            if (req.ServicePoint.ConnectionLimit < 16) req.ServicePoint.ConnectionLimit = 16;
            if (method != "GET" && method != "HEAD") req.Headers["Origin"] = origin.GetLeftPart(UriPartial.Authority);
            return req;
        }

        // A malformed event is skipped, and a non-JSON HTTP error retains its text.
        // Successful JSON responses, on the other hand, must parse or fail the call.
        static object OptionalJson(string text) {
            try { return J.Parse(text); }
            catch (ArgumentException) { return null; }
            catch (InvalidOperationException) { return null; }
        }

        static async Task<HttpWebResponse> Response(HttpWebRequest req) {
            try { return (HttpWebResponse)await req.GetResponseAsync().ConfigureAwait(false); }
            catch (WebException ex) {
                // HTTP errors still carry the server's JSON {error, code} envelope.
                var response = ex.Response as HttpWebResponse;
                if (response == null) throw;
                return response;
            }
        }

        async Task<object> Request(string method, string path, byte[] data, string mediaType, int timeout = 120000, bool asText = false) {
            var req = CreateRequest(method, path);
            if (asText) req.Accept = "text/markdown, text/plain, application/json";
            using (var deadline = CancellationTokenSource.CreateLinkedTokenSource(closed))
            using (deadline.Token.Register(req.Abort)) {
                deadline.CancelAfter(timeout);
                try {
                    if (data != null) {
                        req.ContentType = mediaType;
                        req.ContentLength = data.Length;
                        req.AllowWriteStreamBuffering = false; // don't copy a whole upload a second time
                        using (var stream = await req.GetRequestStreamAsync().ConfigureAwait(false))
                            await stream.WriteAsync(data, 0, data.Length, deadline.Token).ConfigureAwait(false);
                    } else if (method != "GET" && method != "HEAD") req.ContentLength = 0;
                    using (var res = await Response(req).ConfigureAwait(false))
                    using (var reader = new StreamReader(res.GetResponseStream(), Encoding.UTF8)) {
                        string text = await reader.ReadToEndAsync().ConfigureAwait(false);
                        deadline.Token.ThrowIfCancellationRequested();
                        int status = (int)res.StatusCode;
                        if (status < 200 || status >= 300) {
                            object error = OptionalJson(text);
                            string fallback = String.IsNullOrWhiteSpace(text) ? res.StatusDescription : text.Substring(0, Math.Min(300, text.Length));
                            throw new ApiException(status, J.S(error, "error", fallback), J.S(error, "code"));
                        }
                        if (asText) return text;
                        return text.Length == 0 ? null : J.Parse(text);
                    }
                } catch (Exception) {
                    closed.ThrowIfCancellationRequested();
                    if (deadline.IsCancellationRequested) throw new TimeoutException(L.T("请求本地服务超时。","Local request timed out.","La requête locale a expiré."));
                    throw;
                }
            }
        }

        internal void Listen() {
            if (Interlocked.Exchange(ref listening, 1) == 0 && !closed.IsCancellationRequested)
                Task.Run(() => ListenAsync());
        }

        void Post(Action action) {
            if (!closed.IsCancellationRequested && !ui.HasShutdownStarted)
                ui.BeginInvoke(DispatcherPriority.Background, new Action(delegate {
                    if (!closed.IsCancellationRequested) action();
                }));
        }

        void Notify(bool up) {
            Post(delegate { var handler = Connected; if (handler != null) handler(up); });
        }

        async Task ListenAsync() {
            int delay = 500;
            bool? up = null;
            while (!closed.IsCancellationRequested) {
                try {
                    var req = CreateRequest("GET", "/api/events?client=" + ClientId);
                    req.Accept = "text/event-stream";
                    using (var idle = CancellationTokenSource.CreateLinkedTokenSource(closed))
                    using (idle.Token.Register(req.Abort)) {
                        idle.CancelAfter(10000);
                        using (var res = await Response(req).ConfigureAwait(false)) {
                            if (res.StatusCode != HttpStatusCode.OK || !res.ContentType.StartsWith("text/event-stream", StringComparison.OrdinalIgnoreCase))
                                throw new IOException(L.T("事件流不可用。","The event stream is unavailable.","Le flux d’événements est indisponible."));
                            up = true;
                            delay = 500;
                            Notify(true);
                            using (var reader = new StreamReader(res.GetResponseStream(), Encoding.UTF8))
                                await ReadEvents(reader, idle).ConfigureAwait(false);
                        }
                    }
                } catch (Exception) { /* Re-read the published listener on the next attempt. */ }
                if (closed.IsCancellationRequested) return;
                if (up != false) Notify(false);
                up = false;
                try { await Task.Delay(delay, closed).ConfigureAwait(false); }
                catch (OperationCanceledException) { return; }
                delay = Math.Min(delay * 2, 8000);
            }
        }

        async Task ReadEvents(StreamReader reader, CancellationTokenSource idle) {
            var data = new StringBuilder();
            string kind = "";
            while (!idle.IsCancellationRequested) {
                idle.CancelAfter(40000); // server/http.ts sends an event: ping every 15 seconds.
                string line = await reader.ReadLineAsync().ConfigureAwait(false);
                if (line == null) return;
                if (line.Length == 0) {
                    if (data.Length > 0 && (kind == "" || kind == "message")) {
                        object frame = OptionalJson(data.ToString());
                        if (frame != null) Post(delegate { var handler = Event; if (handler != null) handler(frame); });
                    }
                    data.Clear();
                    kind = "";
                } else if (line.StartsWith("data:", StringComparison.Ordinal)) {
                    if (data.Length != 0) data.Append('\n');
                    data.Append(line, 5, line.Length - 5);
                } else if (line.StartsWith("event:", StringComparison.Ordinal)) kind = line.Substring(6).Trim();
            }
        }

        public void Dispose() {
            if (Interlocked.Exchange(ref disposed, 1) != 0) return;
            lifetime.Cancel();
            lifetime.Dispose();
        }
    }
}
