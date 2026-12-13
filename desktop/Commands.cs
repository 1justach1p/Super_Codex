using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Text.RegularExpressions;
using System.Threading.Tasks;
using System.Windows;
using System.Windows.Controls;
using Microsoft.Win32;

namespace SuperCodex {
    internal sealed partial class MainWindow {
        sealed class Model {
            internal object Provider, Info;
            internal string ProviderName { get { return NameOf(Provider,Id(Provider)); } }
            internal string Name { get { return NameOf(Info,Id(Info)); } }
            internal string Description { get { return ProviderName+" / "+Id(Info); } }
            internal object Ref { get { return new Dictionary<string,object> { {"providerId",Id(Provider)},{"modelId",Id(Info)} }; } }
            internal bool Matches(object r) { return J.S(r,"providerId")==Id(Provider) && J.S(r,"modelId")==Id(Info); }
            internal bool Exact(string query) {
                return new[]{Name,Id(Info)}.Any(n=>new[]{n,ProviderName+"/"+n,Id(Provider)+"/"+n}.Any(s=>s.Equals(query,StringComparison.OrdinalIgnoreCase)));
            }
            internal bool Ready {
                get {
                    if (J.B(Provider,"hasKey") || J.S(Provider,"officialAccount")!="" || J.B(Provider,"official") || J.S(Provider,"type")=="acp" || J.S(Provider,"runner")=="cli") return true;
                    Uri endpoint; return Uri.TryCreate(J.S(Provider,"baseUrl"),UriKind.Absolute,out endpoint) && endpoint.IsLoopback;
                }
            }
        }
        IEnumerable<Model> Models {
            get {
                return J.A(state,"providers").Where(p=>J.B(p,"enabled") && !J.B(p,"dormant")).SelectMany(p=>J.A(p,"models").Where(m=>!J.B(m,"hidden")).Select(m=>new Model { Provider=p,Info=m }));
            }
        }
        Model Current {
            get {
                object pref=thread==null ? draftModel??J.Get(Settings,"defaultModel") : J.Get(thread,"model");
                if(pref!=null) {
                    var p=Find("providers",J.S(pref,"providerId"));
                    if (p==null || !J.B(p,"enabled") || J.B(p,"dormant")) return null;
                    var m=J.A(p,"models").FirstOrDefault(a=>Id(a)==J.S(pref,"modelId"));
                    if(m==null && !String.IsNullOrEmpty(J.S(p,"officialAccount"))) return null;
                    return new Model { Provider=p,Info=m??new Dictionary<string,object>{{"id",J.S(pref,"modelId")}} };
                }
                return Models.FirstOrDefault(m=>m.Ready && Id(m.Info)==J.S(m.Provider,"defaultModel"))??Models.FirstOrDefault(m=>m.Ready);
            }
        }
        string Effort {
            get {
                var pick=Current; if(pick==null) return null;
                var all=J.A(pick.Info,"efforts");
                var pref=thread==null?draftEffort??J.S(Settings,"defaultEffort"):J.S(thread,"effort");
                return all.Contains(pref)?pref:J.S(pick.Info,"defaultEffort",all.FirstOrDefault() as string);
            }
        }
        static string EffortName(string effort) {
            switch(effort) { case "minimal":return L.T("最低","Minimal","Minimal"); case "low":return L.T("低","Low","Faible"); case "medium":return L.T("中","Medium","Moyen"); case "high":return L.T("高","High","Élevé"); case "xhigh":return L.T("超高","Extra high","Très élevé"); case "max":return L.T("最高","Max","Maximal"); case "none":return L.T("关闭","Off","Désactivé"); default:return effort??L.T("默认","Default","Par défaut"); }
        }
        static string PermissionName(string mode) {
            switch(mode) { case "readonly":return L.T("只读","Read only","Lecture seule"); case "auto":return L.T("自动接受编辑","Accept edits","Accepter les modifications"); case "full":return L.T("完全访问","Bypass permissions","Ignorer les permissions"); default:return L.T("每次询问","Ask each time","Toujours demander"); }
        }
        void Change(object patch,object defaults,Action apply) {
            if(savingSelection || sending) return;
            savingSelection=true; RefreshInput();
            Run(async delegate {
                try {
                    if(thread!=null) SetCurrentThread(await api.Send("PATCH",ThreadUrl,patch));
                    else {
                        if(defaults!=null) Set(state,"settings",await api.Send("PATCH","/api/settings",defaults));
                        apply();
                    }
                } finally { savingSelection=false; RenderToolbar(); FocusInput(); }
            });
        }
        void ChooseModel(Model m) {
            var selected=m.Ref;
            Change(new { model=selected },new { defaultModel=selected },delegate {
                draftModel=selected; draftEffort=null; if(!J.B(m.Info,"fast")) draftFast=false;
            });
        }
        void OpenModels(string query="") {
            var current=Current; var rows=new List<Choice>();
            foreach(var m in Models) {
                var option=m;
                rows.Add(Option(null,m.Name,()=>ChooseModel(option),m.ProviderName,current!=null && m.Matches(current.Ref),null,Id(m.Info)+" "+Id(m.Provider)+" "+m.ProviderName+"/"+Id(m.Info)));
            }
            if(rows.Count==0) { ShowSettings(); return; }
            rows.Add(Divider()); rows.Add(Option("sliders",L.T("管理模型服务","Manage providers","Gérer les fournisseurs"),ShowSettings));
            PopupMenu(modelButton,367,"models",rows,query);
        }
        void OpenEfforts() {
            var m=Current; if(m==null) return;
            var choices=J.A(m.Info,"efforts").OfType<string>().Select(value=>Option(null,EffortName(value),()=>Change(new { effort=value },new { defaultEffort=value },()=>draftEffort=value),"",value==Effort)).ToList();
            if (J.B(m.Info,"fast")) { choices.Add(Divider()); choices.Add(Option("meter",L.T("快速模式","Fast mode","Mode rapide"),ToggleFast,"",Fast)); }
            Menu(effortButton,180,choices.ToArray());
        }
        void ToggleFast() {
            if(Current==null || !J.B(Current.Info,"fast")) { Notify(L.T("当前模型不支持快速模式","This model does not support fast mode.","Ce modèle ne prend pas en charge le mode rapide.")); return; }
            bool next=!Fast; Change(new { fast=next },null,()=>draftFast=next);
        }
        void TogglePlan() {
            if(IsChat) { Notify(L.T("纯聊天会话没有计划模式","Plan mode isn’t available in chat.","Le mode plan n’est pas disponible dans les discussions.")); return; }
            bool next=!Plan; Change(new { planMode=next },null,()=>draftPlan=next);
        }
        void Permissions() {
            if(IsChat) { Notify(L.T("纯聊天会话不使用工作区工具","Chat sessions do not use workspace tools.","Les discussions n’utilisent pas les outils du projet.")); return; }
            var choices=new List<Choice> { Option("book",L.T("计划模式","Plan mode","Mode plan"),TogglePlan,"Shift+Tab",Plan),Divider() };
            foreach (var mode in new[]{"readonly","ask","auto","full"}) {
                string value=mode;
                choices.Add(Option(null,PermissionName(value),delegate {
                    if (value=="full" && !Confirm(L.T("完全访问允许模型直接操作文件和运行命令，还会设为新会话的默认权限。仅在信任此项目和模型时继续。","Full access lets the model edit files and run commands without asking. It will also become the default for new sessions. Continue only if you trust this project and model.","L’accès complet permet au modèle de modifier des fichiers et d’exécuter des commandes sans confirmation. Il s’appliquera aussi aux nouvelles sessions. Continuez uniquement si vous faites confiance au projet et au modèle."))) return;
                    Change(new { permissionMode=value,planMode=false },new { defaultPermissionMode=value },delegate { draftPermission=value; draftPlan=false; });
                },"",!Plan && Permission==value));
            }
            Menu(permissionButton,L.Locale=="fr"?301:244,choices.ToArray());
        }
        void WorkspaceChoices() {
            var ws=Projects.ToList();
            if(ws.Count==0) { PickFolder(); return; }
            var rows=ws.Select(w=>Option("folder",NameOf(w,L.T("未命名","Untitled","Sans titre")),()=>{ if(Id(w)!=Id(ParentWorkspace)) NewChat(w); },"",Id(w)==Id(ParentWorkspace))).ToList();
            if (thread!=null && !IsChat) rows.Add(Option("branch",J.Get(workspace,"worktree")==null?L.T("交接到新工作树","Hand off to a new worktree","Transférer vers un nouveau worktree"):L.T("交接到本地","Hand off to local","Transférer en local"),HandOff));
            rows.Add(Divider()); rows.Add(Option("folderPlus",L.T("打开文件夹","Open folder","Ouvrir un dossier"),PickFolder,"Ctrl+O"));
            Menu(folderButton,L.Locale=="fr"?326:272,rows.ToArray());
        }
        void HandOff() {
            if(thread==null || IsChat || Busy || !CloseProject()) { Notify(L.T("请先等待当前任务结束，或关闭文件编辑器","Wait for the task to finish or close the file editor.","Attendez la fin de la tâche ou fermez l’éditeur de fichiers.")); return; }
            string to=J.Get(workspace,"worktree")==null?"worktree":"local";
            if (!Confirm(to=="worktree"?L.T("把当前会话交接到独立工作树？未提交的改动会复制过去，本地保留。","Hand this session off to a worktree? Local changes will be copied and kept in place.","Transférer la session vers un worktree ? Les modifications locales seront copiées et conservées."):L.T("把工作树中的会话和改动交接到本地？","Bring this session and its worktree changes back to the local checkout?","Rapatrier cette session et les modifications du worktree dans le dossier local ?"))) return;
            string url="/api/sessions/"+J.Q(Id(session))+"/handoff";
            Run(async delegate { await api.Send("POST",url,new { to=to,carry="copy" }); await RefreshState(); LoadGit(); });
        }
        void WorktreeMenu() {
            if (thread!=null) {
                string path="/api/workspaces/"+J.Q(WorkspaceId)+"/worktree/";
                if (J.Get(workspace,"worktree")==null) { HandOff(); return; }
                Menu(worktreeButton,235,Option("laptop",L.T("交接到本地","Hand off to local","Transférer en local"),HandOff),Option("branch",L.T("创建分支","Create branch","Créer une branche"),()=>Prompt(L.T("创建分支","Create branch","Créer une branche"),"",n=>Run(()=>api.Send("POST",path+"branch",new { name=n }))))); return;
            }
            int view=viewVersion;
            if (useTree) { useTree=false; baseBranch=""; RenderToolbar(); return; }
            Run(async delegate {
                var data=await api.Get(WorkspaceUrl+"/git/branches");
                if(view!=viewVersion) return;
                if (!J.B(data,"hasCommits")) { Notify(L.T("仓库还没有提交，无法创建工作树","Create a commit before creating a worktree.","Créez un commit avant de créer un worktree.")); return; }
                useTree=true; baseBranch=""; RenderToolbar();
                var rows=J.A(data,"branches").OfType<string>().Select(n=>Option("branch",n,delegate { baseBranch=n; RenderToolbar(); },"",n==J.S(data,"current"))).ToArray();
                if (rows.Length>1) Menu(worktreeButton,255,rows);
            });
        }
        static Dictionary<string,string> CommandDescriptions() { return new Dictionary<string,string> {
            {"new",L.T("新建会话标签页","Start a new conversation tab","Ouvrir un nouvel onglet de conversation")},{"compact",L.T("总结当前对话，释放上下文空间。","Free up context by summarizing the conversation so far","Résumer la conversation pour libérer du contexte")},{"autocompact",L.T("开启或关闭自动压缩上下文。","Turn automatic context compaction on or off","Activer ou désactiver la compression automatique du contexte")},{"plan",L.T("先制定计划，不修改文件。","Plan the work before making changes","Planifier le travail avant de modifier les fichiers")},
            {"goal",L.T("设定持续目标，让助手执行到完成为止。","Set a goal and keep working until it’s complete","Définir un objectif et travailler jusqu’à sa réalisation")},{"model",L.T("选择模型，或输入供应商和模型 ID。","Choose a model by name or provider/model ID","Choisir un modèle par nom ou fournisseur/ID")},{"permissions",L.T("选择执行任务时的权限。","Choose what the agent can do","Définir les autorisations de l’agent")},{"fast",L.T("切换快速模式。","Toggle fast mode","Activer ou désactiver le mode rapide")},
            {"status",L.T("查看本次对话的模型和上下文用量。","Show the model and context for this conversation","Afficher le modèle et le contexte de cette conversation")},{"diff",L.T("查看项目中的文件改动。","Review file changes","Examiner les modifications de fichiers")},{"rename",L.T("重命名当前会话。","Rename this session","Renommer la session")},{"fork",L.T("基于当前上下文创建一个新分支。","Fork this conversation in a new tab","Créer une branche dans un nouvel onglet")},
            {"worktree",L.T("将会话交接到独立工作树。","Continue this session in a separate worktree","Continuer la session dans un worktree distinct")},{"side",L.T("在新的分支中提问，不干扰当前任务。","Ask a side question without interrupting the main task","Poser une question à part sans interrompre la tâche principale")},{"recap",L.T("概述目前为止的工作和下一步。","Summarize progress and next steps","Résumer l’avancement et les prochaines étapes")},{"copy",L.T("复制最近一条回复。","Copy the last reply","Copier la dernière réponse")},
            {"export",L.T("将对话导出为 Markdown。","Export this conversation as Markdown","Exporter la conversation au format Markdown")},{"mention",L.T("引用文件或其他会话。","Mention a file or another chat","Mentionner un fichier ou une autre discussion")},{"resume",L.T("浏览历史会话。","Browse conversation history","Parcourir l’historique des conversations")},{"delete",L.T("删除当前对话。","Delete this conversation","Supprimer cette conversation")},{"clear",L.T("新建空白会话。","Start a new conversation","Démarrer une nouvelle conversation")},
            {"pwd",L.T("复制当前项目路径。","Copy the project path","Copier le chemin du projet")},{"usage",L.T("查看模型用量。","Show usage across all models","Afficher l’utilisation de tous les modèles")},{"mcp",L.T("管理 MCP 服务。","Manage MCP servers","Gérer les serveurs MCP")},{"import",L.T("从本机其他应用导入会话。","Import sessions from other apps","Importer des sessions depuis d’autres applications")},{"settings",L.T("管理模型、账号和偏好设置。","Manage models, accounts, and preferences","Gérer les modèles, les comptes et les préférences")},
            {"init",L.T("为当前项目创建 AGENTS.md。","Create an AGENTS.md for this project","Créer un fichier AGENTS.md pour le projet")},{"review",L.T("审查工作区的未提交改动。","Review uncommitted changes","Examiner les modifications non validées")}
        }; }
        Dictionary<string,string> descriptions=CommandDescriptions();
        static readonly HashSet<string> needsThread=new HashSet<string> { "compact","rename","fork","side","recap","copy","export","delete","worktree" };
        string sideThread;
        object[] commandCache;
        int suggestion;
        bool suggestionWasVisible;
        Task<object> pendingCommands;
        void Suggest() {
            int token=++suggestion;
            suggestionWasVisible=flyoutKind=="mention" || flyoutKind=="command";
            var value=input.Text;
            bool blocked=sending || DialogOpen || settingsHost.Child!=null || value.Length>4096;
            // A list of files stays up while the next one is fetched: it is replaced when the
            // answer arrives instead of blinking off and on with every letter.
            bool keeps=!blocked && flyoutKind=="mention" && workspace!=null && Regex.IsMatch(value,@"(?:^|\s)@[^\s@]*$");
            if(suggestionWasVisible && !keeps) HideFlyout();
            if(blocked) return;
            if(Regex.IsMatch(value,@"^/[^\s]*$")) {
                string q=value.Substring(1).ToLowerInvariant(); int view=viewVersion;
                Run(async delegate {
                    var list=commandCache;
                    if (list==null && workspace!=null) {
                        var request=pendingCommands??(pendingCommands=api.Get(thread==null ? "/api/workspaces/"+J.Q(WorkspaceId)+"/commands" : ThreadUrl+"/commands"));
                        try { list=J.A(await request); }
                        finally { if(pendingCommands==request) pendingCommands=null; }
                    }
                    if (view!=viewVersion || token!=suggestion || input.Text!=value || settingsHost.Child!=null || DialogOpen || flyoutKind!=null) return;
                    commandCache=list;
                    var names=list==null?descriptions.Keys.ToArray():list.Select(c=>J.S(c,"name")).ToArray();
                    var rows=new List<Choice>();
                    foreach(string n in names.Where(n=>n.ToLowerInvariant().Contains(q) && (thread!=null || !needsThread.Contains(n))).OrderByDescending(n=>n.StartsWith(q,StringComparison.OrdinalIgnoreCase)).Take(40)) {
                        string name=n, description;
                        var raw=list==null?null:list.FirstOrDefault(c=>J.S(c,"name")==name);
                        if(!descriptions.TryGetValue(name,out description)) description=J.S(raw,"description");
                        rows.Add(Option(null,name,delegate {
                            bool run=descriptions.ContainsKey(name) && !new[]{"goal","side","init","recap","review"}.Contains(name);
                            SetInput("/"+name+" "); if(run) Submit();
                        },"",false,description));
                    }
                    if(rows.Count!=0) PopupMenu(field,244,"command",rows);
                });
            } else if(workspace!=null && Regex.IsMatch(value,@"(?:^|\s)@[^\s@]*$")) {
                int at=value.LastIndexOf('@'); string q=value.Substring(at+1); int view=viewVersion;
                Run(async delegate {
                    await Task.Delay(110); if(token!=suggestion || view!=viewVersion) return;
                    var files=J.A(await api.Get(WorkspaceUrl+"/files?q="+J.Q(q)));
                    if(token!=suggestion || view!=viewVersion || input.Text!=value || DialogOpen || settingsHost.Child!=null || flyoutKind!=null && flyoutKind!="mention") return;
                    string prefix=value.Substring(0,at); var rows=new List<Choice>();
                    foreach(var t in J.A(state,"threads").Where(t=>Id(t)!=ThreadId).OrderByDescending(t=>J.N(t,"updatedAt"))) {
                        string titleText=TitleOf(t,TitleOf(Find("sessions",J.S(t,"sessionId")),""));
                        if(titleText.Length==0 || titleText.IndexOf(q,StringComparison.OrdinalIgnoreCase)<0) continue;
                        string insert="@["+Regex.Replace(titleText,@"[\[\]\r\n]"," ")+"](thread:"+Id(t)+") ";
                        rows.Add(Option("chat",titleText,()=>SetInput(prefix+insert))); if(rows.Count>=4) break;
                    }
                    foreach(var file in files.Take(24)) {
                        string path=J.S(file,"path"); rows.Add(Option(J.B(file,"dir")?"folder":"file",path,()=>SetInput(prefix+"@"+path+" ")));
                    }
                    suggestionWasVisible=flyoutKind=="mention";
                    if(rows.Count!=0) PopupMenu(field,380,"mention",rows); else if(flyoutKind=="mention") HideFlyout();
                });
            }
        }
        bool HandleCommand(string text) {
            string[] parts=text.Split(new[]{' ','\n','\t','\r'},2); string cmd=parts[0].Substring(1).ToLowerInvariant(); string arg=parts.Length>1?parts[1].Trim():"";
            if (cmd=="side" && sideThread==ThreadId) return false;
            if (thread==null && needsThread.Contains(cmd)) { Notify(L.T("请先打开一段会话","Open a conversation first","Ouvrez d’abord une conversation")); return true; }
            switch (cmd) {
                case "goal":
                    if(arg=="" && J.Get(thread,"goal")!=null) { SetInput(""); OpenGoal(); return true; }
                    if(arg=="edit" || arg=="modifier" || arg=="编辑" || arg=="修改") {
                        if(J.Get(thread,"goal")==null) { Notify(L.T("当前没有目标","No current goal","Aucun objectif en cours")); return true; }
                        string url=ThreadUrl; SetInput("");
                        Prompt(L.T("编辑目标","Edit goal","Modifier l’objectif"),J.S(J.Get(thread,"goal"),"objective"),value=>Run(()=>api.Send("POST",url+"/goal",new { objective=value })));
                        return true;
                    }
                    return false;
                case "model":
                    var matches=Models.Where(m=>m.Exact(arg)).Take(2).ToList(); SetInput("");
                    if(matches.Count==1) ChooseModel(matches[0]); else OpenModels(arg); return true;
                case "permissions": case "approvals": SetInput(""); Permissions(); return true;
                case "plan":
                    if (arg!="") {
                        if (!Plan) TogglePlan();
                        SetInput(arg); return true;
                    }
                    SetInput(""); TogglePlan(); return true;
                case "fast": SetInput(""); ToggleFast(); return true;
                case "autocompact":
                    if(arg!="" && arg!="on" && arg!="off") { Notify("/autocompact [on|off]"); return true; }
                    bool next=arg==""?!J.B(Settings,"autoCompact"):arg=="on";
                    Run(async delegate { var settings=await api.Send("PATCH","/api/settings",new { autoCompact=next }); Set(state,"settings",settings); if(text==input.Text.Trim()) SetInput(""); Notify(next?L.T("已开启自动压缩","Auto-compact enabled","Compression automatique activée"):L.T("已关闭自动压缩","Auto-compact disabled","Compression automatique désactivée")); }); return true;
                case "compact": SetInput(""); PostThread("/compact"); return true;
                case "settings": case "config": SetInput(""); ShowGeneral(); return true;
                case "mcp": SetInput(""); ShowSettings(); ((SettingsPanel)settingsHost.Child).OpenMcp(); return true;
                case "diff": SetInput(""); ShowProject(null,true); return true;
                case "worktree":
                    if(IsChat) { Notify(L.T("请先切换到编程模式","Switch to Code first.","Passez d’abord en mode Code.")); return true; }
                    SetInput(""); if(arg=="") HandOff(); else { NewChat(ParentWorkspace); if(thread==null) { useTree=true; SetInput(arg); RenderToolbar(); } } return true;
                case "pwd": if(workspace!=null) Copy(J.S(workspace,"path")); SetInput(""); return true;
                case "import": SetInput(""); ImportSources(); return true;
                case "status": SetInput(""); ShowContext(true); return true;
                case "usage": SetInput(""); Usage(); return true;
                case "clear": SetInput(""); NewChat(ParentWorkspace); return true;
                case "new": SetInput(""); AddTab(); return true;
                case "resume": case "history": SetInput(""); History(); return true;
                case "rename": SetInput(""); Rename(session,arg); return true;
                case "delete": if (Confirm(L.T("永久删除当前对话？","Permanently delete this conversation?","Supprimer définitivement cette conversation ?"))) { SetInput(""); Run(()=>api.Send("DELETE",ThreadUrl)); } return true;
                case "mention": SetInput("@"); return true;
                case "copy": case "export":
                    SetInput(""); Run(async delegate {
                        if(cmd=="copy") {
                            var last=J.A(await api.Get(ThreadUrl),"items").LastOrDefault(o=>J.S(o,"type")=="assistant");
                            if(last==null) Notify(L.T("还没有可复制的回复","There is no reply to copy yet.","Aucune réponse à copier pour le moment.")); else Copy(J.S(last,"text")); return;
                        }
                        var md=await api.GetText(ThreadUrl+"/export?lang="+(L.Locale=="zh-CN"?"zh":L.Locale));
                        if(arg=="copy") { Copy(md); return; }
                        var dialog=new SaveFileDialog { FileName=L.T("会话.md","Conversation.md","Conversation.md"),Filter="Markdown|*.md",DefaultExt=".md" };
                        if(dialog.ShowDialog(this)==true) File.WriteAllText(dialog.FileName,md);
                    }); return true;
                case "fork": case "side": case "btw":
                    if (Busy) { Notify(L.T("请在当前回复完成后创建分支","Wait for the reply to finish before forking.","Attendez la fin de la réponse avant de créer une branche.")); return true; }
                    SetInput(""); Fork(null,arg,cmd!="fork"); return true;
                default: return false;
            }
        }
    }
}
