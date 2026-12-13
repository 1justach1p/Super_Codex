using System;
using System.Collections.Generic;
using System.Linq;
using System.Text.RegularExpressions;
using System.Threading.Tasks;
using System.Windows;
using System.Windows.Automation;
using System.Windows.Controls;
using System.Windows.Input;
using Map = System.Collections.Generic.Dictionary<string, object>;

namespace SuperCodex {
    internal sealed partial class SettingsPanel {
        const string ProviderPath = "/api/providers", ToolsPath = "/api/provider-tools/";
        static readonly string[] Protocols = { "openai-chat", "OpenAI Chat Completions", "openai-responses", "OpenAI Responses", "anthropic", "Anthropic Messages", "gemini", "Gemini" };
        Task<object[]> presetTask;
        readonly Dictionary<string, CheckResult> checks = new Dictionary<string, CheckResult>();
        static string Protocol(string type) {
            switch (type) {
                case "openai-responses": return "OpenAI Responses";
                case "openai-chat": return "OpenAI Chat";
                case "anthropic": return "Anthropic";
                case "gemini": return "Gemini";
                case "codex": return "Codex CLI";
                case "claude-code": return "Claude Code";
                case "acp": return "ACP";
                default: return type;
            }
        }
        static string ProviderUrl(object p) { return ProviderPath + "/" + J.Q(Id(p)); }
        static bool Managed(object p) { return J.S(p, "officialAccount") != ""; }
        static string Host(string raw) {
            Uri u;
            return Uri.TryCreate(raw, UriKind.Absolute, out u) && (u.Scheme == "https" || u.Scheme == "http") ? u.Host + (u.IsDefaultPort ? "" : ":" + u.Port) : "";
        }
        static string Origin(string raw) {
            Uri u;
            return Uri.TryCreate(raw, UriKind.Absolute, out u) && (u.Scheme == "https" || u.Scheme == "http")
                ? u.Scheme + "://" + u.Authority.ToLowerInvariant() : "";
        }
        static bool KeptSecret(Map pairs) { return pairs.Values.Any(v => v as string == "••••••"); }
        static string DefaultId(object p) {
            var first = J.A(p, "models").FirstOrDefault(m => !J.B(m, "hidden"));
            string preferred = J.S(p, "defaultModel");
            return preferred == "" ? Id(first) : preferred;
        }
        static string Details(params string[] parts) { return String.Join("  ·  ", parts.Where(x => !String.IsNullOrEmpty(x))); }
        static FrameworkElement Identity(string name, string detail, string icon, string badge = null, string tint = Accent) {
            var logo = Box(U.Icon(icon, 19, tint), "#353231", 10, 9); logo.VerticalAlignment = VerticalAlignment.Center;
            var line = new DockPanel(); DockPanel.SetDock(logo, Dock.Left); line.Children.Add(Space(logo, 0, 0, 12));
            var title = Stack(Text(name, 15, Ink, true)); title.VerticalAlignment = VerticalAlignment.Center;
            if (!String.IsNullOrEmpty(detail)) title.Children.Add(Space(Text(detail, 12, Muted), 0, 4));
            if (!String.IsNullOrEmpty(badge)) title.Children.Add(Space(Text(badge, 12, tint, true), 0, 4));
            line.Children.Add(title); return line;
        }
        // Keep the compact Chinese layout; allow longer English and French actions to stack sooner.
        static Grid ProviderSplit(FrameworkElement left, FrameworkElement right, double zhWidth, double otherWidth, bool equal = false) {
            return Split(left, right, L.Locale == "zh-CN" ? zhWidth : otherWidth, equal);
        }
        // Create only a page's worth of controls, even for multi-thousand-model gateways.
        sealed class Rows {
            internal readonly StackPanel View = new StackPanel();
            readonly StackPanel rows = new StackPanel();
            readonly Func<IEnumerable<object>> source;
            readonly Func<object,string> index;
            readonly Func<object,FrameworkElement> render;
            readonly int pageSize;
            readonly string empty;
            int page;
            string query = "";
            internal Rows(Func<IEnumerable<object>> source, Func<object,string> index, Func<object,FrameworkElement> render,
                string prompt, string empty, int size = 10) {
                this.source = source; this.index = index; this.render = render; this.empty = empty; pageSize = size;
                View.Tag = rows.Tag = List;
                if (prompt != null) View.Children.Add(Space(Search(prompt, text => { query = text; Reset(); }), 0, 0, 0, 12));
                View.Children.Add(rows); Draw();
            }
            internal void Reset() { page = 0; Draw(); }
            // Another page of the list comes in row by row; a list drawn again stays put.
            void Turn(int by) {
                page += by; Draw();
                Motion.Stagger(rows.Children.OfType<FrameworkElement>(), Motion.Item, 24, 12);
            }
            internal void Draw() {
                rows.Children.Clear();
                object[] matches = source().Where(x => query == "" || Match(index(x), query)).ToArray();
                int pages = (matches.Length + pageSize - 1) / pageSize;
                page = Math.Max(0, Math.Min(pages - 1, page));
                if (pages > 1) {
                    var prev = Btn(L.T("上一页", "Previous", "Précédent"), delegate { Turn(-1); }); prev.IsEnabled = page > 0;
                    var next = Btn(L.T("下一页", "Next", "Suivant"), delegate { Turn(1); }); next.IsEnabled = page + 1 < pages;
                    var summary = L.F("{0} 项   ·   第 {1} / {2} 页", "{0} items   ·   Page {1} of {2}", "{0} éléments   ·   Page {1} sur {2}",
                        matches.Length, page + 1, pages);
                    rows.Children.Add(Space(ProviderSplit(Text(summary, 12, Muted), Actions(prev, next), 270, 410), 1, 0, 0, 6));
                }
                if (matches.Length == 0) rows.Children.Add(Space(Text(query.Length > 0
                    ? L.T("没有匹配项，请更换关键词。", "No matches. Try a different search.", "Aucun résultat. Essayez un autre mot-clé.")
                    : empty, 13, Muted), 0, 8, 0, 8));
                foreach (object x in matches.Skip(page * pageSize).Take(pageSize)) rows.Children.Add(render(x));
            }
        }

