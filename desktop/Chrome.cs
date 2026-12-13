using System;
using System.IO;
using System.Linq;
using System.Reflection;
using System.Windows;
using System.Windows.Automation;
using System.Windows.Controls;
using System.Windows.Input;
using System.Windows.Markup;
using System.Windows.Media;
using System.Windows.Media.Animation;
using System.Windows.Threading;

namespace SuperCodex {
    internal static partial class U {
        // An irregular, hand-set clay sun for the welcome heading. Keep the product's
        // own name, launcher and icon rather than passing this off as another app.
        internal static FrameworkElement Spark(double side) {
            var art=new Canvas { Width=44,Height=44 };
            double[] arms={20,17,21,16,20,18,21,16,20,19,17,20,16,21,17,20};
            for(int i=0;i<arms.Length;i++) {
                double a=(i*360d/arms.Length+4+(i%3-1)*2.8)*Math.PI/180;
                double dx=Math.Cos(a),dy=Math.Sin(a),n=arms[i];
                var ray=new System.Windows.Shapes.Line { X1=22-dx*1.4,Y1=22-dy*1.4,X2=22+dx*n,Y2=22+dy*n,
                    Stroke=Brush("#D97757"), StrokeThickness=i%3==0?3.6:3.1, StrokeStartLineCap=PenLineCap.Round, StrokeEndLineCap=PenLineCap.Round };
                art.Children.Add(ray);
            }
            return new Viewbox { Child=art,Height=side,Width=side,VerticalAlignment=VerticalAlignment.Center,SnapsToDevicePixels=false,IsHitTestVisible=false };
        }
    }
    internal sealed partial class SettingsPanel {
        internal void OpenFontPreview() {
            if (previewFont!=null) FontDialog(previewFont,false,true);
        }
    }
    internal sealed partial class MainWindow {
        readonly StackPanel links=new StackPanel();
        readonly Border segment=new Border { CornerRadius=new CornerRadius(8), BorderThickness=new Thickness(1) };
        Button chatMode,codeMode;
        bool draftChat;
        string appearanceKey;
        ResourceDictionary appearanceStyles;

