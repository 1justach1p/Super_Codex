using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Linq;
using System.Text.RegularExpressions;
using System.Threading.Tasks;
using System.Windows;
using System.Windows.Controls;
using Map = System.Collections.Generic.Dictionary<string, object>;

namespace SuperCodex {
    internal sealed partial class SettingsPanel {
        const string McpPath = "/api/mcp", AccountsPath = "/api/provider-accounts", EnginesPath = "/api/engines";
        static string McpUrl(object server) { return McpPath + "/" + J.Q(J.S(server, "name")); }
        static string Transport(string kind) { return kind == "stdio" ? L.T("本机命令", "Local command", "Commande locale") : kind == "sse" ? "SSE" : "HTTP"; }
        static string EnabledLabel(bool on) { return on ? L.T("已启用", "Enabled", "Activé") : L.T("已停用", "Disabled", "Désactivé"); }
        // PUT is a replacement, not a patch. Keep the masked settings and disabled tools,
        // never copy transient fields such as error messages, state or the cached tool list.
        static Map McpConfig(object server) {
            var result = new Map();
            foreach (string k in new[] { "name", "type", "enabled", "command", "args", "cwd", "url", "env", "headers", "disabledTools", "timeoutSecs", "source" }) {
                object v = J.Get(server, k); if (v != null) result[k] = v;
            }
            return result;
        }
        void ShowMcp() {
            var holder = new StackPanel(); object[] servers = null;
            var add = Btn(L.T("添加服务", "Add server", "Ajouter un serveur"), () => McpForm(null, servers), "plus", true);
            add.IsEnabled = false;
            Begin(Section.Mcp, SectionTitle(Section.Mcp), L.T("为内置引擎连接本机或远程工具。只添加你信任的服务。",
                "Connect local or remote tools to the built-in engine. Only add servers you trust.",
                "Connectez des outils locaux ou distants au moteur intégré. N’ajoutez que des serveurs de confiance."), null,
                IconButton("refresh", L.T("刷新 MCP 状态", "Refresh MCP status", "Actualiser l’état des serveurs MCP"), ShowMcp),
                Btn(L.T("发现与导入", "Discover and import", "Détecter et importer"), DiscoverMcp), add);
            body.Children.Add(Space(holder, 0, 20));
            holder.Children.Add(Waiting(L.T("正在读取 MCP 配置…", "Loading MCP configuration…", "Chargement de la configuration MCP…")));
            LoadMcp(version, holder, list => { servers = list; add.IsEnabled = true; });
        }
        async void LoadMcp(int page, StackPanel holder, Action<object[]> loaded) {
            try {
                string last = null;
                for (int poll = 0; poll <= 30; poll++) {
                    if (poll > 0) await Task.Delay(1800);
                    if (!Current(page) || busy) return;
                    var list = J.A(await api.Get(McpPath));
                    if (!Current(page) || busy) return;
                    if (dialog != null) continue;
                    // A server can remain idle until its first use. Do not rebuild its
                    // controls (and steal focus) on every poll while nothing has changed.
                    string signature = J.Json(list.Select(x => new { name = J.S(x, "name"), enabled = J.B(x, "enabled"),
                        status = J.S(x, "state"), tools = J.A(x, "tools").Length, disabled = Strings(x, "disabledTools") }).ToArray());
                    if (signature == last) continue;
                    bool first = last == null;
                    last = signature; loaded(list); holder.Children.Clear();
                    if (list.Length == 0) {
                        holder.Children.Add(Card(Identity(L.T("尚未添加 MCP 服务", "No MCP servers yet", "Aucun serveur MCP"),
                            L.T("支持 stdio、Streamable HTTP 和 SSE，也可发现其他客户端中的配置。",
                                "Use stdio, Streamable HTTP or SSE, or discover configurations from other clients.",
                                "Utilisez stdio, Streamable HTTP ou SSE, ou recherchez les configurations d’autres clients."), "code")));
                        if (first) Land(holder);
                        return;
                    }
                    int ready = list.Count(x => J.S(x, "state") == "ready");
                    int tools = list.Where(x => J.S(x, "state") == "ready").Sum(x => J.A(x, "tools").Count(t => J.B(t, "enabled")));
                    holder.Children.Add(Space(Text(Details(
                        L.F("{0} / {1} 已连接", "Connected: {0} of {1}", "Connectés : {0} sur {1}", ready, list.Length),
                        L.F("{0} 个可用工具", "Available tools: {0}", "Outils disponibles : {0}", tools)), 13, Muted), 0, 0, 0, 10));
                    foreach (var server in list) holder.Children.Add(McpCard(server, list));
                    if (first) Land(holder);
                    if (!list.Any(x => J.B(x, "enabled") && (J.S(x, "state") == "connecting" || J.S(x, "state") == "idle"))) return;
                }
            } catch {
                if (!Current(page)) return;
                if (holder.Children.Count == 1 && !(holder.Children[0] is Border)) holder.Children.Clear();
                Note(L.T("未能读取 MCP 服务状态，请检查本机服务。", "Couldn’t load MCP server status. Check the local service.",
                    "Impossible de lire l’état des serveurs MCP. Vérifiez le service local."), Bad, ShowMcp);
            }
        }
        FrameworkElement McpCard(object server, object[] list) {
            string name = J.S(server, "name"), type = J.S(server, "type"), path = McpUrl(server), status = J.S(server, "state");
            bool on = J.B(server, "enabled"); int count = J.A(server, "tools").Length;
            string badge = !on ? EnabledLabel(false) : status == "ready" ? L.T("已连接", "Connected", "Connecté")
                : status == "error" ? L.T("连接失败", "Connection failed", "Échec de la connexion")
                : status == "connecting" ? L.T("正在连接…", "Connecting…", "Connexion…")
                : L.T("待连接", "Waiting to connect", "En attente de connexion");
            string color = !on ? Muted : status == "ready" ? Good : status == "error" ? Bad : Accent;
            string meta = Details(Transport(type), Host(J.S(server, "url")), J.S(server, "source"), L.F("{0} 个工具", "Tools: {0}", "Outils : {0}", count));
            var title = Identity(name, meta, type == "stdio" ? "terminal" : "link", badge, color);
            var toggle = Toggle(EnabledLabel(on), on);
            toggle.Click += delegate {
                toggle.IsChecked = on;
                var cfg = McpConfig(server); cfg["enabled"] = !on;
                if (on) SaveMcp("PUT", path, cfg, L.T("MCP 服务已停用", "MCP server disabled", "Serveur MCP désactivé"));
                else Confirm(L.T("启用此服务？", "Enable this server?", "Activer ce serveur ?"), type == "stdio"
                    ? L.T("将使用已保存的配置运行本机程序。请确认命令来源可信。", "The saved configuration will run a local program. Make sure you trust the command.",
                        "La configuration enregistrée va lancer un programme local. Vérifiez que la commande provient d’une source fiable.")
                    : L.T("将连接到已配置的远程服务。", "This will connect to the configured remote server.", "Une connexion sera établie avec le serveur distant configuré."),
                    L.T("启用", "Enable", "Activer"), () => SaveMcp("PUT", path, cfg, L.T("MCP 服务已启用", "MCP server enabled", "Serveur MCP activé")));
            };
            var edit = Btn(L.T("编辑", "Edit", "Modifier"), () => McpForm(server, list), "edit");
            var tools = count > 0 ? Btn(L.T("工具", "Tools", "Outils"), () => McpTools(server), "code") : null;
            var restart = on ? IconButton("refresh", L.T("重新连接并刷新工具", "Reconnect and refresh tools", "Se reconnecter et actualiser les outils"),
                () => SaveMcp("POST", path + "/restart", null, L.T("已请求重新连接", "Reconnection requested", "Reconnexion demandée"))) : null;
            var remove = IconButton("trash", L.T("删除 MCP 服务", "Delete MCP server", "Supprimer le serveur MCP"), () => Confirm(
                L.T("删除此 MCP 服务？", "Delete this MCP server?", "Supprimer ce serveur MCP ?"),
                L.T("将断开连接并移除保存在本机的配置。", "This will disconnect the server and remove its local configuration.",
                    "Le serveur sera déconnecté et sa configuration locale sera supprimée."),
                L.T("删除", "Delete", "Supprimer"), () => SaveMcp("DELETE", path, null, L.T("MCP 服务已删除", "MCP server deleted", "Serveur MCP supprimé"))), Bad);
            return Card(Split(title, Actions(tools, restart, edit, remove, toggle), L.Locale == "zh-CN" ? 580 : 640), status == "error" && on ?
                Space(Text(type == "stdio"
                    ? L.T("请检查程序路径、启动参数和工作目录后重连。", "Check the executable path, arguments and working directory, then reconnect.",
                        "Vérifiez le chemin du programme, les arguments et le dossier de travail, puis reconnectez-vous.")
                    : L.T("请检查地址、认证请求头和网络后重连。", "Check the URL, authentication headers and network, then reconnect.",
                        "Vérifiez l’URL, les en-têtes d’authentification et le réseau, puis reconnectez-vous."), 12, Bad), 49, 8) : null);
        }
        void SaveMcp(string method, string path, object cfg, string text, bool create = false) {
            Run(L.T("正在更新 MCP 服务…", "Updating MCP server…", "Mise à jour du serveur MCP…"), async delegate {
                if (create && J.A(await api.Get(McpPath)).Any(s => J.S(s, "name") == J.S(cfg, "name")))
                    throw new Problem(L.T("另一端已添加同名 MCP 服务，请更换名称。", "Another client has added an MCP server with this name. Choose a different name.",
                        "Un autre client a ajouté un serveur MCP portant ce nom. Choisissez un autre nom."));
                await api.Send(method, path, cfg); await Saved(text, ShowMcp, false);
            }, true, L.T("更新失败，请检查 MCP 配置和隐藏参数后重试。", "Update failed. Check the MCP configuration and hidden arguments, then try again.",
                "Échec de la mise à jour. Vérifiez la configuration MCP et les arguments masqués, puis réessayez."));
        }
        void McpTools(object server) {
            Begin(Section.Mcp, L.T("管理工具", "Manage tools", "Gérer les outils"),
                L.F("{0}  /  仅开启需要的工具。", "{0}  /  Enable only the tools you need.", "{0}  /  N’activez que les outils nécessaires.", J.S(server, "name")), ShowMcp);
            var tools = J.A(server, "tools"); var off = new HashSet<string>(Strings(server, "disabledTools"));
            foreach (var tool in tools) if (!J.B(tool, "enabled", true)) off.Add(J.S(tool, "name"));
            var list = new Rows(() => tools, t => Details(J.S(t, "name"), J.S(t, "title")), t => {
                string name = J.S(t, "name"); var enabled = Toggle(name, !off.Contains(name));
                enabled.Click += delegate { if (On(enabled)) off.Remove(name); else off.Add(name); };
                string sub = Details(J.S(t, "title"), J.B(t, "readOnly") ? L.T("只读", "Read-only", "Lecture seule") : "");
                return Card(enabled, sub.Length == 0 ? null : Space(Text(sub, 12, Muted), 39, 4));
            }, L.T("搜索工具", "Search tools", "Rechercher des outils"), L.T("未发现工具。", "No tools found.", "Aucun outil trouvé."), 15);
            Action<bool> all = delegate(bool on) {
                foreach (var tool in tools) { string name = J.S(tool, "name"); if (on) off.Remove(name); else off.Add(name); }
                list.Draw(); MarkDirty();
            };
            body.Children.Add(Space(Actions(Btn(L.T("全部启用", "Enable all", "Tout activer"), () => all(true)),
                Btn(L.T("全部停用", "Disable all", "Tout désactiver"), () => all(false))), 0, 12, 0, 10));
            body.Children.Add(list.View);
            Footer(L.T("保存工具", "Save tools", "Enregistrer les outils"), delegate {
                var cfg = McpConfig(server); cfg["disabledTools"] = off.ToArray();
                SaveMcp("PUT", McpUrl(server), cfg, L.T("工具设置已保存", "Tool settings saved", "Paramètres des outils enregistrés"));
            }, ShowMcp);
        }
        void McpForm(object server, object[] servers) {
            bool edit = server != null;
            Begin(Section.Mcp, edit ? L.T("编辑 MCP 服务", "Edit MCP server", "Modifier le serveur MCP") : L.T("添加 MCP 服务", "Add MCP server", "Ajouter un serveur MCP"),
                L.T("本机服务通过标准输入输出通信。远程服务支持 HTTP 与 SSE。",
                    "Local servers use standard input and output. Remote servers support HTTP and SSE.",
                    "Les serveurs locaux utilisent l’entrée et la sortie standard. Les serveurs distants prennent en charge HTTP et SSE."), ShowMcp);
            var name = U.Input(J.S(server, "name")); name.IsReadOnly = edit;
            var type = Select(J.S(server, "type"), "stdio", L.T("stdio · 本机命令", "stdio · Local command", "stdio · Commande locale"), "http", "Streamable HTTP", "sse", "SSE");
            var enable = Toggle(L.T("保存后启用", "Enable after saving", "Activer après l’enregistrement"), J.B(server, "enabled", true));
            var timeout = U.Input(J.N(server, "timeoutSecs", 120).ToString());
            var cmd = U.Input(J.S(server, "command")); var cwd = U.Input(J.S(server, "cwd"));
            var args = new Arguments(this, Strings(server, "args"));
            var env = new SecretPairs(this, J.Get(server, "env"), false); var headers = new SecretPairs(this, J.Get(server, "headers"), true);
            var url = new Address(J.S(server, "url"), "https://example.com/mcp");
            string nameRule = L.T("名称仅限 1–48 位英文字母、数字、下划线或连字符。",
                "Use 1–48 characters: A–Z, a–z, digits, underscores or hyphens.",
                "Utilisez 1 à 48 caractères : A–Z, a–z, chiffres, tirets bas ou traits d’union.");
            body.Children.Add(Heading(L.T("连接方式", "Connection", "Connexion")));
            body.Children.Add(Card(Pair(Field(L.T("服务名称", "Server name", "Nom du serveur"), name,
                edit ? L.T("服务名称不能修改。", "The server name can’t be changed.", "Le nom du serveur ne peut pas être modifié.") : nameRule),
                Field(L.T("传输协议", "Transport", "Protocole de transport"), type))));
            var local = Card(Field(L.T("启动命令", "Command", "Commande de lancement"),
                    Prompt(cmd, L.T("可执行文件名或路径，不包含参数", "Executable name or path without arguments", "Nom ou chemin de l’exécutable sans arguments"))),
                Space(Field(L.T("启动参数", "Arguments", "Arguments de lancement"), args.View,
                    L.T("每项对应一个参数。敏感值请用隐藏参数或环境变量。", "Enter one argument per item. Use hidden arguments or environment variables for sensitive values.",
                        "Saisissez un argument par ligne. Utilisez des arguments masqués ou des variables d’environnement pour les valeurs sensibles.")), 0, 14),
                Space(Field(L.T("工作目录", "Working directory", "Dossier de travail"),
                    Prompt(cwd, L.T("可选，填写绝对路径", "Absolute path (optional)", "Chemin absolu (facultatif)"))), 0, 14), Rule(),
                Field(L.T("环境变量", "Environment variables", "Variables d’environnement"), env.View));
            var remote = Card(Field(L.T("服务地址", "Server URL", "URL du serveur"), url.View,
                L.T("可使用环境变量引用，认证信息建议放在请求头中。", "You can reference environment variables. Use headers for authentication details.",
                    "Vous pouvez référencer des variables d’environnement. Placez les données d’authentification dans les en-têtes.")),
                Rule(), Field(L.T("请求头", "Request headers", "En-têtes de requête"), headers.View));
            Action change = delegate { Show(local, Value(type) == "stdio"); Show(remote, Value(type) != "stdio"); };
            type.SelectionChanged += delegate { change(); }; change();
            body.Children.Add(local); body.Children.Add(remote);
            body.Children.Add(Card(Pair(Field(L.T("调用超时 · 秒", "Timeout (seconds)", "Délai d’attente (secondes)"), timeout), enable)));
            Footer(L.T("保存服务", "Save server", "Enregistrer le serveur"), delegate {
                string key = name.Text.Trim(), kind = Value(type); int secs;
                if (!Regex.IsMatch(key, @"^[A-Za-z0-9_-]{1,48}$")) { Note(nameRule, Bad); return; }
                if (!edit && servers.Any(s => J.S(s, "name") == key)) {
                    Note(L.T("服务名称已存在，请更换名称。", "This server name is already in use. Choose another one.", "Ce nom de serveur est déjà utilisé. Choisissez-en un autre."), Bad); return;
                }
                var cfg = new Map { { "name", key }, { "type", kind }, { "enabled", On(enable) }, { "disabledTools", Strings(server, "disabledTools") } };
                try {
                    secs = Number(timeout, L.T("超时时间", "Timeout", "Délai d’attente"), 5, 3600); cfg["timeoutSecs"] = secs;
                    if (kind == "stdio") {
                        if (cmd.Text.Trim().Length == 0) throw new Problem(L.T("请输入启动命令。", "Enter a command to start the server.", "Saisissez la commande de lancement du serveur."));
                        string[] parameters = args.Read(); Map environment = env.Read();
                        if (edit && cmd.Text.Trim() != J.S(server, "command") && (KeptSecret(environment) || parameters.Any(x => x.Contains("••••••"))))
                            throw new Problem(L.T("启动命令已更改。请重新输入受保护的参数和环境变量，或移除它们。",
                                "The command changed. Re-enter or remove the protected arguments and environment variables.",
                                "La commande a changé. Saisissez à nouveau ou supprimez les arguments et les variables d’environnement protégés."));
                        cfg["command"] = cmd.Text.Trim(); cfg["args"] = parameters; cfg["cwd"] = cwd.Text.Trim(); cfg["env"] = environment;
                    } else {
                        string raw = url.Read();
                        if (raw == "" || (Host(raw) == "" && !Regex.IsMatch(raw, @"[${%]")))
                            throw new Problem(L.T("请填写有效的 HTTP(S) 地址或本机环境变量引用。",
                                "Enter a valid HTTP(S) URL or a reference to a local environment variable.",
                                "Saisissez une URL HTTP(S) valide ou une référence à une variable d’environnement locale."));
                        var values = headers.Read(); string previous = J.S(server, "url");
                        if (edit && raw != previous && (Origin(raw) == "" || Origin(raw) != Origin(previous)) && (KeptSecret(values) || raw.Contains("••••••")))
                            throw new Problem(L.T("服务地址已跨站更改。请重新输入受保护的参数和请求头，或移除它们。",
                                "The server URL now points to a different origin. Re-enter or remove the protected parameters and headers.",
                                "L’URL du serveur pointe vers une autre origine. Saisissez à nouveau ou supprimez les paramètres et en-têtes protégés."));
                        cfg["url"] = raw; cfg["headers"] = values;
                    }
                } catch (Problem ex) { Note(ex.Message, Bad); return; }
                Action save = () => SaveMcp("PUT", McpPath + "/" + J.Q(key), cfg, L.T("MCP 服务已保存", "MCP server saved", "Serveur MCP enregistré"), !edit);
                if (On(enable)) Confirm(L.T("保存并启用 MCP 服务？", "Save and enable this MCP server?", "Enregistrer et activer ce serveur MCP ?"), kind == "stdio"
                    ? L.T("服务将以本机用户权限启动程序，请确认命令及参数可信。",
                        "The server will run a program with your local user permissions. Make sure you trust the command and its arguments.",
                        "Le serveur lancera un programme avec vos droits d’utilisateur local. Vérifiez que la commande et ses arguments sont fiables.")
                    : L.T("将使用配置的请求头连接此服务。请确认地址可信。",
                        "This will connect to the server using the configured headers. Make sure you trust the URL.",
                        "La connexion au serveur utilisera les en-têtes configurés. Vérifiez que l’adresse est fiable."),
                    L.T("保存并启用", "Save and enable", "Enregistrer et activer"), save);
                else save();
            }, ShowMcp);
        }
        void DiscoverMcp() {
            Begin(Section.Mcp, L.T("发现与导入", "Discover and import", "Détecter et importer"),
                L.T("扫描本机客户端和工作区中的 MCP 配置。名称重复时另存，不覆盖原服务。",
                    "Look for MCP configurations in local clients and workspaces. Duplicates are saved under new names without overwriting existing servers.",
                    "Recherchez des configurations MCP dans les clients locaux et les espaces de travail. Les doublons seront renommés sans écraser les serveurs existants."), ShowMcp);
            int page = version;
            Run(L.T("正在查找 MCP 服务…", "Looking for MCP servers…", "Recherche de serveurs MCP…"), async delegate {
                object[] candidates = J.A(await api.Get(McpPath + "/discover"));
                if (Current(page)) { var holder = new StackPanel(); body.Children.Add(Space(holder, 0, 20)); ImportChoices(holder, candidates, true); Land(holder); }
            });
        }