        void ShowModels() {
            Begin(Section.Models, SectionTitle(Section.Models),
                L.T("接入 API、官方账号或本机客户端，为新对话选择模型。",
                    "Connect an API, an official account or a local client and choose a model for new conversations.",
                    "Connectez une API, un compte officiel ou un client local et choisissez un modèle pour les nouvelles conversations."), null,
                IconButton("refresh", L.T("刷新模型服务", "Refresh providers", "Actualiser les fournisseurs"), Refresh),
                Btn(L.T("导入", "Import", "Importer"), ImportProviders), Btn(L.T("添加服务", "Add provider", "Ajouter un fournisseur"), PresetPicker, "plus", true));
            var providers = Providers;
            if (providers.Length != 0) {
                var pick = ChooseModel(false);
                var title = L.T("新对话默认模型", "Default model for new conversations", "Modèle par défaut des nouvelles conversations");
                AutomationProperties.SetName(pick, title);
                var save = Btn(L.T("设为默认", "Set as default", "Définir par défaut"), delegate {
                    Write("PATCH", SettingsPath, new { defaultModel = ModelRef(Value(pick)) },
                        L.T("已更新默认模型", "Default model updated", "Modèle par défaut mis à jour"));
                }, "check");
                save.IsEnabled = false;
                pick.SelectionChanged += delegate { save.IsEnabled = Value(pick) != RefKey(J.Get(Prefs, "defaultModel")); };
                body.Children.Add(Heading(title)); body.Children.Add(Card(ProviderSplit(pick, save, 340, 470)));
            }
            if (!providers.Any(Usable)) {
                body.Children.Add(Heading(L.T("选择接入方式", "Choose how to connect", "Choisissez un mode de connexion")));
                body.Children.Add(Card(
                    ProviderSplit(Identity(L.T("API 服务", "API provider", "Fournisseur d’API"),
                        L.T("选择服务商预设，或填写兼容接口与模型 ID。", "Choose a provider preset or enter a compatible endpoint and model ID.",
                            "Choisissez un préréglage ou indiquez un point d’accès compatible et un identifiant de modèle."), "box"),
                        Btn(L.T("选择预设", "Choose preset", "Choisir un préréglage"), PresetPicker, "right"), 410, 500), Rule(),
                    ProviderSplit(Identity(L.T("官方账号", "Official account", "Compte officiel"),
                        L.T("在系统浏览器中完成授权。", "Authorize access in your default browser.", "Autorisez l’accès dans votre navigateur par défaut."), "link"),
                        Btn(L.T("连接账号", "Connect account", "Connecter un compte"), () => Go(Section.Accounts), "right"), 410, 500), Rule(),
                    ProviderSplit(Identity(L.T("本机 CLI", "Local CLI clients", "Clients CLI locaux"),
                        L.T("使用已安装的 Codex、Claude Code 或 ACP 客户端。", "Use an installed Codex, Claude Code or ACP client.",
                            "Utilisez un client Codex, Claude Code ou ACP déjà installé."), "terminal"),
                        Btn(L.T("管理客户端", "Manage clients", "Gérer les clients"), () => Go(Section.Cli), "right"), 410, 500)));
            }
            if (providers.Length == 0) {
                var shortcuts = new StackPanel(); int page = version;
                body.Children.Add(shortcuts);
                // /mcp switches pages before Loaded; don't fetch an unused catalogue.
                shortcuts.Loaded += delegate { if (Current(page) && shortcuts.Children.Count == 0) QuickPresets(shortcuts, page); };
                return;
            }
            var checkable = providers.Where(p => Native(J.S(p, "type")) && Usable(p) && DefaultId(p) != "").ToArray();
            var head = Text(L.F("已接入   {0}", "Configured providers: {0}", "Fournisseurs configurés : {0}", providers.Length), 14, Ink, true);
            var verify = Btn(L.T("验证全部", "Verify all", "Tout vérifier"), () => Confirm(
                L.T("验证全部模型服务？", "Verify all providers?", "Vérifier tous les fournisseurs ?"),
                L.F("将对 {0} 个服务分别发送一次简短请求，可能产生费用。",
                    "A short request will be sent to each of the {0} providers. Charges may apply.",
                    "Une courte requête sera envoyée à chacun des {0} fournisseurs. Des frais peuvent s’appliquer.", checkable.Length),
                L.T("开始验证", "Start verification", "Lancer la vérification"), () => VerifyAll(checkable)));
            Show(verify, checkable.Length > 1);
            body.Children.Add(Space(ProviderSplit(head, verify, 0, 345), 1, 12, 0, 8));
            var list = new Rows(() => providers, p => Details(J.S(p, "name"), Protocol(J.S(p, "type")), Host(J.S(p, "baseUrl")),
                String.Join(" ", J.A(p, "models").Select(m => Id(m) + " " + J.S(m, "name")))), ProviderCard,
                providers.Length > 3 ? L.T("搜索服务、地址或模型 ID", "Search providers, URLs or model IDs", "Rechercher par fournisseur, URL ou identifiant de modèle") : null,
                L.T("尚未接入模型服务", "No providers configured yet", "Aucun fournisseur configuré"));
            body.Children.Add(list.View);
        }
        FrameworkElement ProviderCard(object p) {
            string id = Id(p), type = J.S(p, "type"), path = ProviderUrl(p);
            bool native = Native(type), enabled = J.B(p, "enabled", true), dormant = J.B(p, "dormant"), managed = Managed(p);
            var current = J.Get(Prefs, "defaultModel"); bool isDefault = J.S(current, "providerId") == id;
            string status = !enabled ? L.T("已停用", "Disabled", "Désactivé") : dormant
                ? (managed ? L.T("需要授权", "Authorization required", "Autorisation requise") : L.T("客户端未启用", "Client disabled", "Client désactivé"))
                : managed ? L.T("已授权", "Authorized", "Autorisé") : !native ? L.T("本机客户端", "Local client", "Client local")
                : J.B(p, "hasKey") ? L.T("已配密钥", "Key saved", "Clé enregistrée") : L.T("无密钥", "No API key", "Pas de clé API");
            string info = Details(Protocol(type), native && J.S(p, "runner") == "cli" ? "CLI" : "", Host(J.S(p, "baseUrl")),
                L.F("{0} 个模型", "Models: {0}", "Modèles : {0}", J.A(p, "models").Count(m => !J.B(m, "hidden"))), status);
            var label = Identity(J.S(p, "name"), info, native ? (managed ? "link" : "box") : "terminal",
                isDefault ? L.F("默认  /  {0}", "Default  /  {0}", "Par défaut  /  {0}", J.S(current, "modelId")) : null, !enabled || dormant ? Muted : Accent);
            var edit = Btn(L.T("编辑", "Edit", "Modifier"), () => EditProvider(p, null), "edit");
            var power = Toggle(enabled ? L.T("已启用", "Enabled", "Activé") : L.T("已停用", "Disabled", "Désactivé"), enabled);
            power.Click += delegate {
                power.IsChecked = enabled;
                Action change = () => Run(L.T("正在更新服务…", "Updating provider…", "Mise à jour du fournisseur…"), async delegate {
                    var updated = await api.Send("PATCH", path, new { enabled = !enabled });
                    await ProviderSaved(p, updated, enabled ? L.T("服务已停用", "Provider disabled", "Fournisseur désactivé")
                        : L.T("服务已启用", "Provider enabled", "Fournisseur activé"));
                }, true);
                if (enabled && isDefault) Confirm(L.T("停用默认服务？", "Disable the default provider?", "Désactiver le fournisseur par défaut ?"),
                    L.T("新对话将恢复为自动选择可用模型。", "An available model will be selected automatically for new conversations.",
                        "Un modèle disponible sera de nouveau choisi automatiquement pour les nouvelles conversations."),
                    L.T("停用", "Disable", "Désactiver"), change);
                else change();
            };
            var deleteLabel = L.T("删除服务", "Delete provider", "Supprimer le fournisseur");
            var remove = managed ? null : IconButton("trash", deleteLabel, () => Confirm(
                L.T("删除此模型服务？", "Delete this provider?", "Supprimer ce fournisseur ?"),
                L.T("将同时移除该服务的设置和模型列表，相关默认项将恢复为自动选择。已有对话不会删除。",
                    "This removes the provider’s settings and model list. Related defaults will revert to automatic selection. Existing conversations will be kept.",
                    "Les paramètres et la liste des modèles seront supprimés. Les choix par défaut associés redeviendront automatiques. Vos conversations seront conservées."),
                deleteLabel, () => Run(L.T("正在删除服务…", "Deleting provider…", "Suppression du fournisseur…"), async delegate {
                    await api.Send("DELETE", path); await ProviderSaved(p, null, L.T("服务已删除", "Provider deleted", "Fournisseur supprimé"));
                }, true)), "#D99888");
            var duplicate = !managed && native && J.S(p, "runner") != "cli"
                ? IconButton("copy", L.T("复制服务", "Duplicate provider", "Dupliquer le fournisseur"), () => Duplicate(p)) : null;
            var launch = dormant || managed || !native
                ? Btn(managed ? L.T("账号", "Account", "Compte") : "CLI", () => Go(managed ? Section.Accounts : Section.Cli)) : null;
            CheckResult previous; checks.TryGetValue(id, out previous);
            var result = Text(previous == null ? "" : previous.Describe(), 12, previous == null ? Bad : previous.Color); Show(result, previous != null);
            var verify = native && !dormant ? Btn(L.T("验证", "Verify", "Vérifier"), delegate {
                if (DefaultId(p) == "") {
                    Note(L.T("请先编辑服务，添加或拉取一个模型。", "Edit the provider and add or fetch a model first.",
                        "Modifiez d’abord le fournisseur pour ajouter ou récupérer un modèle."), Bad); return;
                }
                Run(L.T("正在发送简短验证请求…", "Sending a short verification request…", "Envoi d’une courte requête de vérification…"), async delegate {
                    int page = version;
                    var report = await Check(id, null, DefaultId(p)); if (!Current(page)) return;
                    checks[id] = report;
                    result.Text = report.Describe(); result.Foreground = U.Brush(report.Color); Show(result, true);
                });
            }, null, false, L.T("用首选模型发起一次真实请求，可能产生费用", "Send a real request to the preferred model. Charges may apply.",
                "Envoyer une requête réelle au modèle préféré. Des frais peuvent s’appliquer.")) : null;
            var fetch = native && !dormant ? IconButton("refresh",
                L.T("重新拉取已保存服务的模型", "Fetch models again from the saved provider", "Récupérer à nouveau les modèles du fournisseur enregistré"), () => Confirm(
                L.T("刷新模型目录？", "Refresh the model catalog?", "Actualiser le catalogue de modèles ?"),
                L.T("将同步服务端目录，保留手动添加的模型和已有模型的自定义设置。要按需选择，请在编辑中拉取。",
                    "Sync the provider’s catalog without losing manual additions or custom settings. To choose specific models, fetch them in the provider editor.",
                    "La synchronisation conserve les modèles ajoutés à la main et vos réglages. Pour choisir les modèles à récupérer, passez par l’éditeur du fournisseur."),
                L.T("刷新模型", "Refresh models", "Actualiser les modèles"), delegate {
                    Run(L.T("正在拉取模型…", "Fetching models…", "Récupération des modèles…"), async delegate {
                        object updated = await api.Send("POST", path + "/models");
                        await ProviderSaved(p, updated, L.F("已刷新，共 {0} 个模型", "Model list refreshed · Total: {0}",
                            "Liste des modèles actualisée · Total : {0}", J.A(updated, "models").Length));
                    }, true, L.T("拉取失败，请检查地址、密钥或自定义模型列表地址。", "Could not fetch models. Check the endpoint, API key or custom model list URL.",
                        "Impossible de récupérer les modèles. Vérifiez le point d’accès, la clé API ou l’URL personnalisée de la liste des modèles."));
            })) : null;
            return Card(ProviderSplit(label, Actions(launch, verify, fetch, edit, duplicate, remove, power), 640, 700), Space(result, 49, 6));
        }
        void Duplicate(object source) {
            Confirm(L.T("复制此服务？", "Duplicate this provider?", "Dupliquer ce fournisseur ?"),
                L.T("本机服务将复制连接和认证设置，副本默认停用。",
                    "The local service will copy the connection and authentication settings. The copy will be disabled by default.",
                    "Le service local copiera les réglages de connexion et d’authentification. La copie sera désactivée par défaut."),
                L.T("创建副本", "Create copy", "Créer une copie"), () => Run(L.T("正在创建副本…", "Creating copy…", "Création de la copie…"), async delegate {
                    var data = new Map { { "copySecretsFrom", Id(source) },
                        { "name", L.F("{0} · 副本", "{0} (copy)", "{0} (copie)", J.S(source, "name")) }, { "enabled", false } };
                    foreach (string k in new[] { "type", "baseUrl", "headers", "env", "models", "defaultModel", "options", "icon", "color",
                        "notes", "website", "keyUrl", "endpoints", "modelsUrl" })
                        if (J.Get(source, k) != null) data[k] = J.Get(source, k);
                    var created = await api.Send("POST", ProviderPath, data);
                    await Saved(L.T("已创建副本", "Copy created", "Copie créée"), () => EditProvider(created, null));
                }, true));
        }
        // Provider and global defaults are separate writes. A failure of the latter must
        // not leave the editor open with an already-created provider ready to resubmit.
        async Task ProviderSaved(object before, object after, string message, string choose = null) {
            checks.Remove(Id(before));
            var defaults = new Map();
            if (before != null) {
                foreach (string key in new[] { "defaultModel", "utilityModel" }) {
                    var reference = J.Get(Prefs, key); if (J.S(reference, "providerId") != Id(before)) continue;
                    string model = J.S(reference, "modelId");
                    bool removed = J.A(before, "models").Any(m => Id(m) == model && !J.B(m, "hidden")) &&
                        !J.A(after, "models").Any(m => Id(m) == model && !J.B(m, "hidden"));
                    if (after == null || (Usable(before) && !Usable(after)) || removed) defaults[key] = null;
                }
                if (after == null && J.S(J.Get(Prefs, "voice"), "providerId") == Id(before)) defaults["voice"] = new { providerId = (string)null, model = J.S(J.Get(Prefs, "voice"), "model") };
            }
            if (!String.IsNullOrEmpty(choose)) defaults["defaultModel"] = new { providerId = Id(after), modelId = choose };
            if (defaults.Count > 0) {
                try { await api.Send("PATCH", SettingsPath, defaults); }
                catch {
                    message = L.F("{0}，但默认设置未能同步，请在列表中重新选择。",
                        "{0}. The defaults could not be synced. Choose them again from the list.",
                        "{0}. Les réglages par défaut n’ont pas pu être synchronisés. Sélectionnez-les à nouveau dans la liste.", message);
                }
            }
            await Saved(message);
        }
        // Cache the outcome, not a localized message. Redrawing a card can then use the current language.
        sealed class CheckResult {
            internal string Status, Model;
            internal long LatencyMs, HttpStatus;
            internal bool Passed { get { return Status == "operational" || Status == "degraded"; } }
            internal string Color { get { return !Passed ? Bad : Status == "degraded" ? Accent : Good; } }
            internal string Describe() {
                if (Status == "operational")
                    return L.F("验证通过  ·  {0}  ·  {1} ms", "Verified  ·  {0}  ·  {1} ms", "Vérification réussie  ·  {0}  ·  {1} ms", Model, LatencyMs);
                if (Status == "degraded")
                    return L.F("响应较慢  ·  {0}  ·  {1} ms", "Slow response  ·  {0}  ·  {1} ms", "Réponse lente  ·  {0}  ·  {1} ms", Model, LatencyMs);
                if (Status == null)
                    return L.T("验证失败 · 请检查连接设置", "Verification failed · Check your connection settings", "Échec de la vérification · Vérifiez les réglages de connexion");
                string reason = HttpStatus == 401 || HttpStatus == 403
                    ? L.T("请检查密钥与账号权限", "Check the API key and account permissions", "Vérifiez la clé API et les autorisations du compte")
                    : HttpStatus == 429 ? L.T("请检查额度或稍后重试", "Check your quota or try again later", "Vérifiez votre quota ou réessayez plus tard")
                    : HttpStatus == 404 ? L.T("请检查接口地址和模型 ID", "Check the endpoint and model ID", "Vérifiez le point d’accès et l’identifiant du modèle")
                    : L.T("请检查网络、协议和模型 ID", "Check the network, protocol and model ID", "Vérifiez le réseau, le protocole et l’identifiant du modèle");
                return HttpStatus > 0
                    ? L.F("验证失败  ·  HTTP {0}  ·  {1}", "Verification failed  ·  HTTP {0}  ·  {1}", "Échec de la vérification  ·  HTTP {0}  ·  {1}", HttpStatus, reason)
                    : L.F("验证失败  ·  {0}", "Verification failed  ·  {0}", "Échec de la vérification  ·  {0}", reason);
            }
        }
        async Task<CheckResult> Check(string providerId, object draft, string model) {
            var data = new Map { { "model", model } };
            if (providerId.Length != 0) data["providerId"] = providerId;
            if (draft != null) data["draft"] = draft;
            var response = await api.Send("POST", ToolsPath + "check", data);
            return new CheckResult { Status = J.S(response, "status"), Model = model,
                LatencyMs = J.N(response, "latencyMs"), HttpStatus = J.N(response, "httpStatus") };
        }
        void VerifyAll(object[] providers) {
            Run(L.T("正在验证…", "Verifying…", "Vérification…"), async delegate {
                int page = version, ok = 0;
                for (int i = 0; i < providers.Length; i += 3) {
                    if (!Current(page)) return;
                    Note(L.F("正在验证 {0} / {1}…", "Verifying {0} of {1}…", "Vérification en cours : {0} sur {1}…", Math.Min(i+3, providers.Length), providers.Length), Accent, null, true);
                    var tested = await Task.WhenAll(providers.Skip(i).Take(3).Select(async p => {
                        try { return await Check(Id(p), null, DefaultId(p)); } catch { return new CheckResult(); }
                    }));
                    if (!Current(page)) return;
                    for (int j = 0; j < tested.Length; j++) {
                        checks[Id(providers[i+j])] = tested[j]; if (tested[j].Passed) ok++;
                    }
                }
                ShowModels(); notify(L.F("验证通过 {0} / {1}", "Verified: {0} of {1}", "Vérifications réussies : {0} sur {1}", ok, providers.Length));
            });
        }

