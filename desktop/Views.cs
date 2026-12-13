using System;
using System.Globalization;
using System.Linq;
using System.Threading.Tasks;
using System.Windows;
using System.Windows.Automation;
using System.Windows.Controls;

namespace SuperCodex {
    internal sealed partial class MainWindow {
        static TextBlock Paragraph(string text) {
            var t=U.Text(text,13.2,"#ADADA9"); t.TextWrapping=TextWrapping.Wrap; TextBlock.SetLineHeight(t,21); return U.Space(t,5,2,5,10);
        }
        static Button Listing(string icon,string title,string hint,Action click,string subtitle=null,double hintWidth=160) {
            var b=U.Button(null,click); b.HorizontalContentAlignment=HorizontalAlignment.Stretch; b.Height=String.IsNullOrEmpty(subtitle)?39:56;
            AutomationProperties.SetName(b,title);
            var g=U.Grid("29 * a"); U.Add(g,U.Icon(icon,17)).HorizontalAlignment=HorizontalAlignment.Left;
            var body=new StackPanel { VerticalAlignment=VerticalAlignment.Center };
            body.Children.Add(U.Label(title));
            if(!String.IsNullOrEmpty(subtitle)) body.Children.Add(U.Space(U.Label(subtitle.Replace('\n',' ').Replace('\r',' '),12,"#A2A29E"),0,3));
            U.Add(g,body,1); var tail=U.Add(g,U.Space(U.Label(hint,12.5,"#AAA9A5"),10),2); tail.MaxWidth=hintWidth; b.Content=g; return b;
        }
        void History(bool search=false,string workspaceFilter="") {
            var body=Dialog(search ? L.T("搜索会话","Search sessions","Rechercher des sessions") : L.T("历史会话","Session history","Historique des sessions"),640);
            var box=U.Input(); box.ToolTip=L.T("输入关键词搜索标题和对话内容","Search titles and messages by keyword","Rechercher un mot dans les titres et les messages"); box.MinHeight=39;
            AutomationProperties.SetName(box,(string)box.ToolTip);
            var counter=Paragraph(L.T("最近的会话","Recent sessions","Sessions récentes")); body.Children.Add(box); body.Children.Add(U.Space(counter,6,12,6,5));
            var list=new StackPanel(); body.Children.Add(list);
            bool opening=true;
            int generation=0; Action lookup=delegate {
                int now=++generation; string query=box.Text.Trim();
                Run(async delegate {
                    object[] items;
                    if(query=="") items=J.A(state,"sessions").OrderByDescending(s=>J.N(s,"updatedAt")).ToArray();
                    else {
                        counter.Text=L.T("正在搜索…","Searching…","Recherche en cours…"); await Task.Delay(220); if(generation!=now || !body.IsLoaded) return;
                        items=J.A(await api.Get("/api/search?q="+J.Q(query)));
                    }
                    if(generation!=now) return;
                    list.Children.Clear(); int count=0;
                    foreach(var item in items) {
                        object se=query=="" ? item : Find("sessions",J.S(item,"sessionId")); if(se==null) continue;
                        var ws=ParentOf(Find("workspaces",J.S(se,"workspaceId"))); if(workspaceFilter!="" && Id(ws)!=workspaceFilter) continue;
                        string detail=J.S(item,"snippet",NameOf(ws,L.T("项目","Project","Projet")));
                        var target=Find("threads",J.S(item,"threadId"));
                        var row=U.Grid("* a"); var label=TitleOf(se);
                        U.Add(row,Listing(J.B(se,"archived")?"archive":"chat",label,Ago(se),delegate { CloseDialog(); Run(()=>OpenSession(se,target)); },detail));
                        var more=U.Add(row,U.Tool("more",L.T("会话选项","Session options","Options de la session"),null),1); more.Click+=delegate { SessionMenu(more,se); };
                        list.Children.Add(row); if(++count==100) break;
                    }
                    if(opening) { opening=false; Cascade(list); }
                    counter.Text=count==0 ? L.T("没有找到匹配的会话","No matching sessions","Aucune session correspondante")
                        : query=="" ? L.T("按最近更新时间排列 · 输入关键词可搜索对话内容","Most recently updated first · Type to search messages","Tri par dernière mise à jour · Saisissez un mot pour rechercher dans les messages")
                        : L.F("找到 {0} 条结果","Results: {0}","Résultats : {0}",count);
                });
            };
            box.TextChanged+=delegate { lookup(); }; lookup(); box.Focus();
        }
        void Help() {
            var pane=Dialog(L.T("键盘快捷键","Keyboard shortcuts","Raccourcis clavier"),510);
            Action<string,string> shortcut=(label,keys)=>{
                var row=U.Grid("* a"); U.Add(row,U.Space(U.Text(label,13.5),0,0,12)).TextWrapping=TextWrapping.Wrap;
                U.Add(row,U.Text(keys,13,"#B4B4B1"),1); pane.Children.Add(U.Space(row,5,7,6,7));
            };
            shortcut(L.T("新建会话","New session","Nouvelle session"),"Ctrl + N");
            shortcut(L.T("新建标签页","New tab","Nouvel onglet"),"Ctrl + T");
            shortcut(L.T("打开文件夹","Open folder","Ouvrir un dossier"),"Ctrl + O");
            shortcut(L.T("在当前对话中查找","Find in conversation","Rechercher dans la conversation"),"Ctrl + F");
            shortcut(L.T("全局搜索","Global search","Recherche globale"),"Ctrl + K");
            shortcut(L.T("切换侧栏","Toggle sidebar","Afficher ou masquer la barre latérale"),"Ctrl + B");
            shortcut(L.T("文件和更改","Files and changes","Fichiers et modifications"),"Ctrl + J");
            shortcut(L.T("选择模型","Select model","Choisir un modèle"),"Alt + M");
            shortcut(L.T("切换计划模式","Toggle plan mode","Activer ou désactiver le mode plan"),L.T("Shift + Tab","Shift + Tab","Maj + Tab"));
            shortcut(L.T("命令与技能","Commands and skills","Commandes et compétences"),"/");
            shortcut(L.T("引用文件或会话","Reference a file or session","Citer un fichier ou une session"),"@");
            shortcut(L.T("换行","Insert a line break","Insérer un saut de ligne"),L.T("Shift + Enter","Shift + Enter","Maj + Entrée"));
            shortcut(L.T("停止任务或退出菜单","Stop task or close menu","Arrêter la tâche ou fermer le menu"),L.T("Esc","Esc","Échap"));
            shortcut(L.T("设置","Settings","Paramètres"),"Ctrl + ,");
            Cascade(pane);
        }
        void Usage() {
            var pane=Dialog(L.T("用量","Usage","Utilisation"),510); var usage=J.Get(state,"usage");
            var culture=CultureInfo.GetCultureInfo(L.Locale);
            pane.Children.Add(U.Space(U.Text(L.F("{0} tokens","{0} tokens","{0} jetons",J.N(usage,"weekTokens").ToString("N0",culture)),26,"#E8E5DE",true),5,8,5,3));
            pane.Children.Add(Paragraph(L.F("本周用量  ·  今日 {0} tokens","This week  ·  Today: {0} tokens","Cette semaine  ·  Aujourd’hui : {0} jetons",J.N(J.Get(usage,"today"),"tokens").ToString("N0",culture))));
            foreach(var m in J.A(usage,"byModel").Take(60)) {
                var row=U.Grid("* a"); U.Add(row,U.Label(J.S(m,"model")+(J.S(m,"provider")==""?"":"  ·  "+J.S(m,"provider")),13.2)); U.Add(row,U.Text(J.N(m,"tokens").ToString("N0",culture),13,"#B8B7B3"),1); pane.Children.Add(U.Space(row,5,8,5,8));
            }
            Cascade(pane);
        }
        void ImportSources() {
            var pane=Dialog(L.T("导入会话","Import sessions","Importer des sessions"),530);
            var note=Paragraph(L.T("正在检查可用的本机会话…","Looking for local sessions…","Recherche de sessions locales…")); pane.Children.Add(note);
            Run(async delegate {
                var sources=J.A(await api.Get("/api/import/sources")).Where(s=>J.B(s,"available")).ToArray();
                note.Text=sources.Length==0 ? L.T("没有发现可导入的本地会话。","No local sessions are available to import.","Aucune session locale à importer.")
                    : L.T("选择来源后可导入单条会话。原始文件不会被修改。","Choose a source to import individual sessions. The original files will not be changed.","Choisissez une source pour importer les sessions une par une. Les fichiers d’origine resteront intacts.");
                int shown=pane.Children.Count;
                foreach(var source in sources) pane.Children.Add(Listing("chat",J.S(source,"label"),J.S(source,"count"),()=>ImportList(source)));
                Cascade(pane,shown,true);
            });
        }
        void ImportList(object source,int offset=0) {
            var pane=Dialog(L.F("{0} · 导入会话","{0} · Import sessions","{0} · Importer des sessions",J.S(source,"label")),610);
            pane.Children.Add(Listing("back",L.T("更换来源","Change source","Changer de source"),"",ImportSources));
            var note=Paragraph(L.T("正在检索…","Loading sessions…","Chargement des sessions…")); pane.Children.Add(note);
            Run(async delegate {
                var page=await api.Get("/api/import/sessions?source="+J.Q(Id(source))+"&limit=40&offset="+offset);
                note.Text=L.F("共 {0} 条会话 · 按原项目路径导入","Sessions: {0} · Imported using the original project paths","Sessions : {0} · Import avec les chemins d’origine des projets",J.N(page,"total"));
                int shown=pane.Children.Count;
                foreach (var item in J.A(page,"sessions")) {
                    var existing=Find("sessions",J.S(item,"importedAs")); Button row=null;
                    row=Listing("chat",TitleOf(item),existing==null ? L.T("导入","Import","Importer") : L.T("打开","Open","Ouvrir"),delegate {
                        if(existing!=null) { CloseDialog(); Run(()=>OpenSession(existing)); return; }
                        if(!Confirm(L.F("导入「{0}」到 Super Codex？","Import “{0}” into Super Codex?","Importer « {0} » dans Super Codex ?",TitleOf(item)))) return;
                        row.IsEnabled=false;
                        Run(async delegate {
                            try {
                                var data=await api.Send("POST","/api/import/sessions",new { sessions=new[]{new { source=Id(source),id=Id(item) }} });
                                var imported=J.A(data,"imported").FirstOrDefault()??J.A(data,"skipped").FirstOrDefault();
                                if(imported==null || J.S(imported,"sessionId")=="") { Notify(J.S(J.A(data,"failed").FirstOrDefault(),"error",L.T("未导入空会话","Empty session skipped","Session vide ignorée"))); return; }
                                await RefreshState(); if(!pane.IsLoaded) return; CloseDialog(); await OpenSession(Find("sessions",J.S(imported,"sessionId")));
                            } finally { row.IsEnabled=true; }
                        });
                    },J.S(item,"cwd")); pane.Children.Add(row);
                }
                if(offset>0) pane.Children.Add(U.Button(L.T("上一页","Previous page","Page précédente"),()=>ImportList(source,offset-40)));
                if(offset+40<J.N(page,"total")) pane.Children.Add(U.Button(L.T("下一页","Next page","Page suivante"),()=>ImportList(source,offset+40)));
                Cascade(pane,shown,true);
            });
        }
    }
}