        void ShowAccounts() {
            Begin(Section.Accounts, SectionTitle(Section.Accounts), L.T("在本机授权使用官方服务，也可以使用独立的 API 密钥。账号凭据由本机服务保管。",
                "Authorize official services on this computer or use a separate API key. The local service stores your account credentials.",
                "Autorisez les services officiels sur cet ordinateur ou utilisez une clé API distincte. Le service local conserve vos identifiants."), null,
                Btn(L.T("刷新", "Refresh", "Actualiser"), ShowAccounts, "refresh"));
            int page = version;
            Run(L.T("正在读取账号状态…", "Loading account status…", "Chargement de l’état des comptes…"), async delegate {
                var data = await api.Get(AccountsPath);
                if (!Current(page)) return;
                int shown = body.Children.Count;
                bool local = J.B(data, "local"); object[] channels = J.A(data, "channels");
                if (!local) body.Children.Add(Space(Text(L.T("请从服务所在的电脑连接或管理官方账号。",
                    "Connect or manage official accounts on the computer running the service.",
                    "Connectez ou gérez vos comptes officiels sur l’ordinateur qui héberge le service."), 13, Accent), 0, 16));
                body.Children.Add(Heading(L.T("浏览器授权", "Browser authorization", "Autorisation dans le navigateur")));
                foreach (var channel in channels.Where(c => J.S(c, "mode") == "oauth")) {
                    string vendor = Id(channel); var links = J.A(channel, "connections");
                    string info = vendor == "chatgpt" ? L.T("使用 ChatGPT 方案", "Use your ChatGPT plan", "Utilisez votre forfait ChatGPT")
                        : vendor == "gemini" ? L.T("使用 Google Cloud 项目与桌面 OAuth 客户端", "Use a Google Cloud project and a desktop OAuth client", "Utilisez un projet Google Cloud et un client OAuth pour ordinateur")
                        : L.T("使用 Claude Console 计费", "Billed through Claude Console", "Facturation via Claude Console");
                    var add = Btn(links.Length > 0 ? L.T("添加账号", "Add account", "Ajouter un compte") : L.T("连接账号", "Connect account", "Connecter un compte"),
                        () => ConnectAccount(vendor, ""), "link"); add.IsEnabled = local;
                    var items = Stack(Split(Identity(J.S(channel, "name"), info, "link"), add, L.Locale == "zh-CN" ? 410 : 490));
                    foreach (var account in links) {
                        string providerId = J.S(account, "providerId"), stateName = J.S(account, "status");
                        string status = stateName == "connected" ? L.T("已连接", "Connected", "Connecté")
                            : stateName == "expired" ? L.T("授权已过期", "Authorization expired", "Autorisation expirée")
                            : stateName == "consent-required" ? L.T("需要重新授权", "Reauthorization required", "Nouvelle autorisation requise")
                            : L.T("已退出", "Signed out", "Déconnecté");
                        var renew = Btn(L.T("重新授权", "Reauthorize", "Réautoriser"), () => ConnectAccount(vendor, providerId));
                        var disconnect = Btn(L.T("断开", "Disconnect", "Déconnecter"), () => Confirm(
                            L.T("断开官方账号？", "Disconnect this official account?", "Déconnecter ce compte officiel ?"),
                            L.T("将从本机移除授权凭据，相关模型在重新登录前不可用。",
                                "This will remove the credentials from this computer. Associated models won’t be available until you sign in again.",
                                "Les identifiants seront supprimés de cet ordinateur. Les modèles associés resteront indisponibles jusqu’à votre prochaine connexion."),
                            L.T("断开连接", "Disconnect", "Déconnecter"), delegate {
                                Run(L.T("正在断开连接…", "Disconnecting…", "Déconnexion…"), async delegate {
                                    var result = await api.Send("DELETE", AccountsPath + "/" + J.Q(providerId));
                                    await Saved(J.B(result, "remoteRevoked") ? L.T("已断开账号", "Account disconnected", "Compte déconnecté")
                                        : L.T("本机已断开，请在官方账号中检查远程授权。", "Disconnected locally. Check remote access in your official account.",
                                            "Compte déconnecté sur cet ordinateur. Vérifiez les autorisations à distance dans votre compte officiel."));
                                }, true);
                            }));
                        var tools = Actions(renew, stateName == "signed-out" ? null : disconnect); tools.IsEnabled = local;
                        items.Children.Add(Rule()); items.Children.Add(Split(Labelled(J.S(account, "label"), Details(status, J.S(account, "email"))), tools));
                    }
                    body.Children.Add(Card(items));
                }
                var keys = new WrapPanel();
                foreach (var channel in channels) {
                    var ids = Strings(channel, "presetIds"); if (ids.Length == 0) continue;
                    string label = J.S(channel, "name");
                    var button = Btn(label, () => AccountPreset(ids, label), "plus"); button.Background = U.Brush(Surface);
                    keys.Children.Add(Space(button, 0, 0, 8, 8));
                }
                if (keys.Children.Count != 0) { body.Children.Add(Heading(L.T("使用 API 密钥", "Use an API key", "Utiliser une clé API"))); body.Children.Add(keys); }
                Land(body, shown);
            }, false, L.T("无法读取账号状态，请稍后刷新。", "Couldn’t load account status. Refresh later.", "Impossible de lire l’état des comptes. Actualisez la page plus tard."));
        }
        void AccountPreset(string[] ids, string label) {
            int page = version;
            Run(L.T("正在加载预设…", "Loading presets…", "Chargement des préréglages…"), async delegate {
                var list = (await Presets()).Where(p => ids.Contains(Id(p))).ToList();
                if (!Current(page)) return;
                if (list.Count == 0) throw new Problem(L.T("未找到相应预设，可在模型服务中手动添加。",
                    "No matching preset found. Add the provider manually under Providers.",
                    "Aucun préréglage correspondant. Ajoutez le fournisseur manuellement dans la rubrique Fournisseurs."));
                if (list.Count == 1) { EditProvider(null, list[0]); return; }
                Begin(Section.Accounts, label, L.T("选择接入协议或区域。", "Choose a protocol or region.", "Choisissez un protocole ou une région."), ShowAccounts);
                body.Children.Add(Heading(L.T("可用预设", "Available presets", "Préréglages disponibles")));
                foreach (var pr in list) body.Children.Add(Card(Split(Identity(J.S(pr, "name"), Details(Protocol(J.S(pr, "type")), Host(J.S(pr, "baseUrl"))), "box"),
                    Btn(L.T("选择", "Select", "Sélectionner"), () => EditProvider(null, pr), "right"), 360)));
            });
        }
        void ConnectAccount(string vendor, string providerId) {
            var input = new Map { { "vendor", vendor } }; if (providerId != "") input["providerId"] = providerId;
            if (vendor != "gemini" || providerId != "") { StartAuthorization(input); return; }
            Begin(Section.Accounts, L.T("连接 Google Cloud", "Connect to Google Cloud", "Se connecter à Google Cloud"),
                L.T("使用桌面应用的 OAuth 凭据，以及已启用 Gemini API 的项目。",
                    "Use OAuth credentials for a desktop app and a project with the Gemini API enabled.",
                    "Utilisez les identifiants OAuth d’une application de bureau et un projet pour lequel l’API Gemini est activée."), ShowAccounts);
            string secretLabel = L.T("客户端密钥", "Client secret", "Secret du client");
            var client = U.Input(); var secret = Secret(secretLabel); var project = U.Input();
            body.Children.Add(Heading(L.T("Google OAuth 授权", "Google OAuth", "Autorisation OAuth Google")));
            body.Children.Add(Card(Field(L.T("客户端 ID", "Client ID", "ID client"), client), Space(Field(secretLabel, secret), 0, 14),
                Space(Field(L.T("项目 ID 或编号", "Project ID or number", "ID ou numéro du projet"), project), 0, 14)));
            Footer(L.T("继续授权", "Continue authorization", "Poursuivre l’autorisation"), delegate {
                if (client.Text.Trim() == "" || secret.Password.Trim() == "" || project.Text.Trim() == "") {
                    Note(L.T("请填写全部 OAuth 凭据和项目 ID 或编号。", "Enter all OAuth credentials and the project ID or number.",
                        "Saisissez tous les identifiants OAuth ainsi que l’ID ou le numéro du projet."), Bad); return;
                }
                input["google"] = new { clientId = client.Text.Trim(), clientSecret = secret.Password.Trim(), project = project.Text.Trim() };
                StartAuthorization(input);
            }, ShowAccounts);
        }
        void StartAuthorization(Map input) {
            int page = version;
            Run(L.T("正在准备授权…", "Preparing authorization…", "Préparation de l’autorisation…"), async delegate {
                object result = await api.Send("POST", AccountsPath + "/start", input);
                string path = AccountsPath + "/attempt/" + J.Q(Id(result));
                if (!Current(page)) {
                    if (J.S(result, "status") == "pending") CancelAttempt(path);
                    return;
                }
                if (J.S(result, "status") != "pending") { await FinishAuthorization(result); return; }
                string url = J.S(result, "authorizationUrl");
                Begin(Section.Accounts, L.T("等待授权", "Waiting for authorization", "En attente d’autorisation"),
                    L.T("打开系统浏览器完成授权后，本页会自动更新。离开此页会取消本次授权。",
                        "Complete authorization in your default browser. This page will update automatically. Leaving it cancels authorization.",
                        "Terminez l’autorisation dans votre navigateur par défaut. Cette page se mettra à jour automatiquement. Si vous la quittez, la demande sera annulée."), ShowAccounts);
                leaving = () => CancelAttempt(path);
                var waiting = Text(WaitingForBrowser(), 13, Muted);
                body.Children.Add(Heading(L.T("本机授权", "Authorize on this computer", "Autorisation sur cet ordinateur")));
                body.Children.Add(Card(waiting, Space(Actions(
                    Btn(L.T("打开授权页面", "Open authorization page", "Ouvrir la page d’autorisation"), () => OpenSignIn(url), "link", true),
                    Btn(L.T("取消授权", "Cancel authorization", "Annuler l’autorisation"), ShowAccounts)), 0, 14)));
                PollAccount(version, path, waiting);
            }, false, L.T("无法开始授权，请检查本机 OAuth 配置，或等待上次授权结束后重试。",
                "Couldn’t start authorization. Check your local OAuth configuration or wait for the previous attempt to finish before trying again.",
                "Impossible de lancer l’autorisation. Vérifiez la configuration OAuth locale ou attendez la fin de la demande précédente avant de réessayer."));
        }
        static string WaitingForBrowser() {
            return L.T("正在等待浏览器授权…", "Waiting for authorization in the browser…", "En attente de l’autorisation dans le navigateur…");
        }
        async void CancelAttempt(string path) {
            try { await api.Send("DELETE", path); } catch { /* Expired attempts are already closed. */ }
        }
        async void PollAccount(int page, string path, TextBlock waiting) {
            int errors = 0;
            while (Current(page)) {
                await Task.Delay(errors > 0 ? 3000 : 1500);
                if (!Current(page)) return;
                try {
                    var attempt = await api.Get(path); if (!Current(page)) return;
                    errors = 0;
                    if (J.S(attempt, "status") != "pending") {
                        leaving = null; await FinishAuthorization(attempt); return;
                    }
                    waiting.Text = WaitingForBrowser();
                } catch {
                    if (!Current(page)) return;
                    if (++errors >= 4) {
                        Note(L.T("暂时无法确认授权结果。请返回账号列表后刷新。", "Can’t confirm authorization right now. Go back to the account list and refresh it.",
                            "Impossible de confirmer l’autorisation pour le moment. Revenez à la liste des comptes et actualisez-la."), Bad); return;
                    }
                    waiting.Text = L.T("连接中断，正在重试…", "Connection lost. Retrying…", "Connexion interrompue. Nouvelle tentative…");
                }
            }
        }
        async Task FinishAuthorization(object result) {
            bool connected = J.S(result, "status") == "connected";
            await Saved(connected ? (J.S(result, "warning") == "" ? L.T("账号已连接", "Account connected", "Compte connecté")
                : L.T("账号已连接，请检查可用模型。", "Account connected. Check the available models.", "Compte connecté. Vérifiez les modèles disponibles."))
                : L.T("授权未完成，请检查账号权限后重试。", "Authorization incomplete. Check your account permissions and try again.",
                    "Autorisation incomplète. Vérifiez les droits du compte et réessayez."), ShowAccounts);
        }
        void OpenSignIn(string address) {
            Uri target;
            if (!Uri.TryCreate(address, UriKind.Absolute, out target) || target.Scheme != "https" || target.IsLoopback ||
                target.UserInfo.Length > 0 || target.Host.Length == 0 || address.Any(Char.IsControl)) {
                Note(L.T("登录地址不可用，请取消并重新登录。", "Invalid sign-in URL. Cancel and sign in again.",
                    "URL de connexion non valide. Annulez et reconnectez-vous."), Bad); return;
            }
            // Never show the grant parameters; only the host is used for confirmation.
            Confirm(L.T("在系统浏览器中登录？", "Sign in with your default browser?", "Se connecter dans le navigateur par défaut ?"),
                L.F("请核对授权站点：{0}", "Verify the authorization site: {0}", "Vérifiez le site d’autorisation : {0}", target.Authority),
                L.T("打开浏览器", "Open browser", "Ouvrir le navigateur"), delegate {
                    try { Process.Start(new ProcessStartInfo(target.AbsoluteUri) { UseShellExecute = true }); }
                    catch { Note(L.T("系统浏览器未能打开，请检查默认浏览器设置。", "Couldn’t open the browser. Check your default browser settings.",
                        "Impossible d’ouvrir le navigateur. Vérifiez les paramètres du navigateur par défaut."), Bad); }
                });
        }