        async Task<object[]> ReadPresets() { return J.A(await api.Get(ProviderPath + "/presets")); }
        async Task<object[]> Presets() {
            var task = presetTask ?? (presetTask = ReadPresets());
            try { return await task; }
            catch { if (presetTask == task) presetTask = null; throw; }
        }
        async void QuickPresets(StackPanel shortcuts, int page) {
            object[] list;
            try { list = await Presets(); } catch { return; } // The picker has its own retry and manual entry.
            if (!Current(page)) return;
            string[] ids = { "openai", "anthropic", "gemini", "deepseek", "moonshot", "ollama" };
            string[] colors = { "#9FCFBF", "#E6A68A", "#A1BFF2", "#9CB9FA", "#C0ACE7", "#D1D0C9" };
            var tiles = new System.Windows.Controls.Primitives.UniformGrid { Columns = 3, Margin = new Thickness(-4, 0, -4, 0) };
            tiles.SizeChanged += delegate { tiles.Columns = tiles.ActualWidth < 370 ? 1 : tiles.ActualWidth < 600 ? 2 : 3; };
            for (int i = 0; i < ids.Length; i++) {
                string id = ids[i]; object pr = list.FirstOrDefault(x => Id(x) == id); if (pr == null) continue;
                string name = J.S(pr, "vendorName", J.S(pr, "name")); if (name == "") continue;
                var mark = U.Text(name.Substring(0, 1).ToUpperInvariant(), 16, colors[i], true); mark.HorizontalAlignment = HorizontalAlignment.Center;
                var glyph = Box(mark, "#333332", 9, 0); glyph.Width = glyph.Height = 34; glyph.VerticalAlignment = VerticalAlignment.Center;
                var row = new DockPanel(); DockPanel.SetDock(glyph, Dock.Left); row.Children.Add(Space(glyph, 0, 0, 11));
                row.Children.Add(Labelled(name, Protocol(J.S(pr, "type"))));
                var button = U.Button(name, () => EditProvider(null, pr), L.F("添加 {0}", "Add {0}", "Ajouter {0}", name));
                button.Height = Double.NaN; button.MinHeight = 70; button.Content = row; button.Padding = new Thickness(13, 12, 13, 12);
                button.HorizontalContentAlignment = HorizontalAlignment.Stretch; button.Background = U.Brush(Surface);
                tiles.Children.Add(Space(button, 4, 4, 4, 4));
            }
            if (tiles.Children.Count > 0) {
                shortcuts.Children.Add(Space(ProviderSplit(Text(L.T("常用预设", "Popular presets", "Préréglages courants"), 14, Ink, true),
                    Btn(L.T("全部预设", "All presets", "Tous les préréglages"), PresetPicker, "right"), 0, 360), 1, 10, 0, 4));
                shortcuts.Children.Add(tiles);
                Land(shortcuts); Land(tiles);
            }
        }
        void PresetPicker() {
            Begin(Section.Models, L.T("添加模型服务", "Add a provider", "Ajouter un fournisseur"),
                L.T("按服务商与协议选择预设。也可以手动连接任意兼容的 API。",
                    "Choose a preset by provider and protocol, or manually connect any compatible API.",
                    "Choisissez un préréglage par fournisseur et par protocole, ou connectez manuellement une API compatible."), ShowModels,
                Btn(L.T("自定义 API", "Custom API", "API personnalisée"), () => EditProvider(null, null), "plus", true));
            body.Children.Add(Space(Actions(Btn(L.T("官方账号", "Official account", "Compte officiel"), () => Go(Section.Accounts), "link"),
                Btn(L.T("自定义 ACP", "Custom ACP", "ACP personnalisé"), () => EditProvider(null, new Map { { "type", "acp" } }), "terminal")), 0, 10));
            var holder = new StackPanel(); body.Children.Add(holder);
            LoadPresets(holder, version);
        }
        async void LoadPresets(StackPanel holder, int page) {
            holder.Children.Add(Space(Waiting(L.T("正在加载预设…", "Loading presets…", "Chargement des préréglages…")), 1, 20, 0, 10));
            try {
                var list = (await Presets()).Where(p => !Id(p).StartsWith("custom-")).OrderBy(p => Native(J.S(p, "type")) ? 0 : 1).ToArray();
                if (!Current(page)) return;
                var categories = Select("", "", L.T("全部分类", "All categories", "Toutes les catégories"),
                    "official", L.T("官方 API", "Official APIs", "API officielles"), "cn", L.T("中国大陆", "Mainland China", "Chine continentale"),
                    "global", L.T("国际", "International", "International"), "local", L.T("本地服务", "Local providers", "Fournisseurs locaux"),
                    "cloud", L.T("云平台", "Cloud providers", "Fournisseurs cloud"), "aggregator", L.T("聚合平台", "Aggregators", "Agrégateurs"),
                    "third_party", L.T("第三方", "Third-party providers", "Plateformes tierces"), "cli", L.T("本机 CLI", "Local CLI clients", "Clients CLI locaux"));
                var formats = Select("", new[] { "", L.T("全部协议", "All protocols", "Tous les protocoles") }.Concat(Protocols)
                    .Concat(new[] { "acp", "ACP", "codex", "Codex CLI", "claude-code", "Claude Code" }).ToArray());
                AutomationProperties.SetName(categories, L.T("按分类筛选", "Filter by category", "Filtrer par catégorie"));
                AutomationProperties.SetName(formats, L.T("按协议筛选", "Filter by protocol", "Filtrer par protocole"));
                holder.Children.Clear(); holder.Children.Add(Space(Pair(categories, formats), 0, 18, 0, 10));
                var rows = new Rows(() => list.Where(p => (Value(categories) == "" || Value(categories) == J.S(p, "category")) && (Value(formats) == "" || Value(formats) == J.S(p, "type"))),
                    p => Details(J.S(p, "name"), Id(p), J.S(p, "vendorName"), J.S(p, "editionLabel"), Protocol(J.S(p, "type")), Host(J.S(p, "baseUrl")), String.Join(" ", Strings(p, "aliases")), String.Join(" ", J.A(p, "models").Select(Id))),
                    p => {
                        string type = J.S(p, "type");
                        var row = U.Button(J.S(p, "name"), () => EditProvider(null, p));
                        row.Height = Double.NaN; row.Padding = new Thickness(14, 12, 14, 12); row.HorizontalContentAlignment = HorizontalAlignment.Stretch;
                        string info = Details(J.S(p, "editionLabel", Protocol(type)), Host(J.S(p, "baseUrl")),
                            J.B(p, "recommended") ? L.T("推荐", "Recommended", "Recommandé") : "");
                        row.Content = Split(Identity(J.S(p, "name"), info, Native(type) ? "box" : "terminal"), U.Icon("right", 16), 0);
                        row.Background = U.Brush(Surface); return Space(row, 0, 0, 0, 6);
                    }, L.T("搜索服务商、模型、拼音或域名", "Search by provider, model, pinyin or domain", "Rechercher par fournisseur, modèle, pinyin ou domaine"),
                    L.T("此分类下没有预设。", "No presets in this category.", "Aucun préréglage dans cette catégorie."), 12);
                categories.SelectionChanged += delegate { rows.Reset(); }; formats.SelectionChanged += delegate { rows.Reset(); };
                holder.Children.Add(rows.View); Land(holder);
            } catch {
                if (!Current(page)) return;
                holder.Children.Clear();
                Note(L.T("无法加载预设，仍可使用自定义 API。", "Could not load presets. You can still use a custom API.",
                    "Impossible de charger les préréglages. Vous pouvez toujours utiliser une API personnalisée."), Bad, PresetPicker);
            }
        }

        // Give the input itself an accessible name, not just the grid that holds its placeholder.
        static StackPanel ProviderField(string label, Control input, string hint) {
            AutomationProperties.SetName(input, label);
            return Field(label, Prompt(input, hint));
        }

