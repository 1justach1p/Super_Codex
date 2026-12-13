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
            bool start=thread==null, was=page.Child==welcome, travels=start!=was && composer.IsLoaded && Motion.Enabled;
            Point from=travels ? composer.TranslatePoint(new Point(),root) : new Point();
            if (start && !was) {
                chat.Children.Remove(composer); page.Child=welcome; U.Add(welcome,composer,0,1);
            } else if (!start && was) {
                welcome.Children.Remove(composer); page.Child=transcript; U.Add(chat,composer,0,2);
            }
            LayoutShell(); LayoutComposer();
            if (travels) {
                // The message box is the one thing both pages share: it travels from where it
                // was on one to where it sits on the other.
                root.UpdateLayout();
                var to=composer.TranslatePoint(new Point(),root);
                Motion.From(composer,from.X-to.X,from.Y-to.Y,Motion.Slow,Motion.Out);
            }
            if (start && !was) Greet();
        }
        void Greet() {
            Motion.In((FrameworkElement)welcome.Children[0],Motion.Rise);
            Motion.Stagger(starters.Children.Cast<FrameworkElement>(),Motion.Rise,40,6,80);
        }
        static string Ago(object o) {
            long stamp=J.N(o,"updatedAt",J.N(o,"ts"));
            if (stamp<=0 || stamp>253402300799999L) return "";
            var diff=DateTime.UtcNow-new DateTime(1970,1,1).AddMilliseconds(stamp);
            return diff.TotalMinutes<1 ? L.T("刚刚","Now","À l’instant") : diff.TotalHours<1 ? (int)diff.TotalMinutes+L.T(" 分","m"," min") : diff.TotalDays<1 ? (int)diff.TotalHours+L.T(" 时","h"," h") : diff.TotalDays<30 ? (int)diff.TotalDays+L.T(" 天","d"," j") : (int)(diff.TotalDays/30)+L.T(" 月","mo"," mois");
        }
        readonly HashSet<string> folded=new HashSet<string>();
        string recentSignature="";

        // The sidebar's list is kept, not rebuilt: a row that is still wanted stays the same
        // element (its hover, its pulsing dot), one that moved glides to its new place, and
        // only one that was not there before arrives.
        sealed class SideRow {
            internal Button Item; internal Border Mark; internal TextBlock Title, Time; internal FrameworkElement More;
            internal object Session; internal string Kind;
        }
        sealed class SideGroup {
            internal readonly StackPanel Root=new StackPanel(), Body=new StackPanel(), Tail=new StackPanel();
            internal readonly Dictionary<string,SideRow> Rows=new Dictionary<string,SideRow>();
            internal Reveal Fold; internal Button Add; internal object Workspace; internal string Said; internal double Rest;
        }
        readonly Dictionary<string,SideGroup> sideGroups=new Dictionary<string,SideGroup>();
        FrameworkElement sideEmpty;
        bool sidePainted;

        SideGroup NewGroup(object ws) {
            var g=new SideGroup { Workspace=ws,Said=J.S(ws,"name")+"\n"+J.S(ws,"path") }; string id=Id(ws);
            var head=U.Grid("* a"); head.Margin=new Thickness(0,1,0,1);
            Button folder=null;
            folder=NavItem("folder",NameOf(ws,L.T("项目","Projects","Projets")),delegate {
                if(!folded.Add(id)) folded.Remove(id);
                g.Fold.Set(!folded.Contains(id));
            });
            folder.ToolTip=J.S(ws,"path"); folder.Height=32; U.Add(head,folder);
            folder.PreviewMouseRightButtonUp+=delegate { WorkspaceMenu(folder,g.Workspace); };
            g.Add=U.Add(head,U.Tool("plus",L.T("在此项目中新建会话","New session in this project","Nouvelle session dans ce projet"),()=>NewChat(g.Workspace),15),1);
            head.MouseEnter+=delegate { Motion.To(g.Add,OpacityProperty,1,Motion.Fast,Motion.Plain); };
            head.MouseLeave+=delegate { Motion.To(g.Add,OpacityProperty,g.Rest,Motion.Fast,Motion.Plain); };
            var inner=new StackPanel(); inner.Children.Add(g.Body); inner.Children.Add(g.Tail);
            g.Fold=new Reveal(inner,!folded.Contains(id));
            g.Root.Children.Add(head); g.Root.Children.Add(g.Fold);
            return g;
        }
        SideRow NewRow(object se) {
            var r=new SideRow { Session=se }; var row=U.Grid("21 * a");
            r.Item=U.Button(null,delegate { var open=r.Session; Run(()=>OpenSession(open)); });
            r.Item.HorizontalContentAlignment=HorizontalAlignment.Stretch; r.Item.Height=33; r.Item.Padding=new Thickness(9,0,8,0);
            r.Mark=new Border { HorizontalAlignment=HorizontalAlignment.Left,VerticalAlignment=VerticalAlignment.Center }; U.Add(row,r.Mark);
            r.Title=U.Label("",14); U.Add(row,U.Space(r.Title,0,0,6),1);
            r.Time=U.Add(row,U.Text("",12,"#898986"),2);
            r.More=U.Add(row,U.Icon("more",16),2); r.More.Opacity=0;
            // The age gives way to the menu's dots under the pointer.
            r.Item.MouseEnter+=delegate { Motion.To(r.More,OpacityProperty,1,Motion.Fast,Motion.Plain); Motion.To(r.Time,OpacityProperty,0,Motion.Fast,Motion.Plain); };
            r.Item.MouseLeave+=delegate { Motion.To(r.More,OpacityProperty,0,Motion.Fast,Motion.Plain); Motion.To(r.Time,OpacityProperty,1,Motion.Fast,Motion.Plain); };
            r.Item.PreviewMouseRightButtonUp+=delegate { SessionMenu(r.Item,r.Session); };
            r.Item.PreviewMouseLeftButtonDown+=(s,e)=>{ if(e.GetPosition(r.Item).X>=r.Item.ActualWidth-31) { e.Handled=true; SessionMenu(r.Item,r.Session); } };
            r.Item.Content=row; return r;
        }
        void Paint(SideRow r,object se,string status) {
            string name=TitleOf(se); bool active=Id(se)==Id(session);
            r.Session=se; r.Title.Text=name; r.Title.Foreground=U.Brush(active?"#F3F2EF":"#BFBFBC"); r.Time.Text=Ago(se);
            r.Item.ToolTip=name; System.Windows.Automation.AutomationProperties.SetName(r.Item,name);
            r.Item.Background=active ? U.Brush("#383837") : Brushes.Transparent;
            string kind=status=="running" || status=="waiting" ? status : J.B(se,"pinned") ? "pin" :
                J.Get(Find("workspaces",J.S(se,"workspaceId")),"worktree")!=null ? "branch" : J.S(se,"kind")=="chat" ? "chat" : "terminal";
            if(kind==r.Kind) return;
            // The mark changes only when its meaning does, so a working session keeps its beat.
            r.Kind=kind;
            r.Mark.Child=kind=="running" ? Motion.Beat("#80ACC9") : kind=="waiting" ? new System.Windows.Shapes.Ellipse { Width=6,Height=6,Fill=U.Brush("#E1A364") } :
                U.Icon(kind,13,kind=="chat" || kind=="terminal" ? "#858582" : "#C3C3C1");
            if(sidePainted) Motion.In(r.Mark,Motion.Fade);
        }
        static void Place(Panel panel,UIElement child,int at) {
            if(at<panel.Children.Count && panel.Children[at]==child) return;
            if(panel.Children.Contains(child)) panel.Children.Remove(child);
            panel.Children.Insert(Math.Min(at,panel.Children.Count),child);
        }
        void RenderRecent() {
            var projects=Projects.ToList(); var list=Sessions.ToList();
            string signature=L.Locale+"/"+Id(session)+"/"+WorkspaceId+"/"+String.Join(";",projects.Select(w=>Id(w)+J.S(w,"name")+J.S(w,"path")))+String.Join(";",list.Select(s=>Id(s)+J.S(s,"title")+J.S(s,"workspaceId")+J.S(s,"pinned")+J.S(s,"updatedAt")+J.S(s,"kind")))+String.Join(";",J.A(state,"threads").Where(t=>J.S(t,"status")!="idle").Select(t=>Id(t)+J.S(t,"status")))+String.Join(",",folded);
            if(signature==recentSignature) return;
            bool relabel=!recentSignature.StartsWith(L.Locale+"/");
            recentSignature=signature;
            if(relabel) { recent.Children.Clear(); sideGroups.Clear(); sideEmpty=null; }
            bool moving=sidePainted && nav.IsVisible && Motion.Enabled;
            // Where every row is now, to carry the ones that stay to where they go.
            var was=new Dictionary<Button,double>();
            if(moving) foreach(var g in sideGroups.Values) foreach(var r in g.Rows.Values) if(r.Item.IsVisible) was[r.Item]=r.Item.TranslatePoint(new Point(),recent).Y;

            if(projects.Count==0) {
                if(sideEmpty==null) sideEmpty=U.Space(NavItem("folderPlus",L.T("打开文件夹","Open folder","Ouvrir un dossier"),PickFolder,"Ctrl+O"),0,1);
                Place(recent,sideEmpty,0);
            } else if(sideEmpty!=null) { recent.Children.Remove(sideEmpty); sideEmpty=null; }
            var parent=J.A(state,"workspaces").ToDictionary(Id,o=>J.S(J.Get(o,"worktree"),"parentId",Id(o)));
            var groups=list.ToLookup(s=>{ string id; return parent.TryGetValue(J.S(s,"workspaceId"),out id)?id:""; });
            var byId=J.A(state,"threads").ToDictionary(Id);
            var arrived=new List<FrameworkElement>();
            int slot=0;
            foreach(var ws in projects) {
                string id=Id(ws); SideGroup g;
                if(sideGroups.TryGetValue(id,out g) && g.Said!=J.S(ws,"name")+"\n"+J.S(ws,"path")) { recent.Children.Remove(g.Root); sideGroups.Remove(id); g=null; }
                if(g==null) { g=NewGroup(ws); sideGroups[id]=g; }
                g.Workspace=ws; g.Rest=id==Id(ParentWorkspace) ? .85 : .4;
                if(!g.Add.IsMouseOver) g.Add.Opacity=g.Rest;
                Place(recent,g.Root,slot++);
                var children=groups[id].ToList(); var wanted=new HashSet<string>(); int n=0;
                foreach(var se in children.Take(10)) {
                    string sid=Id(se); SideRow r; wanted.Add(sid);
                    if(!g.Rows.TryGetValue(sid,out r)) { r=NewRow(se); g.Rows[sid]=r; arrived.Add(r.Item); }
                    object th; string chosen;
                    if(!localTabs.TryGetValue(sid,out chosen)) chosen=J.S(se,"activeThreadId");
                    byId.TryGetValue(chosen,out th);
                    Paint(r,se,J.S(th,"status")); Place(g.Body,r.Item,n++);
                }
                foreach(string gone in g.Rows.Keys.Where(k=>!wanted.Contains(k)).ToList()) { g.Body.Children.Remove(g.Rows[gone].Item); g.Rows.Remove(gone); }
                g.Tail.Children.Clear();
                if(children.Count==0) {
                    var b=U.Button(L.T("开始新会话","Start a session","Commencer une session"),()=>NewChat(g.Workspace)); b.Foreground=U.Brush("#989895"); b.HorizontalAlignment=HorizontalAlignment.Left; g.Tail.Children.Add(U.Space(b,27));
                }
                if(children.Count>10) g.Tail.Children.Add(U.Space(U.Button(L.T("全部 ","All ","Voir les ")+children.Count+L.T(" 个会话"," sessions"," sessions"),delegate { History(false,id); }),22));
                g.Tail.Children.Add(new Border { Height=11 });
                if(g.Fold.IsOpen==folded.Contains(id)) g.Fold.Set(!folded.Contains(id),moving);
            }
            foreach(string gone in sideGroups.Keys.Where(k=>!projects.Any(w=>Id(w)==k)).ToList()) { recent.Children.Remove(sideGroups[gone].Root); sideGroups.Remove(gone); }
            if(moving && was.Count>0) {
                recent.UpdateLayout();
                foreach(var pair in was) if(pair.Key.IsVisible) {
                    double dy=pair.Value-pair.Key.TranslatePoint(new Point(),recent).Y;
                    if(Math.Abs(dy)>.5) Motion.From(pair.Key,0,dy,Motion.Slow,Motion.Out);
                }
            }
            foreach(var item in arrived) Motion.In(item,Motion.Row);
            sidePainted=true;
        }
        string tabsSaid;
        readonly HashSet<string> shownTabs=new HashSet<string>();
        void RenderTabs() {
            // Built again only when the tabs themselves change, and a tab that was already
            // there does not arrive a second time.
            string said=session==null ? "" : L.Locale+"|"+Id(session)+"|"+ThreadId+"|"+String.Join(";",J.A(session,"threadIds").Select(id=>{ var t=Find("threads",id as string); return id+":"+J.S(t,"title")+":"+J.B(t,"closed"); }));
            if (said==tabsSaid) return;
            tabsSaid=said; tabRow.Children.Clear();
            if (session==null) { shownTabs.Clear(); return; }
            var tabs=J.A(session,"threadIds").Select(id=>Find("threads",id as string)).Where(o=>o!=null && !J.B(o,"closed")).ToList();
            if (tabs.Count<2 && J.A(session,"threadIds").Length<2) { shownTabs.Clear(); return; }
            foreach (var th in tabs) {
                var row=U.Row(); var b=U.Button(null,delegate { Run(()=>OpenSession(session,th)); },TitleOf(th));
                var txt=U.Label(TitleOf(th),12.5); txt.MaxWidth=150; b.Content=txt;
                row.Children.Add(b); row.Children.Add(U.Tool("close",L.T("关闭标签页","Close tab","Fermer l’onglet"),()=>CloseTab(th),13));
                var pill=U.Space(U.Box(row,Id(th)==ThreadId?"#30302F":"Transparent",8),0,0,3,4);
                tabRow.Children.Add(pill);
                if (shownTabs.Add(Id(th))) Motion.In(pill,Motion.Tab);
            }
            shownTabs.IntersectWith(tabs.Select(Id));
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