        void LoadTheme() {
            var resources=Application.Current.Resources.MergedDictionaries;
            using (var theme=Assembly.GetExecutingAssembly().GetManifestResourceStream("Theme.xaml"))
            using (var reader=new StreamReader(theme)) {
                var markup=U.ThemeMarkup(reader.ReadToEnd());
                if(!Motion.Enabled) markup=markup.Replace("0:0:0.09","0:0:0").Replace("0:0:0.12","0:0:0");
                var next=(ResourceDictionary)XamlReader.Parse(markup);
                if(appearanceStyles!=null) resources.Remove(appearanceStyles);
                resources.Add(next); appearanceStyles=next;
            }
        }
        static void Tip(UIElement control,string label) {
            ToolTipService.SetToolTip(control,label); AutomationProperties.SetName(control,label);
        }
        void LocalizeSide() {
            links.Children.Clear(); footer.Children.Clear(); recentSignature="";
            var brand=U.Grid("* a"); brand.Margin=new Thickness(11,5,10,0);
            menuButton=U.Button(null,delegate { AppMenu(menuButton); },"Super Codex"); menuButton.Height=34; menuButton.HorizontalAlignment=HorizontalAlignment.Left;
            menuButton.Content=U.Row(U.Space(U.Text("Super Codex",17,"#F3F2EF",true),0,0,7),U.Icon("down",13,"#A4A4A1"));
            U.Add(brand,menuButton); Chrome(menuButton);
            var collapse=U.Tool("sidebar",L.T("收起侧栏  Ctrl+B","Hide sidebar  Ctrl+B","Masquer la barre latérale  Ctrl+B"),ToggleSide,17);
            U.Add(brand,collapse,1); Chrome(collapse); leftTop.Child=brand;
            var rail=U.Grid("* *"); rail.Height=32;
            segment.Background=U.Brush("#383837"); segment.BorderBrush=U.Brush("#484846");
            if(segment.Parent!=null) ((Grid)segment.Parent).Children.Remove(segment);
            U.Add(rail,segment);
            chatMode=U.Button(null,delegate { StartMode(true,ParentWorkspace); },L.T("对话 · 不使用工具","Chat without tools","Discussion sans outils"));
            codeMode=U.Button(null,delegate { StartMode(false,ParentWorkspace); },L.T("编程 · 使用项目工具","Code with project tools","Coder avec les outils du projet"));
            chatMode.Padding=codeMode.Padding=new Thickness(3,0,3,0);
            U.Add(rail,chatMode); U.Add(rail,codeMode,1);
            var track=U.Box(rail,"#222221",10,"#2B2B2A"); track.Padding=new Thickness(1);
            links.Children.Add(U.Space(track,4,1,4,13)); RefreshMode(false);
            newButton=NavItem("edit",L.T("新建会话","New session","Nouvelle session"),delegate { NewChat(ParentWorkspace); },"Ctrl+N");
            links.Children.Add(newButton);
            links.Children.Add(NavItem("search",L.T("搜索","Search","Rechercher"),delegate { History(true); },"Ctrl+K"));
            links.Children.Add(NavItem("history",L.T("历史记录","History","Historique"),delegate { History(); }));
            links.Children.Add(NavItem("clock",L.T("计划任务","Scheduled","Planifications"),Schedules));
            var section=U.Grid("* a a"); section.Margin=new Thickness(10,18,0,5);
            U.Add(section,U.Text(L.T("项目","Projects","Projets"),13,"#989895",true));
            var sort=U.Tool("sliders",L.T("项目选项","Project options","Options des projets"),null,15);
            sort.Click+=delegate {
                Menu(sort,236,Option("folderPlus",L.T("打开文件夹","Open folder","Ouvrir un dossier"),PickFolder,"Ctrl+O"),
                    Option("down",L.T("展开全部","Expand all","Tout développer"),()=>FoldAll(false)),
                    Option("right",L.T("折叠全部","Collapse all","Tout réduire"),()=>FoldAll(true)));
            };
            U.Add(section,sort,1); U.Add(section,U.Tool("plus",L.T("打开文件夹  Ctrl+O","Open folder  Ctrl+O","Ouvrir un dossier  Ctrl+O"),PickFolder,17),2);
            links.Children.Add(section);
            userButton=U.Button(null,delegate { AppMenu(userButton); },L.T("设置、用量与更多","Settings, usage and more","Paramètres, utilisation et plus"));
            userButton.HorizontalContentAlignment=HorizontalAlignment.Stretch;userButton.Height=44; userButton.Padding=new Thickness(7,0,9,0);
            var user=U.Grid("a * a");
            string account=Environment.UserName;
            var initial=U.Box(U.Text(account.Length==0?"S":account.Substring(0,1).ToUpperInvariant(),14,"#F1EEE9",true),"#494948",15);
            initial.Width=initial.Height=29;initial.HorizontalAlignment=HorizontalAlignment.Left;((TextBlock)initial.Child).TextAlignment=TextAlignment.Center;
            U.Add(user,initial); U.Add(user,U.Space(U.Label(account,14,"#E8E8E6",true),10,0,7),1);U.Add(user,U.Icon("more",17,"#B3B3AF"),2);
            userButton.Content=user;
            var bottom=U.Grid("* a"); U.Add(bottom,userButton); U.Add(bottom,U.Tool("settings",L.T("设置  Ctrl+,","Settings  Ctrl+,","Paramètres  Ctrl+,"),ShowGeneral,17),1);
            footer.Children.Add(U.Space(U.Divider(),7,8,7,6)); footer.Children.Add(bottom);
        }
        void FoldAll(bool hide) {
            folded.Clear(); if(hide) foreach(var ws in Projects) folded.Add(Id(ws));
            recentSignature=""; RenderRecent();
        }
        string modeKey;
        void RefreshMode(bool animate) {
            bool on=IsChat;
            var key=L.Locale+"/"+on+"/"+U.InterfaceSize;
            if(modeKey!=key || !chatMode.HasContent) {
                chatMode.Content=U.Row(U.Space(U.Icon("chat",15,on?"#E8E8E6":"#ACACA9"),0,0,6),U.Text(L.T("对话","Chat","Discussion"),13.5,on?"#F0EFEC":"#ACACA9",on));
                codeMode.Content=U.Row(U.Space(U.Icon("code",16,!on?"#E8E8E6":"#ACACA9"),0,0,6),U.Text(L.T("编程","Code","Code"),13.5,!on?"#F0EFEC":"#ACACA9",!on));
                modeKey=key;
            }
            int old=Grid.GetColumn(segment); Grid.SetColumn(segment,on?0:1);
            if(animate && old!=Grid.GetColumn(segment)) Motion.Slide(segment,(on?1:-1)*segment.ActualWidth,120);
            if (header!=null) header.Text=on?L.T("有什么可以帮你的？","How can I help you today?","Comment puis-je vous aider ?"):L.T("今天想做点什么？","What should we work on?","Sur quoi travaillons-nous ?");
        }
        void StartMode(bool chatOnly,object ws) {
            if(!ready || sending || savingSelection || uploads>0) return;
            if(chatOnly && !CloseProject()) return;
            if(!Leave(ws)) return;
            draftChat=chatOnly; draftModel=null; draftPermission=null; draftEffort=null; draftPlan=draftFast=useTree=false; baseBranch="";
            RefreshMode(true); LoadDraft(); RenderChrome(); LoadGit(); FocusInput(); Run(PullThread);
        }
        void LanguageMenu(FrameworkElement target) {
            var lang=J.S(Settings,"locale","auto");
            Menu(target,232,Option("back",L.T("语言","Language","Langue"),()=>AppMenu(target)),Divider(),
                Option(null,L.T("跟随系统","System default","Selon le système"),()=>SwitchLanguage("auto"),"",lang=="auto"),
                Option(null,"简体中文",()=>SwitchLanguage("zh-CN"),"",lang=="zh-CN"),
                Option(null,"English",()=>SwitchLanguage("en"),"",lang=="en"),
                Option(null,"Français",()=>SwitchLanguage("fr"),"",lang=="fr"));
        }
        void SwitchLanguage(string locale) {
            if (capture) return;
            Run(async delegate {
                var updated=await api.Send("PATCH","/api/settings",new { locale=locale });
                Set(state,"settings",updated); ApplyAppearance(); RenderChrome(); FocusInput();
            });
        }
        void ApplyAppearance() {
            if(Settings==null || stopping) return;
            string locale=L.Resolve(J.S(Settings,"locale","auto"));
            bool light=U.IsLight(J.S(Settings,"theme","dark"));
            string key=J.Json(new object[]{locale,light,J.S(Settings,"fontFamily"),J.S(Settings,"proseFontFamily"),J.S(Settings,"codeFontFamily"),J.N(Settings,"fontSize"),J.N(Settings,"codeFontSize")});
            if (key==appearanceKey) return;
            var settings=settingsHost.Child as SettingsPanel;
            if (settings!=null && !settings.CanRefresh) return;
            bool paletteChanged=light!=U.Light;
            L.SetLanguage(locale); U.Preferences(Settings,light); appearanceKey=key;
            if(paletteChanged) LoadTheme();
            Language=XmlLanguage.GetLanguage(L.Locale); FontFamily=U.Font; FontSize=U.LabelSize(14);
            HideFlyout(); LocalizeSide();
            ribbonKey=null; descriptions=CommandDescriptions(); commandCache=null; pendingCommands=null; suggestion++;
            header.FontFamily=J.S(Settings,"proseFontFamily")==""?U.StackFont(U.SerifStack,false):U.ProseFont;
            header.Foreground=U.Brush("#F1EEE9"); header.FontWeight=FontWeights.Normal;
            input.FontFamily=placeholder.FontFamily=U.Font; input.FontSize=placeholder.FontSize=Math.Max(15.5,U.InterfaceSize+2);
            TextBlock.SetLineHeight(input,Math.Ceiling(input.FontSize*1.45));
            Tip(attach,L.T("添加附件、引用文件或使用命令","Add files, references or commands","Ajouter des fichiers, des références ou des commandes"));
            Tip(voice,L.T("语音输入","Dictate","Dicter"));
            Tip(effortButton,L.T("推理强度","Reasoning effort","Effort de raisonnement"));
            Tip(permissionButton,L.T("权限模式","Permissions","Autorisations"));
            Tip(sidebarToggle,L.T("展开侧栏  Ctrl+B","Show sidebar  Ctrl+B","Afficher la barre latérale  Ctrl+B"));
            Tip(sessionOptions,L.T("会话选项","Session options","Options de session"));
            var commitLabel=L.T("提交","Commit","Commit");
            commitButton.Content=U.Row(U.Space(U.Icon("branch",14),0,0,6),U.Text(commitLabel,13.3,"#E8E8E6",true));
            Tip(commitButton,L.T("查看更改并选择要提交的文件","Review changes and select files to commit","Examiner les modifications et sélectionner les fichiers du commit"));
            Tip(diffButton,L.T("查看更改","Review changes","Examiner les modifications"));
            Tip(fileButton,L.T("文件和更改  Ctrl+J","Files and changes  Ctrl+J","Fichiers et modifications  Ctrl+J"));
            Tip(topLeft.Children[1],L.T("新建会话  Ctrl+N","New session  Ctrl+N","Nouvelle session  Ctrl+N"));
            Tip(topRight.Children[3],L.T("最小化","Minimize","Réduire")); Tip(maximize,L.T("最大化 / 还原","Maximize / Restore","Agrandir / Restaurer"));
            Tip(topRight.Children[5],L.T("关闭","Close","Fermer"));
            AutomationProperties.SetName(input,L.T("消息","Message","Message"));
            ringKey=null; sendStop=micStop=null;
            starters.Children.Clear();
            Starter("book",L.T("讲解这个代码库","Explain codebase","Expliquer le code"),L.T("请解释这个代码库的结构和运行方式。","Explain the structure of this codebase and how to run it.","Explique la structure du projet et comment l’exécuter."));
            Starter("bug",L.T("查找并修复问题","Fix a bug","Corriger un bug"),L.T("找出并修复一个 bug，再验证修复。","Find and fix a bug, then verify the fix.","Trouve et corrige un bug, puis vérifie la correction."));
            Starter("code",L.T("补充测试","Write tests","Écrire des tests"),L.T("为最近的改动编写测试并运行。","Write and run tests for recent changes.","Écris et exécute des tests pour les dernières modifications."));
            Starter("file",L.T("创建 AGENTS.md","Create AGENTS.md","Créer AGENTS.md"),L.T("为此项目创建 AGENTS.md 文件。","Create an AGENTS.md for this project.","Crée un fichier AGENTS.md pour ce projet."));
            DrawAttachments(); transcript.RefreshAppearance();
            if(project!=null && project.CanRefresh) {
                var previous=project;
                project=new ProjectPanel(api,workspace,delegate { CloseProject(); },Notify);
                rightHost.Child=project; project.RestoreView(previous);
            }
            if (settings!=null) {
                string pageKey=settings.PageKey;
                var fresh=new SettingsPanel(api,state,CloseSettings,delegate { Run(RefreshState); },Notify);
                settingsHost.Child=fresh; if(pageKey!="Models") fresh.OpenPage(pageKey); fresh.Focus();
            }
        }
    }
}