        void ShowCli() {
            Begin(Section.Cli, SectionTitle(Section.Cli), L.T("仅检测已启用的客户端。主动检测或登录可能会启动相应的本机程序。",
                "Only enabled clients are checked. Running a check or signing in may start the corresponding program on this computer.",
                "Seuls les clients activés sont vérifiés. Une vérification manuelle ou une connexion peut lancer le programme correspondant sur cet ordinateur."), null,
                Btn(L.T("程序路径", "Program paths", "Chemins des programmes"), CliPaths), Btn(L.T("重新检测", "Check again", "Revérifier"), ProbeCli, "refresh"));
            var list = new StackPanel(); body.Children.Add(Heading(L.T("外部客户端", "External clients", "Clients externes"))); body.Children.Add(list);
            var engines = J.A(state, "engines"); RenderCli(list, engines);
            PollEngines(version, list, engines);
        }
        void CliPaths() {
            Begin(Section.Cli, L.T("客户端路径", "Client paths", "Chemins des clients"),
                L.T("留空时由本机服务自动查找。只填写可信的程序路径，不包含命令参数。",
                    "Leave fields blank for automatic detection by the local service. Only enter trusted executable paths, without arguments.",
                    "Laissez les champs vides pour que le service local détecte les programmes. Indiquez uniquement les chemins de programmes de confiance, sans arguments."), ShowCli);
            var codex = J.Get(Prefs, "codex"); var claude = J.Get(Prefs, "claude");
            var home = U.Input(J.S(codex, "home")); var path = U.Input(J.S(codex, "path")); var other = U.Input(J.S(claude, "path"));
            string pathLabel = L.T("程序路径", "Executable path", "Chemin de l’exécutable");
            body.Children.Add(Heading("Codex")); body.Children.Add(Card(Field(pathLabel, path),
                Space(Field(L.T("配置目录 · CODEX_HOME", "Configuration directory · CODEX_HOME", "Dossier de configuration · CODEX_HOME"), home), 0, 12)));
            body.Children.Add(Heading("Claude Code")); body.Children.Add(Card(Field(pathLabel, other)));
            Footer(L.T("保存路径", "Save paths", "Enregistrer les chemins"), () => Write("PATCH", SettingsPath,
                new { codex = new { home = home.Text.Trim(), path = path.Text.Trim() }, claude = new { path = other.Text.Trim() } },
                L.T("路径已保存，请重新检测客户端", "Paths saved. Check the clients again.", "Chemins enregistrés. Vérifiez à nouveau les clients.")), ShowCli);
        }
        static bool PendingEngine(object e) { return J.B(e, "checking") || J.S(J.Get(e, "login"), "state") == "pending"; }
        async void PollEngines(int page, StackPanel list, object[] previous) {
            try {
                for (int i = 0; i < 360; i++) {
                    if (i > 0) await Task.Delay(2400);
                    if (!Current(page) || busy) return;
                    var next = J.A(await api.Get(EnginesPath));
                    if (!Current(page) || busy) return;
                    if (dialog != null) continue;
                    if (previous.Any(PendingEngine) && !next.Any(PendingEngine)) {
                        var updated = await api.Get(Bootstrap);
                        if (!Current(page) || busy) return;
                        state = updated; RenderCli(list, next); changed(); return;
                    }
                    if (J.Json(previous) != J.Json(next)) RenderCli(list, next);
                    if (!next.Any(PendingEngine)) return;
                    previous = next;
                }
            } catch {
                if (Current(page) && !busy) Note(L.T("无法刷新客户端状态，请稍后重试。", "Couldn’t refresh client status. Try again later.",
                    "Impossible d’actualiser l’état des clients. Réessayez plus tard."), Bad, ShowCli);
            }
        }
        void ProbeCli() {
            int page = version;
            Run(L.T("正在检测已启用的客户端…", "Checking enabled clients…", "Vérification des clients activés…"), async delegate {
                await api.Get(EnginesPath + "?refresh=1"); if (Current(page)) await Saved(L.T("检测完成", "Check complete", "Vérification terminée"));
            });
        }
        static string RuntimePreset(string id) {
            switch (id) {
                case "gemini": return "gemini-cli";
                case "kimi": return "kimi-cli";
                case "qwen": return "qwen-code";
                default: return id;
            }
        }
        static string InstallHint(object engine) {
            string hint = J.S(engine, "installHint");
            // Most hints are literal commands. Only the bundled Claude hint adds prose.
            int note = hint.IndexOf(" (", StringComparison.Ordinal);
            if (Id(engine) != "claude-code" || note <= 0) return hint;
            string command = hint.Substring(0, note).TrimEnd();
            return L.F("在 Super Codex 目录中运行 {0}，或在设置中指定现有 claude 可执行文件的路径。",
                "Run {0} in the Super Codex folder, or set the path to an existing claude executable in Settings.",
                "Exécutez {0} dans le dossier Super Codex ou indiquez le chemin d’un exécutable claude existant dans les paramètres.", command);
        }
        void RenderCli(StackPanel list, object[] engines) {
            list.Children.Clear(); var current = Strings(Prefs, "externalRuntimes");
            foreach (var engine in engines) {
                string id = Id(engine), label = J.S(engine, "label", id);
                bool on = current.Contains(id), looking = on && (J.B(engine, "checking") || !J.B(engine, "enabled", true));
                bool installed = on && !looking && J.B(engine, "installed");
                var login = J.Get(engine, "login"); string stage = J.S(login, "state");
                string status = !on ? L.T("未启用", "Not enabled", "Non activé")
                    : looking ? L.T("正在检测…", "Checking…", "Vérification…")
                    : !installed ? L.T("未找到客户端", "Client not found", "Client introuvable")
                    : stage == "signed_in" ? L.T("已登录", "Signed in", "Connecté")
                    : stage == "pending" ? L.T("等待登录", "Waiting for sign-in", "En attente de connexion")
                    : stage == "signed_out" ? L.T("未登录", "Signed out", "Déconnecté")
                    : stage == "error" ? L.T("登录异常", "Sign-in error", "Erreur de connexion")
                    : L.T("已安装 · 登录状态未知", "Installed · Sign-in status unknown", "Installé · État de connexion inconnu");
                var toggle = CliSwitch(id, on);
                string meta = installed ? Details(J.S(engine, "version"), J.S(engine, "path")) : on && !looking ? InstallHint(engine) : "";
                string account = J.S(login, "account");
                string detail = installed && stage == "signed_in" ? Details(status, Address.Sensitive(account) ? "" : account, J.S(login, "plan")) : status;
                var card = Stack(Split(Identity(label, meta, "terminal", detail, !on ? Muted : installed && stage == "signed_in" ? Good : Accent), toggle, 375));
                if (installed) {
                    var buttons = new List<FrameworkElement>();
                    if (stage == "pending") {
                        string url = J.S(login, "authUrl");
                        if (url != "" && J.S(login, "userCode") == "") buttons.Add(Btn(L.T("打开登录页", "Open sign-in page", "Ouvrir la page de connexion"), () => OpenSignIn(url), "link"));
                        else card.Children.Add(Space(Text(L.T("请在客户端中完成登录，或取消后重新发起浏览器登录。",
                            "Finish signing in through the client, or cancel and restart sign-in in your browser.",
                            "Terminez la connexion dans le client ou annulez et relancez-la dans le navigateur."), 12, Muted), 0, 12));
                        buttons.Add(Btn(L.T("取消登录", "Cancel sign-in", "Annuler la connexion"), () => CliAction(id, "login/cancel", null)));
                    } else if (stage == "signed_in") {
                        string signOut = L.T("退出登录", "Sign out", "Se déconnecter");
                        buttons.Add(Btn(signOut, () => Confirm(L.T("退出客户端登录？", "Sign out of this client?", "Se déconnecter de ce client ?"),
                            L.T("此操作会更改该客户端在本机的登录状态。", "This will change the client’s sign-in status on this computer.",
                                "Cette action modifiera l’état de connexion du client sur cet ordinateur."), signOut, () => CliAction(id, "logout", null))));
                    } else buttons.Add(Btn(L.T("登录", "Sign in", "Se connecter"), () => CliAction(id, "login", id == "codex" ? new { method = "chatgpt" } : null), "link"));
                    var provider = Providers.Where(p => id == "codex" || id == "claude-code" ? J.S(p, "type") == id :
                        J.S(p, "type") == "acp" && J.S(J.Get(p, "acp"), "agent") == id).OrderByDescending(Usable).FirstOrDefault();
                    if (provider != null && J.B(provider, "enabled")) buttons.Add(Btn(L.T("管理模型", "Manage models", "Gérer les modèles"), () => EditProvider(provider, null), "box"));
                    else buttons.Add(Btn(L.T("加入模型列表", "Add to model list", "Ajouter à la liste des modèles"), delegate {
                        if (provider != null) Write("PATCH", ProviderUrl(provider), new { enabled = true }, L.T("模型服务已启用", "Model provider enabled", "Fournisseur de modèles activé"));
                        else Write("POST", ProviderPath, new { presetId = RuntimePreset(id) }, L.T("已加入模型列表", "Added to model list", "Ajouté à la liste des modèles"));
                    }, "plus"));
                    card.Children.Add(Space(Actions(buttons.ToArray()), 38, 9));
                }
                list.Children.Add(Card(card));
            }
            list.Children.Add(Card(Split(Identity(L.T("自定义 ACP", "Custom ACP", "ACP personnalisé"),
                L.T("管理手动配置的本机代理程序。", "Manage manually configured local agents.", "Gérez les agents locaux configurés manuellement."),
                "terminal"), CliSwitch("acp", current.Contains("acp")), 375),
                Space(Actions(Btn(L.T("添加 ACP 客户端", "Add ACP client", "Ajouter un client ACP"), () => EditProvider(null, new Map { { "type", "acp" } }), "plus")), 38, 9)));
        }
        CheckBox CliSwitch(string id, bool on) {
            var toggle = Toggle(EnabledLabel(on), on);
            toggle.Click += delegate {
                toggle.IsChecked = on;
                Action change = delegate {
                    Run(L.T("正在更新客户端设置…", "Updating client settings…", "Mise à jour des paramètres du client…"), async delegate {
                        var before = await api.Get(Bootstrap);
                        var values = Strings(J.Get(before, "settings"), "externalRuntimes").Where(x => x != id).ToList();
                        if (!on) values.Add(id);
                        await api.Send("PATCH", SettingsPath, new { externalRuntimes = values.ToArray() });
                        await Saved(on ? L.T("客户端已停用", "Client disabled", "Client désactivé") : L.T("客户端已启用", "Client enabled", "Client activé"));
                    }, true);
                };
                if (on) Confirm(L.T("停用此客户端？", "Disable this client?", "Désactiver ce client ?"),
                    L.T("与此客户端关联的运行进程可能终止，正在进行的对话可能中断。",
                        "This may stop processes associated with this client and interrupt active chats.",
                        "Cette action risque d’arrêter les processus associés à ce client et d’interrompre les conversations en cours."),
                    L.T("停用", "Disable", "Désactiver"), change);
                else change();
            };
            return toggle;
        }
        void CliAction(string id, string action, object body) {
            Run(L.T("正在更新登录状态…", "Updating sign-in status…", "Mise à jour de l’état de connexion…"), async delegate {
                await api.Send("POST", EnginesPath + "/" + J.Q(id) + "/" + action, body);
                await Saved(action == "login" ? L.T("请按客户端提示完成登录", "Follow the client’s prompts to finish signing in.", "Suivez les instructions du client pour terminer la connexion.")
                    : L.T("登录状态已更新", "Sign-in status updated", "État de connexion mis à jour"));
            }, true, L.T("客户端未能完成此操作，请使用它自己的命令行登录后重新检测。",
                "The client couldn’t complete this action. Sign in from its command line and check again.",
                "Le client n’a pas pu effectuer cette action. Connectez-vous depuis sa ligne de commande, puis relancez la vérification."));
        }
    }
}
