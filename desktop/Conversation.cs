using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Threading;
using System.Threading.Tasks;
using System.Windows;
using System.Windows.Controls;
using System.Windows.Media;
using System.Windows.Threading;

namespace SuperCodex {
    internal sealed partial class MainWindow {
        object state, workspace, session, thread, git;
        string WorkspaceId { get { return Id(workspace); } }
        string ThreadId { get { return Id(thread); } }
        string ThreadUrl { get { return "/api/threads/"+J.Q(ThreadId); } }
        string WorkspaceUrl { get { return "/api/ws/"+J.Q(WorkspaceId); } }
        object Settings { get { return J.Get(state,"settings"); } }
        static string Id(object obj) { return J.S(obj,"id"); }
        static string NameOf(object obj,string fallback) { string name=J.S(obj,"name"); return name.Length==0 ? fallback : name; }
        static string TitleOf(object obj,string fallback=null) { var t=J.S(obj,"title").Trim(); return t.Length==0 ? fallback??L.T("新会话","New session","Nouvelle session") : t; }
        static void Set(object obj,string key,object value) { ((IDictionary<string,object>)obj)[key]=value; }
        object Find(string key,string id) { return String.IsNullOrEmpty(id) ? null : J.A(state,key).FirstOrDefault(o=>Id(o)==id); }
        object ParentWorkspace { get { return ParentOf(workspace); } }
        object ParentOf(object ws) { return Find("workspaces",J.S(J.Get(ws,"worktree"),"parentId"))??ws; }
        IEnumerable<object> Projects { get { return J.A(state,"workspaces").Where(o=>J.Get(o,"worktree")==null).OrderBy(w=>J.N(w,"order")); } }
        IEnumerable<object> Sessions { get { return J.A(state,"sessions").Where(o=>!J.B(o,"archived")).OrderByDescending(o=>J.B(o,"pinned")).ThenByDescending(o=>J.N(o,"updatedAt")); } }
        bool Busy { get { var status=J.S(thread,"status"); return status=="running" || status=="waiting"; } }
        bool IsChat { get { return session==null ? draftChat : J.S(session,"kind")=="chat"; } }
        readonly SemaphoreSlim subscription=new SemaphoreSlim(1,1);
        readonly Dictionary<string,string> localTabs=new Dictionary<string,string>();
        int viewVersion, fetchVersion, refreshVersion;
        long seq;
        List<object> buffered;
        List<object> pendingState;
        bool pulling;
        void Put(string key,object value,bool remove=false) {
            if (value==null || Id(value)=="") return;
            var items=J.A(state,key);
            int n=Array.FindIndex(items,o=>Id(o)==Id(value));
            if (remove) { if (n>=0) Set(state,key,items.Where((o,i)=>i!=n).ToArray()); }
            else if (n<0) Set(state,key,items.Concat(new[]{value}).ToArray());
            else items[n]=value;
        }
        void ConnectionChanged(bool up) {
            connected=up;
            if(!up) { Notify(L.T("连接已中断，正在重新连接…","Disconnected. Reconnecting…","Connexion perdue. Reconnexion…")); RenderChrome(); return; }
            bool again=attached; attached=true;
            Run(async delegate {
                if(again || thread!=null) await PullThread();
                await RefreshState();
                if (again) Notify(L.T("已恢复连接","Reconnected","Connexion rétablie"));
            });
        }
        async Task RefreshState() {
            int version=++refreshVersion;
            var events=pendingState=new List<object>();
            try {
                var fresh=await api.Get("/api/bootstrap");
                if (stopping || version!=refreshVersion) return;
                state=fresh;
                foreach (var update in events) ApplyState(update);
                SyncCurrent(); ApplyAppearance(); RenderChrome();
            } finally { if (version==refreshVersion) pendingState=null; }
        }
        void SyncCurrent() {
            if (thread!=null) {
                var updated=Find("threads",ThreadId);
                if (updated==null) { NewChat(ParentWorkspace); return; }
                thread=updated; session=Find("sessions",J.S(thread,"sessionId"));
                string next=J.S(thread,"workspaceId");
                if (next!=WorkspaceId && Find("workspaces",next)!=null && CloseProject()) { workspace=Find("workspaces",next); LoadGit(); }
            }
            if (workspace!=null) {
                var current=Find("workspaces",WorkspaceId);
                if (current!=null) workspace=current;
                else if (thread==null) NewChat(Projects.FirstOrDefault());
            }
        }
        void ApplyState(object ev) {
            string t=J.S(ev,"t");
            if (t=="thread" || t=="workspace" || t=="session") Put(t+"s",J.Get(ev,t),J.S(ev,"op")=="del");
            else if (t=="settings" || t=="engines" || t=="providers" || t=="schedules" || t=="usage") Set(state,t,J.Get(ev,t));
        }
        void Receive(object ev) {
            if(stopping) return;
            var t=J.S(ev,"t");
            if(t=="hello") return;
            if(t=="toast") { Notify(J.S(ev,"text")); return; }
            if(t=="item" || t=="delta" || t=="item_del") {
                if(thread==null || J.S(ev,"threadId")!=ThreadId) return;
                if(buffered!=null) buffered.Add(ev); else ApplyItem(ev);
                return;
            }
            if(t=="git" || t=="fs") {
                if(project!=null && J.S(ev,"workspaceId")==WorkspaceId) project.WorkspaceChanged(t=="git");
                if (t=="git" && J.S(ev,"workspaceId")==WorkspaceId) { git=J.Get(ev,"status"); UpdateGit(); }
                return;
            }
            if (pendingState!=null) pendingState.Add(ev);
            ApplyState(ev); SyncCurrent();
            if(t=="settings") ApplyAppearance();
            if (t=="thread" && ThreadId==Id(J.Get(ev,"thread"))) {
                RenderToolbar();
                if (J.S(thread,"status")=="waiting" && !IsActive && !capture && J.B(Settings,"notifications",true)) {
                    // Do not raise or activate the window: indicate the pending request in the taskbar.
                    TaskbarItemInfo=new System.Windows.Shell.TaskbarItemInfo { ProgressState=System.Windows.Shell.TaskbarItemProgressState.Paused,ProgressValue=1 };
                } else if (TaskbarItemInfo!=null && !Busy) TaskbarItemInfo=null;
            }
            if (!refreshTimer.IsEnabled) refreshTimer.Start();
        }
        void ApplyItem(object ev) {
            long n=J.N(ev,"seq",seq+1);
            if(n<=seq) return;
            string type=J.S(ev,"t");
            if(n!=seq+1 || type=="item_del") { if(!pulling) Run(PullThread); return; }
            seq=n;
            if(type=="item") transcript.Update(J.Get(ev,"item"));
            if(type=="delta") transcript.Append(J.S(ev,"itemId"),J.S(ev,"field"),J.S(ev,"text"));
        }
        // Subscribe before the snapshot and replay only frames beyond its high-water mark.
        // Serializing subscribe calls prevents an old selection winning a race against a new one.
        async Task PullThread() {
            int token=++fetchVersion;
            var id=ThreadId; pulling=true;
            var frames=buffered=new List<object>();
            try {
                await subscription.WaitAsync();
                try {
                    if (token!=fetchVersion) return;
                    await api.Send("POST","/api/events/subscribe",new { clientId=api.ClientId,threadIds=id==""?new string[0]:new[]{id} });
                } finally { subscription.Release(); }
                if (token!=fetchVersion || id=="") return;
                object prior=thread;
                var snap=await api.Get(ThreadUrl);
                if(token!=fetchVersion || id!=ThreadId || stopping) return;
                if (thread==prior) { thread=J.Get(snap,"thread"); Put("threads",thread); }
                seq=J.N(snap,"seq");
                transcript.ShowItems(id,J.A(snap,"items"));
                buffered=null; pulling=false;
                foreach(var ev in frames) { if(token!=fetchVersion) return; ApplyItem(ev); }
                RenderToolbar();
            } finally { if(token==fetchVersion) { buffered=null; pulling=false; } }
        }
        bool Leave(object ws) {
            if (sending || savingSelection || uploads>0) { Notify(L.T("请稍候，正在保存当前会话","Saving the current session. Please wait.","Enregistrement de la session en cours…")); return false; }
            if (WorkspaceId!=Id(ws) && !CloseProject()) return false;
            if (settingsHost.Child!=null) { if (!((SettingsPanel)settingsHost.Child).CanCloseWindow()) return false; CloseSettings(); }
            StopRecording(true); RememberDraft(); HideFlyout(); CloseDialog();
            ++viewVersion; ++fetchVersion; buffered=null; pulling=false; seq=0; TaskbarItemInfo=null;
            workspace=ws; thread=null; session=null; commandCache=null; pendingCommands=null;
            transcript.ShowItems("",new object[0]);
            return true;
        }
        void NewChat(object ws,bool subscribe=true) {
            if (!ready || !Leave(ws)) return;
            draftModel=null; draftEffort=null; draftPermission=null; draftPlan=draftFast=useTree=false;
            baseBranch=""; LoadDraft(); RenderChrome(); LoadGit(); FocusInput();
            if (subscribe) Run(PullThread);
        }
        object SessionThread(object se) {
            string selected;
            if(!localTabs.TryGetValue(Id(se),out selected)) selected=J.S(se,"activeThreadId");
            var all=J.A(se,"threadIds").Select(id=>Find("threads",id as string)).Where(o=>o!=null).ToList();
            return all.FirstOrDefault(o=>Id(o)==selected && !J.B(o,"closed"))??all.FirstOrDefault(o=>!J.B(o,"closed"))??all.FirstOrDefault(o=>Id(o)==selected)??all.FirstOrDefault();
        }
        async Task OpenSession(object se,object target=null) {
            se=Find("sessions",Id(se))??se;
            var next=target??SessionThread(se);
            if (next==null) { await RefreshState(); se=Find("sessions",Id(se)); next=SessionThread(se); }
            if (next==null) { Notify(L.T("找不到这段会话","Conversation not found","Conversation introuvable")); return; }
            var ws=Find("workspaces",J.S(next,"workspaceId"));
            if (ws==null || !Leave(ws)) return;
            session=se; thread=next; draftChat=J.S(se,"kind")=="chat"; localTabs[Id(se)]=ThreadId;
            LoadDraft(); RenderChrome(); LoadGit(); FocusInput();
            if (!capture && J.B(next,"closed")) Run(()=>api.Send("PATCH",ThreadUrl,new { closed=false }));
            if (!capture && J.S(se,"activeThreadId")!=ThreadId) Run(()=>api.Send("PATCH","/api/sessions/"+J.Q(Id(se)),new { activeThreadId=Id(next) }));
            await PullThread();
        }
        void AddTab() {
            if(session==null) { NewChat(ParentWorkspace); return; }
            string id=Id(session); int view=viewVersion;
            Run(async delegate {
                var th=await api.Send("POST","/api/sessions/"+J.Q(id)+"/threads",new{});
                Put("threads",th); await RefreshState();
                if(view==viewVersion) await OpenSession(Find("sessions",id),th);
            });
        }
        void Fork(string itemId,string argument,bool side) {
            if (thread==null || Busy) { Notify(L.T("请在当前回复完成后创建分支","Wait for the reply to finish before forking.","Attendez la fin de la réponse avant de créer une branche.")); return; }
            int token=viewVersion;
            Run(async delegate {
                object child=await api.Send("POST",ThreadUrl+"/fork",new { itemId=itemId }); await RefreshState();
                if(viewVersion!=token) return;
                await OpenSession(Find("sessions",J.S(child,"sessionId")),child);
                if(!side || ThreadId!=Id(child)) return;
                sideThread=ThreadId; restoring=true; SetInput("/side "+argument); restoring=false; ScheduleDraft();
                if (argument!="") Submit();
            });
        }
        void ReviewCheckpoint(string itemId) {
            if (thread==null || Busy) { Notify(L.T("请先等待本轮结束","Wait for this turn to finish.","Attendez la fin du tour en cours.")); return; }
            int version=viewVersion; string url=ThreadUrl;
            Run(async delegate {
                var check=await api.Get(url+"/checkpoint?itemId="+J.Q(itemId));
                if(version!=viewVersion) return;
                if(!J.B(check,"available")) { Notify(J.S(check,"reason",L.T("没有可用的文件检查点","No file checkpoint is available.","Aucun point de restauration disponible."))); return; }
                var files=J.A(check,"files");
                if(files.Length==0) { Notify(L.T("该检查点没有需要恢复的文件","There are no changes to restore.","Aucune modification à restaurer.")); return; }
                var box=Dialog(L.T("恢复到此轮之前","Restore files to before this turn","Restaurer les fichiers avant ce tour"),550);
                box.Children.Add(Paragraph(L.T("这会覆盖或删除以下文件的后续更改，聊天记录不会删除。","This will overwrite or remove later changes to these files. The conversation will be kept.","Les modifications ultérieures de ces fichiers seront écrasées ou supprimées. La conversation sera conservée.")));
                foreach(var file in files) {
                    bool del=J.S(file,"action")=="delete";
                    var name=U.Text((del?L.T("删除    ","Delete    ","Supprimer    "):L.T("恢复    ","Restore    ","Restaurer    "))+J.S(file,"path"),13.4,del?"#F39A90":"#D8D7D4");
                    name.TextWrapping=TextWrapping.Wrap; box.Children.Add(U.Space(name,5,3,5,3));
                }
                var commit=U.Button(L.T("恢复 ","Restore ","Restaurer ")+files.Length+L.T(" 个文件"," files"," fichiers"),delegate {
                    if(Busy || version!=viewVersion || !CloseProject() || !Confirm(L.T("确认按刚才的清单覆盖或删除文件？","Overwrite or delete the files shown here?","Écraser ou supprimer les fichiers affichés ?"))) return;
                    CloseDialog();
                    Run(async delegate {
                        var current=await api.Get(url+"/checkpoint?itemId="+J.Q(itemId));
                        if (version!=viewVersion || !J.B(current,"available") || J.Json(files)!=J.Json(J.A(current,"files"))) { Notify(L.T("文件清单已变化，请重新检查","The file list changed. Review it again.","La liste des fichiers a changé. Vérifiez-la à nouveau.")); return; }
                        var result=await api.Send("POST",url+"/restore",new { itemId=itemId });
                        Notify(L.F("已恢复 {0} 个 · 删除 {1} 个 · 失败 {2} 个","Restored: {0} · Removed: {1} · Failed: {2}","Restaurés : {0} · Supprimés : {1} · Échecs : {2}",J.A(result,"restored").Length,J.A(result,"removed").Length,J.A(result,"failed").Length));
                    });
                });
                commit.Background=U.Brush("#88483D"); box.Children.Add(U.Space(commit,0,16));
            });
        }
        void CloseTab(object th) {
            Run(async delegate {
                int view=viewVersion;
                var update=await api.Send("PATCH","/api/threads/"+J.Q(Id(th)),new { closed=true }); Put("threads",update);
                if (view!=viewVersion) return;
                if (ThreadId==Id(th)) {
                    var next=SessionThread(session);
                    if(next==null || J.B(next,"closed")) NewChat(ParentWorkspace);
                    else await OpenSession(session,next);
                } else RenderChrome();
            });
        }
        void PostThread(string suffix,object payload=null) {
            if (thread==null) return;
            string path=ThreadUrl+suffix;
            Run(()=>api.Send("POST",path,payload??new{}));
        }
        void LoadGit() {
            git=null; UpdateGit();
            if (workspace==null || IsChat || stopping) return;
            var id=WorkspaceId; var url=WorkspaceUrl;
            Run(async delegate {
                try { var s=await api.Get(url+"/git/status"); if (id==WorkspaceId) { git=s; UpdateGit(); } }
                catch (ApiException) { /* A missing Git client should not block chatting. */ }
            });
        }
        void UpdateGit() {
            if (diffButton==null) return;
            long a=J.N(git,"added"),d=J.N(git,"removed");
            U.Visible(diffButton,settingsHost.Child==null && thread!=null && !IsChat && a+d>0);
            diffButton.Content=U.Row(U.Text("+"+a,12.5,"#84BE91"),U.Space(U.Text("−"+d,12.5,"#E0877D"),6));
            if (worktreeButton!=null) {
                worktreeButton.IsEnabled=J.Get(workspace,"worktree")!=null || J.B(git,"isRepo");
                worktreeButton.ToolTip=thread!=null?L.T("在本地与工作树之间交接","Hand off between local and worktree","Transférer entre le dossier local et le worktree"):!J.B(git,"isRepo")?L.T("需要已提交的 Git 仓库","A Git repository with a commit is required","Un dépôt Git avec au moins un commit est requis"):L.T("新建独立工作树 · ","New worktree · ","Nouveau worktree · ")+J.S(git,"branch");
            }
        }
        void RenderChrome() {
            if(!ready || stopping) return;
            transcript.ShowReasoning=J.B(Settings,"showReasoning",true);
            U.Visible(fileButton,workspace!=null && !IsChat);
            newButton.Background=thread==null ? U.Brush("#262625") : Brushes.Transparent;
            Title=(thread==null ? "":TitleOf(session)+"  ·  ")+"Super Codex";
            crumb.Text=attached && !connected ? L.T("正在重新连接…","Reconnecting…","Reconnexion…") : thread!=null ? TitleOf(session) : "";
            RenderRecent(); RenderTabs(); RenderToolbar(); UpdateGit(); RefreshMode(false);
            if (thread==null && page.Child!=welcome) {
                chat.Children.Remove(composer); page.Child=welcome; U.Add(welcome,composer,0,1);
            } else if (thread!=null && page.Child!=transcript) {
                welcome.Children.Remove(composer); page.Child=transcript; U.Add(chat,composer,0,2);
            }
            LayoutShell(); LayoutComposer();
        }
        static string Ago(object o) {
            long stamp=J.N(o,"updatedAt",J.N(o,"ts"));
            if (stamp<=0 || stamp>253402300799999L) return "";
            var diff=DateTime.UtcNow-new DateTime(1970,1,1).AddMilliseconds(stamp);
            return diff.TotalMinutes<1 ? L.T("刚刚","Now","À l’instant") : diff.TotalHours<1 ? (int)diff.TotalMinutes+L.T(" 分","m"," min") : diff.TotalDays<1 ? (int)diff.TotalHours+L.T(" 时","h"," h") : diff.TotalDays<30 ? (int)diff.TotalDays+L.T(" 天","d"," j") : (int)(diff.TotalDays/30)+L.T(" 月","mo"," mois");
        }
        readonly HashSet<string> folded=new HashSet<string>();
        string recentSignature="";
        void RenderRecent() {
            var projects=Projects.ToList(); var list=Sessions.ToList();
            string signature=Id(session)+"/"+WorkspaceId+"/"+String.Join(";",projects.Select(w=>Id(w)+J.S(w,"name")+J.S(w,"path")))+String.Join(";",list.Select(s=>Id(s)+J.S(s,"title")+J.S(s,"workspaceId")+J.S(s,"pinned")+J.S(s,"updatedAt")))+String.Join(";",J.A(state,"threads").Where(t=>J.S(t,"status")!="idle").Select(t=>Id(t)+J.S(t,"status")));
            if(signature==recentSignature) return;
            recentSignature=signature; recent.Children.Clear();
            if(projects.Count==0) recent.Children.Add(U.Space(NavItem("folderPlus",L.T("打开文件夹","Open folder","Ouvrir un dossier"),PickFolder,"Ctrl+O"),0,1));
            var parent=J.A(state,"workspaces").ToDictionary(Id,o=>J.S(J.Get(o,"worktree"),"parentId",Id(o)));
            var groups=list.ToLookup(s=>{ string id; return parent.TryGetValue(J.S(s,"workspaceId"),out id)?id:""; });
            var byId=J.A(state,"threads").ToDictionary(Id);
            foreach(var ws in projects) {
                string id=Id(ws); bool hidden=folded.Contains(id);
                var h=U.Grid("* a"); h.Margin=new Thickness(0,1,0,1);
                var folder=NavItem("folder",NameOf(ws,L.T("项目","Projects","Projets")),delegate {
                    if(!folded.Add(id)) folded.Remove(id); recentSignature=""; RenderRecent();
                }); folder.ToolTip=J.S(ws,"path"); folder.Height=32; U.Add(h,folder);
                folder.PreviewMouseRightButtonUp+=delegate { WorkspaceMenu(folder,ws); };
                var add=U.Add(h,U.Tool("plus",L.T("在此项目中新建会话","New session in this project","Nouvelle session dans ce projet"),()=>NewChat(ws),15),1);
                add.Opacity=id==Id(ParentWorkspace) ? .85 : .4;
                h.MouseEnter+=delegate { add.Opacity=1; }; h.MouseLeave+=delegate { add.Opacity=id==Id(ParentWorkspace) ? .85 : .4; };
                recent.Children.Add(h);
                if (hidden) continue;
                var children=groups[id].ToList();
                if(children.Count==0) {
                    var b=U.Button(L.T("开始新会话","Start a session","Commencer une session"),()=>NewChat(ws)); b.Foreground=U.Brush("#989895"); b.HorizontalAlignment=HorizontalAlignment.Left; recent.Children.Add(U.Space(b,27));
                }
                foreach(var se in children.Take(10)) {
                    bool active=Id(se)==Id(session);
                    var row=U.Grid("21 * a"); var item=U.Button(null,delegate { Run(()=>OpenSession(se)); },TitleOf(se));
                    item.HorizontalContentAlignment=HorizontalAlignment.Stretch; item.Height=33; item.Padding=new Thickness(9,0,8,0);
                    object th; string chosen;
                    if(!localTabs.TryGetValue(Id(se),out chosen)) chosen=J.S(se,"activeThreadId");
                    byId.TryGetValue(chosen,out th); string st=J.S(th,"status");
                    if(st=="running" || st=="waiting") {
                        var dot=U.Add(row,new System.Windows.Shapes.Ellipse { Width=6,Height=6,Fill=U.Brush(st=="waiting"?"#E1A364":"#80ACC9") });
                        if(st=="running") Motion.Pulse(dot);
                    }
                    else if(J.B(se,"pinned")) U.Add(row,U.Icon("pin",13));
                    else if(J.Get(Find("workspaces",J.S(se,"workspaceId")),"worktree")!=null) U.Add(row,U.Icon("branch",13));
                    else U.Add(row,U.Icon(J.S(se,"kind")=="chat"?"chat":"terminal",13,"#858582"));
                    U.Add(row,U.Space(U.Label(TitleOf(se),14,active?"#F3F2EF":"#BFBFBC"),0,0,6),1);
                    var time=U.Add(row,U.Text(Ago(se),12,"#898986"),2);
                    var more=U.Add(row,U.Icon("more",16),2); U.Visible(more,false);
                    item.MouseEnter+=delegate { U.Visible(more,true); time.Opacity=0; }; item.MouseLeave+=delegate { U.Visible(more,false); time.Opacity=1; };
                    item.PreviewMouseRightButtonUp+=delegate { SessionMenu(item,se); };
                    item.PreviewMouseLeftButtonDown+=(s,e)=>{ if(e.GetPosition(item).X>=item.ActualWidth-31) { e.Handled=true; SessionMenu(item,se); } };
                    if(active) item.Background=U.Brush("#383837"); item.Content=row; recent.Children.Add(item);
                }
                if(children.Count>10) recent.Children.Add(U.Space(U.Button(L.T("全部 ","All ","Voir les ")+children.Count+L.T(" 个会话"," sessions"," sessions"),delegate { History(false,id); }),22));
                recent.Children.Add(new Border { Height=11 });
            }

        }
        void RenderTabs() {
            tabRow.Children.Clear();
            if (session==null) return;
            var tabs=J.A(session,"threadIds").Select(id=>Find("threads",id as string)).Where(o=>o!=null && !J.B(o,"closed")).ToList();
            if (tabs.Count<2 && J.A(session,"threadIds").Length<2) return;
            foreach (var th in tabs) {
                var row=U.Row(); var b=U.Button(null,delegate { Run(()=>OpenSession(session,th)); },TitleOf(th));
                var txt=U.Label(TitleOf(th),12.5); txt.MaxWidth=150; b.Content=txt;
                row.Children.Add(b); row.Children.Add(U.Tool("close",L.T("关闭标签页","Close tab","Fermer l’onglet"),()=>CloseTab(th),13));
                tabRow.Children.Add(U.Space(U.Box(row,Id(th)==ThreadId?"#30302F":"Transparent",8),0,0,3,4));
            }
            tabRow.Children.Add(U.Tool("plus",L.T("新建标签页  Ctrl+T","New tab  Ctrl+T","Nouvel onglet  Ctrl+T"),AddTab));
            var closed=J.A(session,"threadIds").Select(id=>Find("threads",id as string)).Where(o=>o!=null && J.B(o,"closed")).ToArray();
            if(closed.Length>0) {
                var history=U.Tool("history",L.T("重新打开标签页","Reopen tab","Rouvrir un onglet"),null);
                history.Click+=delegate { Menu(history,290,closed.Select(th=>Option("chat",TitleOf(th),()=>Run(()=>OpenSession(session,th)))).ToArray()); };
                tabRow.Children.Add(history);
            }
        }
    }
}