        // Secret values are write-only. An untouched field returns the original server mask,
        // not an empty string. Header names are case-insensitive; environment keys are not.
        sealed class SecretPairs {
            readonly StackPanel entries = new StackPanel();
            readonly List<Func<KeyValuePair<string,string>>> values = new List<Func<KeyValuePair<string,string>>>();
            readonly bool headers;
            readonly SettingsPanel panel;
            internal readonly FrameworkElement View;
            internal SecretPairs(SettingsPanel owner, object data, bool isHeader) {
                panel = owner; headers = isHeader;
                foreach (var kv in Copy(data)) Add(kv.Key, kv.Value as string ?? "");
                var plus = Btn(headers ? L.T("添加请求头", "Add header", "Ajouter un en-tête")
                    : L.T("添加环境变量", "Add environment variable", "Ajouter une variable d’environnement"), () => Add("", ""), "plus");
                plus.HorizontalAlignment = HorizontalAlignment.Left;
                View = Stack(entries, plus);
            }
            void Add(string key, string old) {
                var name = U.Input(key);
                var nameHint = headers ? L.T("请求头名称", "Header name", "Nom de l’en-tête") : L.T("变量名", "Variable name", "Nom de la variable");
                AutomationProperties.SetName(name, nameHint);
                var value = Secret(headers ? L.T("请求头值", "Header value", "Valeur de l’en-tête")
                    : L.T("环境变量值", "Environment variable value", "Valeur de la variable d’environnement"));
                Func<KeyValuePair<string,string>> get = delegate {
                    string k = name.Text.Trim(), v = value.Password;
                    if (v.Length == 0 && old.Length > 0) {
                        if (!String.Equals(k, key, headers ? StringComparison.OrdinalIgnoreCase : StringComparison.Ordinal))
                            throw new Problem(L.T("更改名称后，请重新输入对应的隐藏值。", "After changing the name, re-enter the hidden value.",
                                "Si vous modifiez le nom, saisissez à nouveau la valeur masquée."));
                        v = old;
                    }
                    return new KeyValuePair<string,string>(k, v);
                };
                values.Add(get);
                FrameworkElement row = null;
                var remove = IconButton("close", L.T("移除此项", "Remove item", "Retirer cet élément"), delegate {
                    entries.Children.Remove(row); values.Remove(get); panel.MarkDirty();
                });
                var valueHint = old.Length == 0 ? L.T("输入值", "Enter a value", "Saisissez une valeur")
                    : L.T("已有值，留空不变", "Leave blank to keep the value", "Laissez vide pour garder la valeur");
                row = Space(Split(Pair(Prompt(name, nameHint), Prompt(value, valueHint)), remove, 0), 0, 6, 0, 6);
                entries.Children.Add(row);
                if (key.Length == 0) name.Focus();
            }
            internal Map Read() {
                var map = new Map(headers ? StringComparer.OrdinalIgnoreCase : StringComparer.Ordinal);
                foreach (var read in values) {
                    var pair = read(); if (pair.Key == "" && pair.Value == "") continue;
                    if (pair.Key == "" || map.ContainsKey(pair.Key))
                        throw new Problem(L.T("名称不可为空或重复，请检查请求头和环境变量。", "Header and environment variable names must be unique and cannot be empty.",
                            "Les noms des en-têtes et des variables d’environnement doivent être uniques et non vides."));
                    if (headers && (!Regex.IsMatch(pair.Key, @"^[!#$%&'*+.^_`|~0-9A-Za-z-]+$") || Regex.IsMatch(pair.Value, @"[\r\n\x00]")))
                        throw new Problem(L.T("请检查请求头：名称必须是有效的 HTTP 字段名，值不能包含换行。",
                            "Check the headers. Names must be valid HTTP field names and values cannot contain line breaks.",
                            "Vérifiez les en-têtes : les noms doivent être des noms de champs HTTP valides et les valeurs ne doivent pas contenir de saut de ligne."));
                    map[pair.Key] = pair.Value;
                }
                return map;
            }
        }
        sealed class Arguments {
            internal readonly StackPanel View = new StackPanel();
            readonly List<Func<string>> values = new List<Func<string>>();
            readonly StackPanel list = new StackPanel();
            readonly SettingsPanel owner;
            internal Arguments(SettingsPanel panel, string[] args) {
                owner = panel; View.Children.Add(list);
                foreach (var arg in args) Add(arg, !Regex.IsMatch(arg, @"^(?:--?[a-zA-Z][a-zA-Z0-9_-]{0,40}|acp)$"));
                var add = Btn(L.T("添加参数", "Add argument", "Ajouter un argument"), () => Add("", values.Count > 0 &&
                    Regex.IsMatch(values[values.Count - 1](), @"(?i)^--?[\w.-]*(key|token|secret|password|auth|credential)[\w.-]*$")), "plus");
                var secure = Btn(L.T("添加隐藏参数", "Add hidden argument", "Ajouter un argument masqué"), () => Add("", true));
                View.Children.Add(Actions(add, secure));
            }
            void Add(string old, bool secret) {
                var password = Secret(L.T("隐藏参数", "Hidden argument", "Argument masqué")); var plain = U.Input(secret ? "" : old);
                AutomationProperties.SetName(plain, L.T("启动参数", "Launch argument", "Argument de lancement"));
                Control entry = secret ? (Control)password : plain;
                var value = new Grid();
                value.Children.Add(Prompt(plain, L.T("单个参数，不需要额外引号", "One argument, no extra quotes", "Un seul argument, sans guillemets supplémentaires")));
                value.Children.Add(Prompt(password, old.Length != 0
                    ? L.T("已有参数，留空不变", "Leave blank to keep the argument", "Laissez vide pour garder l’argument")
                    : L.T("输入隐藏参数", "Enter a hidden argument", "Saisissez un argument masqué")));
                Show(value.Children[0], !secret); Show(value.Children[1], secret);
                plain.IsUndoEnabled = false;
                plain.TextChanged += delegate {
                    if (secret || !(Address.Sensitive(plain.Text) || Regex.IsMatch(plain.Text, @"(?i)(key|token|secret|password|auth|credential|cookie)\S*[:=]"))) return;
                    secret = true; password.Password = plain.Text; plain.Clear(); Show(value.Children[0], false); Show(value.Children[1], true); password.Focus();
                };
                Func<string> read = () => secret ? (password.Password.Length == 0 ? old : password.Password) : plain.Text;
                values.Add(read); Grid row = null;
                row = Split(value,
                    IconButton("close", L.T("移除参数", "Remove argument", "Retirer l’argument"), delegate {
                        list.Children.Remove(row); values.Remove(read); owner.MarkDirty();
                    }), 0);
                list.Children.Add(Space(row, 0, 0, 0, 6)); if (old == "") entry.Focus();
            }
            internal string[] Read() { return values.Select(get => get()).ToArray(); }
        }
        // Keep query credentials and embedded passwords out of ordinary text boxes.
        sealed class Address {
            internal readonly Grid View = new Grid();
            readonly TextBox text;
            readonly PasswordBox password;
            readonly Grid plain, hidden;
            internal static bool Sensitive(string s) {
                return s.Contains("••••••") || Regex.IsMatch(s, @"(?i)(://[^/?#]*@|[?&][^=&]*(key|token|auth|credential|pass|signature|secret|code|sig)[^=&]*=|\bsk-[\w-]{8,}|gh[pous]_|github_pat_|AIza[\w-]+|\bBearer\s|\bxox[abp]-)");
            }
            internal Address(string initial, string placeholder, string label = null) {
                text = U.Input(); text.IsUndoEnabled = false;
                AutomationProperties.SetName(text, label ?? placeholder);
                password = Secret(L.T("包含受保护参数的地址", "URL with protected parameters", "URL contenant des paramètres protégés"));
                plain = Prompt(text, placeholder);
                hidden = Prompt(password, L.T("输入完整地址", "Enter the full URL", "Saisissez l’URL complète"));
                View.Children.Add(plain); View.Children.Add(hidden);
                text.TextChanged += delegate {
                    if (!Sensitive(text.Text)) return;
                    bool focused = text.IsKeyboardFocused; Set(text.Text);
                    if (focused) password.Focus();
                };
                password.PasswordChanged += delegate {
                    if (hidden.Visibility != Visibility.Visible || !password.IsKeyboardFocused) return;
                    using (var value = password.SecurePassword) if (value.Length != 0) return;
                    Show(hidden, false); Show(plain, true); text.Focus();
                };
                Set(initial);
            }
            internal void Set(string value) {
                bool secret = Sensitive(value); Show(plain, !secret); Show(hidden, secret);
                password.Password = secret ? value : "";
                text.Text = secret ? "" : value;
            }
            internal string Read() { return (hidden.Visibility == Visibility.Visible ? password.Password : text.Text).Trim(); }
        }
        void EditProvider(object provider, object preset) { new ProviderForm(this, provider, preset).Open(); }
        sealed class ProviderForm {
            readonly SettingsPanel ui;
            readonly object original, preset, seed;
            readonly bool native, managed, acp, editing;
            readonly string type, agent, id;
            readonly List<object> models;
            readonly List<string> mirrors = new List<string>();
            bool changedMirrors;
            readonly Dictionary<string,TextBox> fields = new Dictionary<string, TextBox>();
            readonly StackPanel fetched = new StackPanel(), detail = new StackPanel();
            readonly TextBlock result = Text("", 13, Good);
            readonly TextBox manual = U.Input();
            TextBox name, notes, command, maxOutput, version, userAgent;
            PasswordBox key, proxy;
            Address endpoint, listing;
            ComboBox format, runner, auth, gemini, webSearch, proxyMode, preferred;
            CheckBox enabled, forget, fullUrl, setDefault;
            SecretPairs headers, env;
            Arguments arguments;
            Rows catalog;
            bool editingModel;
            Func<bool> hasPendingModels;
            int page;
            internal ProviderForm(SettingsPanel panel, object p, object pr) {
                ui = panel; original = p; preset = pr; seed = p ?? pr;
                editing = p != null; id = Id(p); managed = Managed(p);
                type = J.S(seed, "type", "openai-chat"); native = Native(type); acp = type == "acp";
                agent = J.S(J.Get(seed, "acp"), "agent", "custom");
                models = new List<object>(J.A(seed, "models"));
                if (!native && models.Count == 0) models.Add(new Map { { "id", "default" }, { "name", "Default" } });
            }
            internal void Open() {
                ui.Begin(Section.Models, editing ? L.T("编辑模型服务", "Edit provider", "Modifier le fournisseur")
                    : L.T("添加模型服务", "Add a provider", "Ajouter un fournisseur"),
                    managed ? L.T("连接由官方账号管理。可在这里更新名称和首选模型。",
                        "Your official account manages this connection. You can change the name and preferred model here.",
                        "Votre compte officiel gère cette connexion. Vous pouvez modifier ici le nom et le modèle préféré.")
                    : native ? L.T("使用内置引擎直连接口。拉取和验证可以在保存前进行。",
                        "The built-in engine connects directly to the API. You can fetch and verify models before saving.",
                        "Le moteur intégré se connecte directement à l’API. Vous pouvez récupérer et vérifier les modèles avant d’enregistrer.")
                    : L.T("保存后会启用对应的本机客户端，请只使用可信程序。", "Saving enables the local client. Only use programs you trust.",
                        "L’enregistrement active le client local. N’utilisez que des programmes de confiance."), ui.ShowModels);
                page = ui.version;
                name = U.Input(J.S(seed, "name")); notes = U.Input(J.S(seed, "notes"));
                enabled = Toggle(L.T("启用服务", "Enable provider", "Activer le fournisseur"), J.B(seed, "enabled", true));
                forget = Toggle(L.T("保存时清除已存密钥", "Remove the stored key when saving", "Effacer la clé mémorisée à l’enregistrement"), false);
                var info = new StackPanel();
                var title = ProviderField(L.T("服务名称", "Provider name", "Nom du fournisseur"), name,
                    L.T("例如：我的 API 服务", "e.g. My API provider", "Ex. : Mon fournisseur d’API"));
                if (native && !managed) {
                    format = Select(type, Protocols);
                    info.Children.Add(Pair(title, Field(L.T("接口协议", "API protocol", "Protocole de l’API"), format)));
                } else info.Children.Add(Pair(title, Labelled(Protocol(type), managed
                    ? L.T("官方授权", "Official authorization", "Autorisation officielle") : L.T("本机执行", "Runs locally", "Exécution locale"))));
                foreach (var entry in Copy(J.Get(preset, "templateValues"))) {
                    var input = U.Input(J.S(entry.Value, "defaultValue")); fields.Add(entry.Key, input);
                    info.Children.Add(Space(ProviderField(J.S(entry.Value, "label", entry.Key), input, J.S(entry.Value, "placeholder", entry.Key)), 0, 13));
                }
                if (acp) {
                    var cfg = J.Get(seed, "acp"); command = U.Input(J.S(cfg, "command"));
                    arguments = new Arguments(ui, Strings(cfg, "args")); env = new SecretPairs(ui, J.Get(cfg, "env"), false);
                    info.Children.Add(Space(ProviderField(L.T("启动命令", "Launch command", "Commande de lancement"), command,
                        L.T("程序名称或完整路径", "Program name or full path", "Nom du programme ou chemin complet")), 0, 14));
                    info.Children.Add(Space(Field(L.T("启动参数 · 每项一个", "Launch arguments · One per field", "Arguments de lancement · Un par champ"), arguments.View), 0, 12));
                    info.Children.Add(Space(Fold(L.T("环境变量", "Environment variables", "Variables d’environnement"), env.View), 0, 8));
                }
                if (!managed && (native || (acp && (agent == "gemini" || agent == "qwen")))) {
                    string urlLabel = native ? L.T("接口地址 · Base URL", "API base URL", "URL de base de l’API")
                        : L.T("接口地址 · 可选", "Endpoint · Optional", "Point d’accès (facultatif)");
                    endpoint = new Address(J.S(seed, "baseUrl"), "https://api.example.com/v1", urlLabel);
                    string keyLabel = L.T("API 密钥", "API key", "Clé API");
                    key = Secret(keyLabel);
                    bool saved = J.B(original, "hasKey");
                    info.Children.Add(Space(Field(urlLabel, endpoint.View, fields.Count == 0 ? null
                        : L.T("${…} 将在拉取、验证和保存时替换为上方参数。",
                            "The values above replace ${…} when fetching models, verifying the connection or saving.",
                            "Lors de la récupération des modèles, de la vérification et de l’enregistrement, ${…} est remplacé par les valeurs ci-dessus.")), 0, 14));
                    info.Children.Add(Space(ProviderField(keyLabel, key, saved
                        ? L.T("已保存，留空沿用原密钥", "Leave blank to keep the saved key", "Laissez vide pour garder la clé enregistrée")
                        : L.T("仅在服务需要认证时填写", "Only required if the provider uses authentication", "Uniquement si le fournisseur exige une authentification")), 0, 14));
                    if (saved) {
                        info.Children.Add(Space(forget, 0, 9));
                        forget.Click += delegate { key.IsEnabled = !On(forget); if (On(forget)) key.Clear(); };
                    }
                }
                ui.body.Children.Add(Heading(L.T("连接", "Connection", "Connexion"))); ui.body.Children.Add(Card(info));
                if (native && !managed) Advanced();
                Models();
                ui.body.Children.Add(Card(ProviderField(L.T("备注", "Notes", "Notes"), notes, L.T("可选", "Optional", "Facultatif")), Space(enabled, 0, 14)));
                ui.Footer(editing ? L.T("保存更改", "Save changes", "Enregistrer les modifications") : L.T("添加服务", "Add provider", "Ajouter un fournisseur"), delegate {
                    if (On(forget)) ui.Confirm(L.T("清除已存密钥？", "Clear the saved key?", "Effacer la clé enregistrée ?"),
                        L.T("保存后需要重新输入密钥才能恢复使用。", "After saving, you’ll need to re-enter the key to use this provider again.",
                            "Après l’enregistrement, vous devrez saisir à nouveau la clé pour réutiliser ce fournisseur."),
                        L.T("清除并保存", "Clear and save", "Effacer et enregistrer"), Save);
                    else Save();
                }, ui.ShowModels);
            }
            void Advanced() {
                var options = J.Get(seed, "options");
                string listLabel = L.T("模型列表 URL", "Model list URL", "URL de la liste des modèles");
                listing = new Address(J.S(seed, "modelsUrl"), L.T("留空根据接口地址自动推断", "Leave blank to derive the URL from the API endpoint",
                    "Laissez vide : l’URL sera déduite de celle de l’API"), listLabel);
                fullUrl = Toggle(L.T("将接口地址作为完整请求 URL，不追加协议路径",
                    "Use the endpoint as the full request URL without appending the protocol path",
                    "Utiliser l’adresse comme URL complète de la requête, sans ajouter le chemin du protocole"), J.S(options, "fullUrl") == "on");
                headers = new SecretPairs(ui, J.Get(seed, "headers"), true);
                env = new SecretPairs(ui, J.Get(seed, "env"), false);
                auth = Select(J.S(options, "anthropicAuth"), "", L.T("自动", "Automatic", "Automatique"),
                    "x-api-key", "x-api-key", "bearer", "Bearer", "both", L.T("同时发送", "Send both", "Envoyer les deux"));
                version = U.Input(J.S(options, "anthropicVersion"));
                gemini = Select(J.S(options, "geminiApi"), "", L.T("自动", "Automatic", "Automatique"), "interactions", "Interactions", "generate", "generateContent");
                webSearch = Select(J.S(options, "webSearch"), "", L.T("跟随服务", "Provider default", "Réglage du fournisseur"),
                    "on", L.T("启用", "Enabled", "Activée"), "off", L.T("停用", "Disabled", "Désactivée"));
                maxOutput = U.Input(J.S(options, "maxOutput")); userAgent = U.Input(J.S(options, "userAgent"));
                runner = Select(J.S(seed, "runner"), "builtin", L.T("内置引擎", "Built-in engine", "Moteur intégré"),
                    "cli", L.T("官方 CLI（保存时启用）", "Official CLI (enabled on save)", "CLI officiel (activé à l’enregistrement)"));
                string old = J.S(seed, "proxy", "auto"); bool custom = old != "direct" && old != "auto";
                proxyMode = Select(custom ? "custom" : old, "auto", L.T("跟随全局", "Global setting", "Réglage global"),
                    "direct", L.T("直连", "Direct connection", "Connexion directe"), "custom", L.T("自定义", "Custom", "Personnalisé"));
                string proxyLabel = L.T("代理地址", "Proxy URL", "URL du proxy");
                proxy = Secret(proxyLabel);
                var proxyField = Space(ProviderField(proxyLabel, proxy, custom
                    ? L.T("已保存，留空不变", "Leave blank to keep the saved URL", "Laissez vide pour garder l’adresse enregistrée")
                    : L.T("例如 http://host:port", "e.g. http://host:port", "Ex. : http://host:port")), 0, 12);
                var authField = Space(Pair(Field(L.T("Anthropic 认证方式", "Anthropic authentication", "Authentification Anthropic"), auth),
                    ProviderField(L.T("Anthropic 版本", "Anthropic version", "Version Anthropic"), version, L.T("默认版本", "Default version", "Version par défaut"))), 0, 12);
                var geminiField = Space(Field(L.T("Gemini 接口", "Gemini API", "API Gemini"), gemini), 0, 12);
                var runField = Field(L.T("执行方式", "Runner", "Exécution"), runner);
                Action adjust = delegate {
                    string proto = Value(format);
                    Show(authField, proto == "anthropic"); Show(geminiField, proto == "gemini");
                    Show(runField, proto == "anthropic" || proto == "openai-responses"); Show(proxyField, Value(proxyMode) == "custom");
                };
                format.SelectionChanged += delegate { adjust(); }; proxyMode.SelectionChanged += delegate { adjust(); }; adjust();
                var content = Stack(Space(fullUrl, 0, 9, 0, 12), Field(listLabel, listing.View),
                    Space(Fold(L.T("备用地址与测速", "Alternate endpoints and latency tests", "Adresses de secours et test de latence"), Endpoints()), 0, 10), authField, geminiField,
                    Space(ProviderSplit(Field(L.T("网络代理", "Network proxy", "Proxy réseau"), proxyMode), runField, 500, 590, true), 0, 12), proxyField,
                    Space(Pair(Field(L.T("联网搜索", "Web search", "Recherche web"), webSearch),
                        ProviderField(L.T("最大输出 Token", "Max output tokens", "Limite de sortie (jetons)"), maxOutput, L.T("自动", "Automatic", "Automatique"))), 0, 12),
                    Space(ProviderField("User-Agent", userAgent, L.T("使用内置标识", "Use the built-in User-Agent", "Utiliser le User-Agent intégré")), 0, 12), Rule(),
                    Field(L.T("自定义请求头", "Custom headers", "En-têtes personnalisés"), headers.View),
                    Space(Field(L.T("CLI 环境变量", "CLI environment variables", "Variables d’environnement du CLI"), env.View), 0, 12));
                ui.body.Children.Add(Card(Fold(L.T("高级连接设置", "Advanced connection settings", "Réglages de connexion avancés"), content)));
            }
            FrameworkElement Endpoints() {
                var rows = new StackPanel();
                var input = new Address("", L.T("备用接口地址", "Alternate endpoint", "Adresse de secours"));
                var speed = Text("", 12, Muted); Show(speed, false);
                var latency = new Dictionary<string, string>();
                var known = J.A(original, "endpoints").Select(x => J.S(x, "url")).Concat(Strings(preset, "endpointCandidates"));
                mirrors.AddRange(known.Where(x => x.Trim().Length != 0).Distinct());
                Action draw = null;
                draw = delegate {
                    rows.Children.Clear();
                    foreach (string entry in mirrors) {
                        string delay; latency.TryGetValue(entry, out delay);
                        var use = Btn(L.T("采用", "Use", "Utiliser"), delegate {
                            string current = endpoint.Read(); endpoint.Set(entry);
                            if (current.Length != 0 && !mirrors.Contains(current) && mirrors.Count < 50 && !Address.Sensitive(current) && Host(Expand(current)) != "") {
                                mirrors.Add(current); changedMirrors = true; draw();
                            }
                            ui.MarkDirty();
                        });
                        var remove = IconButton("close", L.T("移除备用地址", "Remove alternate endpoint", "Retirer l’adresse de secours"), delegate {
                            mirrors.Remove(entry); changedMirrors = true; ui.MarkDirty(); draw();
                        });
                        string display = Address.Sensitive(entry)
                            ? L.F("{0} · 隐藏参数", "{0} · Hidden parameters", "{0} · Paramètres masqués", Host(Expand(entry))) : entry.Split('?', '#')[0];
                        rows.Children.Add(Space(ProviderSplit(Labelled(display, delay), Actions(use, remove), 390, 430), 0, 6, 0, 6));
                    }
                };
                var add = Btn(L.T("加入备用", "Add to list", "Ajouter à la liste"), delegate {
                    string value = input.Read().TrimEnd('/');
                    if (Host(value) == "" || Address.Sensitive(value)) {
                        ui.Note(L.T("请使用不含凭据的 HTTP(S) 备用地址。", "Use an alternate HTTP(S) URL without credentials.",
                            "Utilisez une adresse de secours HTTP(S) sans données d’authentification."), Bad); return;
                    }
                    if (mirrors.Contains(value) || mirrors.Count >= 50) {
                        ui.Note(L.T("地址已存在或已达到 50 个备用地址上限。", "This URL is already listed or you’ve reached the limit of 50 alternate endpoints.",
                            "Cette adresse figure déjà dans la liste ou vous avez atteint la limite de 50 adresses de secours."), Bad); return;
                    }
                    mirrors.Add(value); changedMirrors = true; input.Set(""); ui.MarkDirty(); draw();
                }, "plus");
                var test = Btn(L.T("测试延迟", "Test latency", "Tester la latence"), delegate {
                    ui.Run(L.T("正在测试接口响应时间…", "Measuring endpoint response times…", "Mesure des temps de réponse des points d’accès…"), async delegate {
                        Template();
                        var urls = new[] { endpoint.Read() }.Concat(mirrors).Where(x => x != "").Distinct().ToArray();
                        if (urls.Length == 0 || urls.Any(x => Host(Expand(x)) == "" || Address.Sensitive(Expand(x))))
                            throw new Problem(L.T("请先填写有效的不含凭据的接口地址。", "Enter a valid endpoint URL without credentials first.",
                                "Saisissez d’abord une URL de point d’accès valide, sans données d’authentification."));
                        var data = new Map { { "timeoutSecs", 8 } }; if (editing) data["providerId"] = id;
                        ApplyProxy(data); latency.Clear();
                        for (int index = 0; index < urls.Length; index += 32) {
                            data["urls"] = urls.Skip(index).Take(32).Select(Expand).ToArray();
                            object[] results = J.A(await ui.api.Send("POST", ToolsPath + "speedtest", data));
                            if (!ui.Current(page)) return;
                            for (int i = 0; i < results.Length && i + index < urls.Length; i++) {
                                var r = results[i];
                                latency[urls[i + index]] = J.Get(r, "latencyMs") == null ? L.T("无法连接", "Unreachable", "Connexion impossible")
                                    : L.F("{0} ms  ·  HTTP {1}", "{0} ms  ·  HTTP {1}", "{0} ms  ·  HTTP {1}", J.N(r, "latencyMs"), J.N(r, "status"));
                            }
                        }
                        string current; Show(speed, latency.TryGetValue(endpoint.Read(), out current));
                        speed.Text = L.F("当前地址  /  {0}", "Current endpoint  /  {0}", "Adresse actuelle  /  {0}", current); draw();
                    });
                }, "refresh");
                draw();
                return Stack(Space(Text(L.T("仅测试网络延迟，不发送 API 密钥。修改备用地址后需保存服务。",
                        "Only network latency is measured. No API key is sent. Save the provider after changing alternate endpoints.",
                        "Seule la latence réseau est mesurée. Aucune clé API n’est envoyée. Enregistrez le fournisseur après avoir modifié les adresses de secours."), 12, Muted), 0, 6),
                    Space(Actions(test), 0, 6), speed, rows, Space(ProviderSplit(input.View, add, 350, 405), 0, 8));
            }
            void ApplyProxy(Map data) {
                string route = Value(proxyMode), old = J.S(original, "proxy", "auto");
                if (route == "custom") route = ProxyUrl(proxy, old == "auto" || old == "direct" ? "" : old);
                if (route != old) data["proxy"] = route;
            }
            Map Template() {
                var map = new Map();
                foreach (var pair in fields) {
                    string text = pair.Value.Text.Trim();
                    if (Address.Sensitive(text)) throw new Problem(L.T("预设参数不能包含密钥或带认证的地址。请使用独立的密钥输入框。",
                        "Preset parameters cannot contain keys or URLs with credentials. Use the separate API key field.",
                        "Les paramètres du préréglage ne peuvent contenir ni clé ni URL avec des données d’authentification. Utilisez le champ réservé à la clé API."));
                    if (text.Length == 0 || (pair.Key.IndexOf("url", StringComparison.OrdinalIgnoreCase) < 0 && Regex.IsMatch(text, @"[\s/?#@]|\$\{")))
                        throw new Problem(L.T("请检查必填的预设参数。请勿填写空格或额外的路径片段。",
                            "Check the required preset parameters. Do not include spaces or extra path segments.",
                            "Vérifiez les paramètres obligatoires du préréglage. N’ajoutez pas d’espaces ni de segments de chemin supplémentaires."));
                    map[pair.Key] = text;
                }
                return map;
            }
            string Expand(string value) {
                foreach (var pair in fields) value = value.Replace("${" + pair.Key + "}", pair.Value.Text.Trim());
                return value;
            }
            Map ExpandMap(Map map) {
                if (fields.Count != 0) foreach (string keyName in map.Keys.ToArray()) map[keyName] = Expand((string)map[keyName]);
                return map;
            }
            static void Opt(Map options, string k, string v) {
                if (String.IsNullOrWhiteSpace(v)) options.Remove(k); else options[k] = v.Trim();
            }
            Map Connection(bool save) {
                var data = new Map();
                if (managed || endpoint == null) return data;
                Map values = Template(); if (save && values.Count > 0) data["templateValues"] = values;
                string url = Expand(endpoint.Read());
                if ((native || url.Length != 0) && (Host(url).Length == 0 || url.Contains("${")))
                    throw new Problem(L.T("请填写完整的 HTTP 或 HTTPS 接口地址。", "Enter a complete HTTP or HTTPS endpoint URL.",
                        "Saisissez l’URL HTTP ou HTTPS complète du point d’accès."));
                data["baseUrl"] = url.Length == 0 ? null : url;
                string secret = key.Password.Trim();
                if (secret.Contains("••••••")) throw new Problem(L.T("请填写实际密钥，或留空以保留原值。",
                    "Enter the actual key or leave this field blank to keep the current one.",
                    "Saisissez la clé réelle ou laissez ce champ vide pour conserver la clé actuelle."));
                if (secret.Length != 0 || On(forget)) data["apiKey"] = secret;
                string modelsUrl = native ? Expand(listing.Read()) : "";
                var requestHeaders = native ? ExpandMap(headers.Read()) : new Map();
                // An edit must not silently redirect a retained key or masked header.
                // Only addresses on the previous server record are already trusted.
                if (editing && ((J.B(original, "hasKey") && !data.ContainsKey("apiKey")) || KeptSecret(requestHeaders))) {
                    var allowed = new HashSet<string>(J.A(original, "endpoints").Select(x => Origin(J.S(x, "url"))));
                    allowed.Add(Origin(J.S(original, "baseUrl"))); allowed.Add(Origin(J.S(original, "modelsUrl")));
                    if ((url != "" && !allowed.Contains(Origin(url))) || (modelsUrl != "" && !allowed.Contains(Origin(modelsUrl))))
                        throw new Problem(L.T("地址已跨站更改。请重新输入密钥和受保护的请求头，或先移除它们。",
                            "The URL now points to a different site. Re-enter the API key and protected headers, or remove them first.",
                            "L’adresse pointe désormais vers un autre site. Saisissez à nouveau la clé API et les en-têtes protégés, ou supprimez-les d’abord."));
                }
                if (!native) return data;
                if (modelsUrl != "" && Host(modelsUrl).Length == 0)
                    throw new Problem(L.T("请检查模型列表 URL，它应以 http:// 或 https:// 开头。",
                        "Check the model list URL. It must start with http:// or https://.",
                        "Vérifiez l’URL de la liste des modèles. Elle doit commencer par http:// ou https://."));
                data["modelsUrl"] = save && modelsUrl == "" ? null : modelsUrl;
                data["headers"] = requestHeaders;
                string protocol = Value(format); data["type"] = protocol;
                var options = Copy(J.Get(seed, "options"));
                Opt(options, "fullUrl", On(fullUrl) ? "on" : ""); Opt(options, "userAgent", userAgent.Text);
                Opt(options, "geminiApi", protocol == "gemini" ? Value(gemini) : "");
                Opt(options, "anthropicAuth", protocol == "anthropic" ? Value(auth) : "");
                Opt(options, "anthropicVersion", protocol == "anthropic" ? version.Text : "");
                Opt(options, "webSearch", Value(webSearch));
                Opt(options, "maxOutput", maxOutput.Text.Trim() == "" ? ""
                    : Number(maxOutput, L.T("最大输出", "Maximum output", "Limite de sortie"), 1, Int32.MaxValue).ToString());
                if (save && preset != null) foreach (var k in Copy(J.Get(preset, "options")).Keys) if (!options.ContainsKey(k)) options[k] = null;
                data["options"] = options;
                ApplyProxy(data);
                if (save) {
                    if (changedMirrors) data["endpoints"] = mirrors.Select(Expand).ToArray();
                    data["env"] = ExpandMap(env.Read());
                    data["runner"] = protocol == "anthropic" || protocol == "openai-responses" ? Value(runner) : "builtin";
                }
                return data;
            }
            void Models() {
                ui.body.Children.Add(Heading(L.T("模型", "Models", "Modèles")));
                var contents = new StackPanel();
                preferred = Select("", new List<Choice>());
                FillDefault(J.S(seed, "defaultModel"));
                preferred.SelectionChanged += delegate { Show(result, false); };
                setDefault = Toggle(L.T("同时设为新对话默认模型", "Also use as the default for new conversations",
                    "Utiliser aussi par défaut pour les nouvelles conversations"), false);
                contents.Children.Add(Pair(Field(L.T("首选模型", "Preferred model", "Modèle préféré"), preferred), setDefault));
                if (!managed) {
                    var add = Btn(L.T("添加", "Add", "Ajouter"), TryAdd, "plus");
                    manual.KeyDown += delegate(object s, KeyEventArgs e) { if (e.Key == Key.Enter) { e.Handled = true; TryAdd(); } };
                    AutomationProperties.SetName(manual, L.T("手动添加模型 ID", "Add a model ID manually", "Ajouter manuellement un identifiant de modèle"));
                    contents.Children.Add(Space(ProviderSplit(Prompt(manual,
                        L.T("输入模型 ID，可用逗号分隔多个", "Enter model IDs separated by commas", "Identifiants de modèles séparés par des virgules")), add, 290, 440), 0, 14));
                }
                if (native) {
                    var buttons = Actions(managed ? null : Btn(L.T("拉取模型", "Fetch models", "Récupérer les modèles"), Fetch, "refresh"),
                        Btn(L.T("验证模型", "Verify model", "Vérifier le modèle"), Verify, "check", false,
                            L.T("发送一次真实请求，可能产生费用", "Send a real request. Charges may apply.", "Envoyer une requête réelle. Des frais peuvent s’appliquer.")));
                    contents.Children.Add(Space(ProviderSplit(Text(L.T("验证会向首选模型发送简短请求，可能产生费用。",
                        "Verification sends a short request to the preferred model. Charges may apply.",
                        "La vérification envoie une courte requête au modèle préféré. Des frais peuvent s’appliquer."), 12, Muted), buttons, 510, 630), 0, 10));
                }
                Show(result, false); contents.Children.Add(Space(result, 0, 8));
                contents.Children.Add(fetched); contents.Children.Add(detail); contents.Children.Add(Rule());
                catalog = new Rows(() => models, x => Details(Id(x), J.S(x, "name")), ModelRow,
                    L.T("在当前模型中搜索", "Search current models", "Rechercher dans les modèles actuels"),
                    L.T("还没有模型。请手动填写模型 ID 或从服务拉取。", "No models yet. Enter a model ID manually or fetch models from the provider.",
                        "Aucun modèle pour l’instant. Saisissez un identifiant de modèle ou récupérez la liste auprès du fournisseur."), 7);
                contents.Children.Add(catalog.View); ui.body.Children.Add(Card(contents));
                if (!editing && !ui.Providers.Any(p => Usable(p) && DefaultId(p).Length > 0)) setDefault.IsChecked = true;
                enabled.Click += delegate { if (!On(enabled)) setDefault.IsChecked = false; setDefault.IsEnabled = On(enabled) && !J.B(original, "dormant"); };
                setDefault.IsEnabled = On(enabled) && !J.B(original, "dormant");
            }
            void FillDefault(string selected) {
                Fill(preferred, selected, new[] { new Choice("", L.T("自动 · 首个可见模型", "Auto · First visible model", "Auto · Premier modèle visible")) }.Concat(
                    models.Where(m => !J.B(m, "hidden")).Select(m => new Choice(Id(m), Id(m)))).ToList());
            }
            FrameworkElement ModelRow(object m) {
                var name = Id(m); bool hidden = J.B(m, "hidden");
                string tags = Details(J.S(m, "name") != name ? J.S(m, "name") : "",
                    J.N(m, "contextWindow") > 0 ? L.F("{0} 上下文", "Context: {0}", "Contexte : {0}", J.N(m, "contextWindow").ToString("N0")) : "",
                    J.B(m, "vision") ? L.T("图像", "Images", "Images") : "", J.B(m, "custom") ? L.T("手动", "Manual", "Ajout manuel") : "",
                    hidden ? L.T("已隐藏", "Hidden", "Masqué") : "");
                var select = Btn(L.T("首选", "Set as preferred", "Définir comme préféré"), delegate {
                    preferred.SelectedIndex = preferred.Items.Cast<Choice>().ToList().FindIndex(c => c.Key == name);
                });
                select.IsEnabled = !hidden;
                var links = Actions(select, managed ? null : IconButton("edit", L.T("编辑模型", "Edit model", "Modifier le modèle"), () => ModelOptions(m)),
                    managed ? null : IconButton("close", L.T("移除模型", "Remove model", "Retirer le modèle"), delegate {
                        if (editingModel) {
                            Report(L.T("请先应用或取消模型编辑。", "Apply or cancel the model edits first.",
                                "Appliquez ou annulez d’abord les modifications du modèle."), Bad); return;
                        }
                        models.Remove(m); Redraw();
                    }));
                return Space(ProviderSplit(Labelled(name, tags), links, 410, 485), 0, 4, 0, 5);
            }
            void Report(string text, string color) {
                result.Text = text; result.Foreground = U.Brush(color); Show(result, true); result.BringIntoView();
            }
            void Redraw() { FillDefault(Value(preferred)); catalog.Draw(); ui.MarkDirty(); Show(result, false); }
            void TryAdd() { try { AddManual(); } catch (Problem e) { Report(e.Message, Bad); } }
            void AddManual() {
                var ids = Regex.Split(manual.Text.Trim(), @"[,，;；\s]+").Where(k => k.Length > 0).Distinct().ToList();
                if (ids.Count == 0) return;
                if (ids.Any(k => Address.Sensitive(k))) throw new Problem(L.T("请检查模型 ID，不要在此填写密钥或受保护参数。",
                    "Check the model IDs. Do not enter API keys or protected parameters here.",
                    "Vérifiez les identifiants de modèle. Ne saisissez pas de clés API ni de paramètres protégés ici."));
                if (ids.Any(k => k.Length > 512)) throw new Problem(L.T("请检查模型 ID，单个 ID 不得超过 512 个字符。",
                    "Each model ID can contain up to 512 characters.", "Chaque identifiant de modèle est limité à 512 caractères."));
                var seen = new HashSet<string>(models.Select(Id));
                var fresh = ids.Where(k => seen.Add(k)).Select(k => (object)new Map { { "id", k }, { "custom", true } }).ToList();
                if (fresh.Count == 0 && (ids.Count != 1 || models.Any(m => Id(m) == ids[0] && J.B(m, "hidden"))))
                    throw new Problem(L.T("这些模型已在列表中，请先检查隐藏状态或清空输入框。",
                        "These models are already listed. Check whether they’re hidden or clear the input field.",
                        "Ces modèles figurent déjà dans la liste. Vérifiez s’ils sont masqués ou videz le champ de saisie."));
                models.InsertRange(0, fresh); manual.Clear(); Redraw(); catalog.Reset();
                if (ids.Count == 1) FillDefault(ids[0]);
                else if (Value(preferred) == "") preferred.SelectedIndex = 1;
            }
            void ModelOptions(object model) {
                if (editingModel) { detail.BringIntoView(); return; }
                editingModel = true; var label = U.Input(J.S(model, "name"));
                var context = U.Input(J.S(model, "contextWindow")); var max = U.Input(J.S(model, "maxOutput"));
                var efforts = U.Input(String.Join(", ", Strings(model, "efforts"))); var effort = U.Input(J.S(model, "defaultEffort"));
                var vision = Toggle(L.T("图像", "Images", "Images"), J.B(model, "vision"));
                var fast = Toggle(L.T("快速模式", "Fast mode", "Mode rapide"), J.B(model, "fast"));
                var hidden = Toggle(L.T("隐藏", "Hide", "Masquer"), J.B(model, "hidden"));
                string contextLabel = L.T("上下文长度", "Context window", "Fenêtre de contexte");
                string outputLabel = L.T("输出上限", "Output limit", "Limite de sortie");
                Action cancel = delegate { detail.Children.Clear(); editingModel = false; };
                Action apply = delegate {
                    try {
                        var next = Copy(model); Opt(next, "name", label.Text); Opt(next, "defaultEffort", effort.Text);
                        if (context.Text.Trim() == "") next.Remove("contextWindow"); else next["contextWindow"] = Number(context, contextLabel, 1, Int32.MaxValue);
                        if (max.Text.Trim() == "") next.Remove("maxOutput"); else next["maxOutput"] = Number(max, outputLabel, 1, Int32.MaxValue);
                        var levels = Regex.Split(efforts.Text.Trim(), @"[,，\s]+").Where(x => x != "").Distinct().ToArray();
                        if (effort.Text.Trim() != "" && !levels.Contains(effort.Text.Trim()))
                            throw new Problem(L.T("默认强度必须是支持的强度之一。", "The default effort must be one of the supported levels.",
                                "L’effort par défaut doit correspondre à l’un des niveaux pris en charge."));
                        next["efforts"] = levels; next["vision"] = On(vision); next["fast"] = On(fast); next["hidden"] = On(hidden);
                        models[models.IndexOf(model)] = next; cancel(); Redraw();
                    } catch (Problem e) { Report(e.Message, Bad); }
                };
                detail.Children.Add(Space(Box(Stack(Labelled(L.T("编辑模型", "Edit model", "Modifier le modèle"), Id(model)),
                    Space(Field(L.T("显示名称", "Display name", "Nom affiché"), label), 0, 12),
                    Space(Pair(Field(contextLabel, context), Field(outputLabel, max)), 0, 10),
                    Space(Pair(Field(L.T("推理强度 · 逗号分隔", "Reasoning effort levels · Comma-separated",
                        "Niveaux d’effort de raisonnement séparés par des virgules"), efforts),
                        Field(L.T("默认强度", "Default effort", "Effort par défaut"), effort)), 0, 10),
                    Space(Actions(vision, fast, hidden), 0, 12), Space(Actions(Btn(L.T("应用", "Apply", "Appliquer"), apply, "check"),
                        Btn(L.T("取消编辑", "Cancel edit", "Annuler les modifications"), cancel)), 0, 10)), "#1D1D1D", 10, 14), 0, 12));
                detail.BringIntoView(); label.Focus();
            }
            void Fetch() {
                ui.Run(L.T("正在从服务拉取模型…", "Fetching models from the provider…", "Récupération des modèles auprès du fournisseur…"), async delegate {
                    var data = Connection(false); if (editing) data["providerId"] = id;
                    var ms = J.A(await ui.api.Send("POST", ToolsPath + "models", data));
                    if (!ui.Current(page)) return;
                    fetched.Children.Clear(); hasPendingModels = null;
                    var seen = new HashSet<string>(models.Select(m => Expand(Id(m))));
                    string entered = J.S(data, "apiKey");
                    var available = ms.Where(m => Id(m).Length != 0 && seen.Add(Id(m)) && !Address.Sensitive(Id(m)) &&
                        !Address.Sensitive(J.S(m, "name")) && (entered.Length < 4 || (!Id(m).Contains(entered) && !J.S(m, "name").Contains(entered)))).ToArray();
                    if (available.Length == 0) {
                        Report(ms.Length == 0
                            ? L.T("未返回模型，请尝试手动填写 ID。", "No models were returned. Try entering a model ID manually.",
                                "Le fournisseur n’a renvoyé aucun modèle. Essayez de saisir un identifiant manuellement.")
                            : L.T("拉取成功，返回的模型均已在列表中。", "All models fetched are already in the list.",
                                "Tous les modèles récupérés figurent déjà dans la liste."), Muted); return;
                    }
                    Show(result, false);
                    var selected = new HashSet<object>();
                    hasPendingModels = () => selected.Count > 0;
                    var apply = Btn(L.T("添加所选", "Add selected", "Ajouter la sélection"), delegate {
                        if (selected.Count == 0) return;
                        var known = new HashSet<string>(models.Select(m => Expand(Id(m))));
                        var add = available.Where(m => selected.Contains(m) && known.Add(Id(m))).ToArray();
                        models.InsertRange(0, add); fetched.Children.Clear(); hasPendingModels = null;
                        Redraw(); catalog.Reset(); if (add.Length == 1) FillDefault(Id(add[0]));
                        Report(L.F("已加入 {0} 个模型，保存后生效。", "Models added: {0}. Save to apply the changes.",
                            "Modèles ajoutés : {0}. Enregistrez pour appliquer les modifications.", add.Length), Good);
                    }, "plus", true);
                    Action count = delegate {
                        string caption = L.F("添加所选 ({0})", "Add selected ({0})", "Ajouter la sélection ({0})", selected.Count);
                        apply.Content = caption; AutomationProperties.SetName(apply, caption); apply.IsEnabled = selected.Count > 0;
                    };
                    count();
                    var rows = new Rows(() => available, m => Id(m) + " " + J.S(m, "name"), m => {
                        var check = Toggle(Id(m), selected.Contains(m));
                        check.Click += delegate { if (On(check)) selected.Add(m); else selected.Remove(m); count(); };
                        return Space(check, 0, 5, 0, 5);
                    }, L.T("筛选拉取到的模型", "Filter fetched models", "Filtrer les modèles récupérés"),
                        L.T("没有可添加的模型", "No models to add", "Aucun modèle à ajouter"), 8);
                    var toggleAll = Btn(L.T("全部 / 清空", "Select all / Clear all", "Tout cocher / Tout décocher"), delegate {
                        if (selected.Count == available.Length) selected.Clear(); else selected.UnionWith(available); rows.Draw(); count();
                    });
                    fetched.Children.Add(Space(Box(Stack(Labelled(
                        L.F("可添加 {0} 个模型", "Models available to add: {0}", "Modèles à ajouter : {0}", available.Length),
                        L.T("勾选后加入当前列表，不会覆盖已有模型。", "Select models to add to the list. Existing models won’t be overwritten.",
                            "Cochez les modèles à ajouter à la liste. Les modèles existants ne seront pas remplacés.")),
                        Space(rows.View, 0, 12), Space(Actions(apply, toggleAll, Btn(L.T("取消", "Cancel", "Annuler"), delegate {
                            fetched.Children.Clear(); hasPendingModels = null;
                        })), 0, 12)), "#1D1D1D", 10, 14), 0, 10));
                    fetched.BringIntoView();
                }, false, L.T("未能拉取模型。请检查协议、密钥和模型列表 URL，也可以手动添加模型 ID。",
                    "Could not fetch models. Check the protocol, API key and model list URL, or add a model ID manually.",
                    "Impossible de récupérer les modèles. Vérifiez le protocole, la clé API et l’URL de la liste des modèles, ou ajoutez un identifiant manuellement."));
            }
            string Selected() {
                string value = Value(preferred);
                return Expand(value.Length > 0 ? value : Id(models.FirstOrDefault(x => !J.B(x, "hidden"))));
            }
            void Verify() {
                ui.Run(L.T("正在验证首选模型…", "Verifying preferred model…", "Vérification du modèle préféré…"), async delegate {
                    if (hasPendingModels != null && hasPendingModels())
                        throw new Problem(L.T("请先点击“添加所选”，再验证模型。", "Click “Add selected” before verifying the model.",
                            "Cliquez sur « Ajouter la sélection » avant de vérifier le modèle."));
                    AddManual(); var data = Connection(false); var model = Selected();
                    if (model == "") throw new Problem(L.T("请先添加或拉取一个模型。", "Add or fetch a model first.", "Ajoutez ou récupérez d’abord un modèle."));
                    var report = await ui.Check(id, managed ? null : data, model);
                    if (ui.Current(page)) Report(report.Describe(), report.Color);
                }, false, L.T("验证失败，请检查协议、接口地址、认证方式和模型 ID。",
                    "Verification failed. Check the protocol, endpoint, authentication method and model ID.",
                    "Échec de la vérification. Vérifiez le protocole, le point d’accès, le mode d’authentification et l’identifiant du modèle."));
            }
            void Save() {
                ui.Run(L.T("正在保存服务…", "Saving provider…", "Enregistrement du fournisseur…"), async delegate {
                    if (name.Text.Trim() == "") throw new Problem(L.T("请填写服务名称。", "Enter a provider name.", "Saisissez le nom du fournisseur."));
                    if (editingModel) throw new Problem(L.T("请先应用或取消模型编辑。", "Apply or cancel the model edits first.",
                        "Appliquez ou annulez d’abord les modifications du modèle."));
                    if (hasPendingModels != null && hasPendingModels())
                        throw new Problem(L.T("请先点击“添加所选”或取消拉取结果，再保存服务。",
                            "Click “Add selected” or cancel the selection before saving the provider.",
                            "Cliquez sur « Ajouter la sélection » ou annulez la sélection avant d’enregistrer le fournisseur."));
                    AddManual(); Map data = Connection(true);
                    string selected = Selected();
                    if (!native && models.Count == 0)
                        throw new Problem(L.T("请为客户端保留至少一个模型，或添加 default 使用其默认模型。",
                            "Keep at least one model for this client, or add “default” to use its default model.",
                            "Gardez au moins un modèle pour ce client ou ajoutez « default » pour utiliser son modèle par défaut."));
                    if (On(setDefault) && (!On(enabled) || selected == "" || J.B(original, "dormant")))
                        throw new Problem(L.T("请先启用服务并选择可用的模型，或取消设为默认。",
                            "Enable the provider and select an available model, or uncheck the option to use it by default.",
                            "Activez le fournisseur et choisissez un modèle disponible, ou décochez l’option d’utilisation par défaut."));
                    data["name"] = name.Text.Trim(); data["notes"] = notes.Text.Trim(); data["enabled"] = On(enabled);
                    data["defaultModel"] = Value(preferred) == "" ? null : Expand(Value(preferred));
                    if (!managed) {
                        data["models"] = models.ToArray();
                        if (!editing) { data["type"] = native ? Value(format) : type; if (Id(preset) != "") data["presetId"] = Id(preset); }
                        if (acp) {
                            if (command.Text.Trim().Length == 0) throw new Problem(L.T("请填写 ACP 客户端启动命令。",
                                "Enter the launch command for the ACP client.", "Saisissez la commande de lancement du client ACP."));
                            data["acp"] = new { agent = agent, command = command.Text.Trim(), args = arguments.Read(), env = env.Read() };
                        }
                    }
                    object saved = await ui.api.Send(editing ? "PATCH" : "POST", editing ? ProviderUrl(original) : ProviderPath, data);
                    await ui.ProviderSaved(original, saved, editing ? L.T("服务已更新", "Provider updated", "Fournisseur mis à jour")
                        : L.T("服务已添加", "Provider added", "Fournisseur ajouté"), On(setDefault) ? selected : null);
                }, true, L.T("保存失败，请检查必填项、预设参数、请求头和代理地址。",
                    "Could not save the provider. Check the required fields, preset parameters, headers and proxy URL.",
                    "Impossible d’enregistrer le fournisseur. Vérifiez les champs obligatoires, les paramètres du préréglage, les en-têtes et l’adresse du proxy."));
            }
        }
        void ImportProviders() {
            Begin(Section.Models, L.T("导入模型服务", "Import providers", "Importer des fournisseurs"),
                L.T("只导入可信来源。已配置的密钥由本机服务处理，不在界面中展示。",
                    "Only import from trusted sources. The local service handles saved keys without displaying them here.",
                    "N’importez que des données de sources fiables. Le service local traite les clés enregistrées sans les afficher ici."), ShowModels);
            var link = Secret(L.T("CC Switch 分享链接", "CC Switch share link", "Lien de partage CC Switch"));
            var preview = new StackPanel(); int page = version;
            link.PasswordChanged += delegate { preview.Children.Clear(); };
            body.Children.Add(Heading(L.T("从分享链接导入", "Import from a share link", "Importer à partir d’un lien de partage")));
            var previewButton = Btn(L.T("预览", "Preview", "Aperçu"), () => Run(L.T("正在解析链接…", "Parsing link…", "Analyse du lien…"), async delegate {
                string raw = link.Password.Trim();
                if (raw.Length == 0) throw new Problem(L.T("请先粘贴分享链接。", "Paste a share link first.", "Collez d’abord un lien de partage."));
                var response = await api.Send("POST", ToolsPath + "deeplink/parse", new { url = raw });
                if (!Current(page)) return;
                preview.Children.Clear();
                var info = Details(Protocol(J.S(response, "type")), Host(J.S(response, "baseUrl")),
                    J.B(response, "hasKey") ? L.T("含密钥", "Includes API key", "Clé API incluse") : L.T("无密钥", "No API key", "Pas de clé API"));
                var import = Btn(L.T("确认导入", "Confirm import", "Confirmer l’importation"), () => Write("POST", ToolsPath + "deeplink/import",
                    new { url = raw }, L.T("模型服务已导入", "Provider imported", "Fournisseur importé")), null, true);
                import.IsEnabled = J.B(response, "hasKey") && Host(J.S(response, "baseUrl")) != "";
                preview.Children.Add(Space(ProviderSplit(Labelled(J.S(response, "name"), info), import, 360, 440), 0, 12));
                if (!import.IsEnabled) preview.Children.Add(Text(L.T("此链接缺少密钥或地址，请改用手动接入。",
                    "This link is missing an API key or endpoint. Add the provider manually instead.",
                    "Il manque la clé API ou l’adresse dans ce lien. Ajoutez le fournisseur manuellement."), 12, Bad));
                else if (J.A(response, "warnings").Length > 0) preview.Children.Add(Text(L.T("此链接的部分设置无法识别，导入后请检查连接。",
                    "Some settings in the link weren’t recognized. Check the connection after importing.",
                    "Certains réglages du lien n’ont pas été reconnus. Vérifiez la connexion après l’importation."), 12, Accent));
                Motion.Stagger(preview.Children.OfType<FrameworkElement>(), Motion.Item, 24, 12);
            }, false, L.T("无法解析分享链接，请检查格式和内容。", "Could not parse the share link. Check its format and contents.",
                "Impossible d’analyser le lien de partage. Vérifiez son format et son contenu.")), "link");
            var linkInput = Prompt(link, L.T("粘贴 ccswitch:// 链接", "Paste a ccswitch:// link", "Collez un lien ccswitch://"));
            body.Children.Add(Card(ProviderSplit(linkInput, previewButton, 300, 355), preview));
            body.Children.Add(Heading(L.T("从本机 CC Switch 导入", "Import from CC Switch on this computer", "Importer depuis CC Switch sur cet ordinateur")));
            var holder = new StackPanel(); body.Children.Add(holder);
            var scan = Btn(L.T("查找配置", "Find profiles", "Rechercher des profils"), () => Run(
                L.T("正在查找 CC Switch 配置…", "Looking for CC Switch profiles…", "Recherche de profils CC Switch…"), async delegate {
                var result = await api.Get(ProviderPath + "/import");
                if (!Current(page)) return;
                var candidates = J.A(result, "candidates");
                if (candidates.Length == 0) throw new Problem(J.B(result, "found")
                    ? L.T("没有可导入的配置。", "No profiles to import.", "Aucun profil à importer.")
                    : L.T("未找到本机 CC Switch 配置。", "No CC Switch profiles found on this computer.", "Aucun profil CC Switch trouvé sur cet ordinateur."));
                holder.Children.Clear();
                ImportChoices(holder, candidates, false);
                Motion.Stagger(holder.Children.OfType<FrameworkElement>(), Motion.Item, 24, 12);
            }), "search");
            holder.Children.Add(Card(ProviderSplit(Labelled(L.T("查找已有服务", "Find existing providers", "Rechercher des fournisseurs existants"),
                L.T("预览后选择需要导入的配置。", "Review the profiles and select which ones to import.", "Consultez les profils et choisissez ceux à importer.")), scan, 360, 495)));
        }
        void ImportChoices(StackPanel holder, object[] candidates, bool mcp) {
            var selected = new HashSet<string>();
            var submit = Btn(L.T("导入所选", "Import selected", "Importer la sélection"), delegate {
                Action import = () => Run(L.T("正在导入…", "Importing…", "Importation…"), async delegate {
                    object result = await api.Send("POST", mcp ? "/api/mcp/import" : ProviderPath + "/import", new { keys = selected.ToArray() });
                    int failed = J.A(result, "failed").Length, count = (mcp ? J.A(result, "servers") : J.A(result)).Length;
                    await Saved(failed > 0
                        ? L.F("已导入 {0} 项，失败 {1} 项", "Imported: {0} · Failed: {1}", "Éléments importés : {0} · Échecs : {1}", count, failed)
                        : L.F("已导入 {0} 项", "Imported: {0}", "Éléments importés : {0}", count), null, !mcp);
                }, true);
                if (mcp) Confirm(L.T("导入选中的服务？", "Import the selected servers?", "Importer les serveurs sélectionnés ?"),
                    L.T("启用的服务可能在本机启动命令或建立网络连接。请确认配置来自可信来源。",
                        "Enabled servers may run local commands or open network connections. Make sure the configurations come from a trusted source.",
                        "Les serveurs activés peuvent exécuter des commandes locales ou établir des connexions réseau. Vérifiez que les configurations proviennent d’une source fiable."),
                    L.T("导入", "Import", "Importer"), import);
                else import();
            }, null, true);
            Action countSelected = delegate {
                string caption = L.F("导入所选 ({0})", "Import selected ({0})", "Importer la sélection ({0})", selected.Count);
                submit.Content = caption; AutomationProperties.SetName(submit, caption); submit.IsEnabled = selected.Count > 0;
            };
            countSelected();
            var rows = new Rows(() => candidates, item => Details(J.S(item, "name"), J.S(item, "sourceLabel"), J.S(item, "app")), item => {
                string key = J.S(item, "key"); bool exists = J.B(item, "exists");
                var toggle = Toggle(J.S(item, "name"), selected.Contains(key));
                toggle.IsEnabled = mcp || !exists || J.B(item, "differs");
                toggle.Click += delegate { if (On(toggle)) selected.Add(key); else selected.Remove(key); countSelected(); };
                string detail = Details(mcp ? J.S(item, "sourceLabel") : J.S(item, "app"), Protocol(J.S(item, "type")),
                    mcp ? "" : Host(J.S(item, "baseUrl")), !exists ? ""
                        : mcp ? L.T("同名，将另存", "Name already in use. Will be saved separately.", "Nom déjà utilisé. Le serveur sera enregistré séparément.")
                        : J.B(item, "differs") ? L.T("将更新", "Will be updated", "Sera mis à jour") : L.T("已存在", "Already exists", "Existe déjà"));
                return Space(Stack(toggle, Space(Text(detail, 12, Muted), 39, 2)), 0, 5, 0, 7);
            }, L.T("按名称或来源筛选", "Filter by name or source", "Filtrer par nom ou par source"),
                L.T("没有找到可导入的配置。", "No configurations found to import.", "Aucune configuration à importer."));
            holder.Children.Add(Card(rows.View, Rule(), Actions(submit)));
        }
    }
}
