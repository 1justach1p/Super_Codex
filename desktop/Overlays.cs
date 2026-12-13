using System;
using System.Collections.Generic;
using System.Linq;
using System.Threading.Tasks;
using System.Windows;
using System.Windows.Controls;
using System.Windows.Input;
using System.Windows.Media;
using System.Windows.Media.Effects;
using System.Windows.Threading;

namespace SuperCodex {
    internal sealed partial class MainWindow {
        sealed class Choice {
            internal string Icon, Title, Hint, Detail, Keywords;
            internal Action Click;
            internal bool Selected, Separator;
            internal Button Button;
            internal TextBlock Caption;
        }
        static Choice Option(string icon,string title,Action click,string hint="",bool selected=false,string detail=null,string keywords="") {
            return new Choice { Icon=icon,Title=title,Hint=hint,Click=click,Selected=selected,Detail=detail,Keywords=keywords };
        }
        static Choice Divider() { return new Choice { Separator=true }; }
        readonly Canvas flyouts=new Canvas { ClipToBounds=true };
        readonly Border fly=U.Box(null,"#303030",14,"#424241"), help=U.Box(null,"#303030",8,"#434342");
        // The dimming behind a dialog fades on its own; the layer that holds the dialog
        // says whether one is open.
        readonly Border scrim=U.Box(null,"#7B000000",0), modalLayer=new Border { Background=Brushes.Transparent };
        Grid flyCard;
        bool flyAbove, flyRight;
        readonly TextBlock detail=U.Text("",13.5,"#E5E5E3");
        readonly StackPanel options=new StackPanel();
        readonly List<Choice> shown=new List<Choice>();
        ScrollViewer menuScroll;
        Grid menuContent;
        FrameworkElement anchor;
        TextBox filter;
        Grid searchField;
        string flyoutKind;
        int highlight=-1;
        double desiredWidth;
        bool DialogOpen { get { return modalLayer.Child!=null; } }
        void BuildOverlays() {
            U.Add(root,scrim); U.Visible(scrim,false); scrim.IsHitTestVisible=false;
            U.Add(root,modalLayer); U.Visible(modalLayer,false); Chrome(modalLayer);
            modalLayer.MouseDown+=(s,e)=>{ if(e.OriginalSource==modalLayer) CloseDialog(); };
            U.Add(root,flyouts); Chrome(flyouts);
            flyCard=U.Lift(fly,21,4,.29); flyouts.Children.Add(flyCard); flyouts.Children.Add(help);
            detail.TextWrapping=TextWrapping.Wrap; detail.MaxWidth=224; TextBlock.SetLineHeight(detail,20);
            help.Child=detail; help.Padding=new Thickness(9,5,9,6); help.IsHitTestVisible=false;
            fly.Padding=new Thickness(6); fly.Child=menuContent=U.Grid("*","a *");
            menuScroll=U.Scroll(options); U.Add(menuContent,menuScroll,0,1);
            fly.SizeChanged+=delegate { PositionFlyout(); }; menuScroll.ScrollChanged+=delegate { PositionHelp(); };
            PreviewMouseDown+=delegate {
                if(flyoutKind==null || fly.IsMouseOver || (flyoutKind=="context" && meterButton.IsMouseOver)) return;
                if((flyoutKind=="command" || flyoutKind=="mention") && input.IsMouseOver) return;
                DismissFlyout();
            };
            HideFlyout();
        }
        // Closed for the app at once. What was on screen leaves as a picture of itself, so
        // the card is free to be filled again straight away (a submenu, the next keystroke).
        void DismissFlyout() {
            if(flyoutKind==null) return;
            if(flyCard.IsVisible) Motion.Ghost(fly,ghosts,Motion.PopOut(flyAbove,flyRight),U.Shadow(21,4,.29));
            HideFlyout();
        }
        void HideFlyout() {
            Motion.Rest(flyCard);
            ringHover.Stop(); ringLeave.Stop(); ringPinned=false;
            if(filter!=null) { menuContent.Children.Remove(searchField); filter=null; searchField=null; }
            flyoutKind=null; anchor=null; highlight=-1; shown.Clear(); options.Children.Clear();
            U.Visible(flyCard,false); U.Visible(help,false);
        }
        void Menu(FrameworkElement target,double width,params Choice[] items) { PopupMenu(target,width,"menu",items); }
        void PopupMenu(FrameworkElement target,double width,string kind,IEnumerable<Choice> source,string query="") {
            HideFlyout(); var all=source.ToList();
            anchor=target; flyoutKind=kind; desiredWidth=width;
            U.Visible(flyCard,true);
            if(kind=="models") {
                filter=U.Input(query); filter.MinHeight=33; filter.BorderThickness=new Thickness(0); filter.Margin=new Thickness(1,1,1,5);
                filter.ToolTip=L.T("搜索模型或供应商","Search models or providers","Rechercher un modèle ou un fournisseur"); System.Windows.Automation.AutomationProperties.SetName(filter,L.T("搜索模型或供应商","Search models or providers","Rechercher un modèle ou un fournisseur"));
                searchField=U.Grid(); U.Add(menuContent,searchField);
                filter.Padding=new Thickness(32,5,9,5); filter.Background=U.Brush("#252524");
                U.Add(searchField,filter);
                U.Add(searchField,U.Space(U.Icon("search",15,"#A6A6A2"),11,0,0,4)).HorizontalAlignment=HorizontalAlignment.Left;
                var hint=U.Add(searchField,U.Space(U.Text(L.T("搜索模型或供应商","Search models or providers","Rechercher un modèle ou un fournisseur"),13.3,"#999996"),33,0,0,4));
                hint.IsHitTestVisible=false; U.Visible(hint,query=="");
                filter.TextChanged+=delegate { if(filter!=null) { U.Visible(hint,filter.Text==""); FilterMenu(all,filter.Text); } };
                filter.Focus(); filter.CaretIndex=filter.Text.Length;

            }
            FilterMenu(all,query);
            if(anchor!=null && ((kind!="command" && kind!="mention") || !suggestionWasVisible)) {
                Motion.In(flyCard,Motion.Pop(flyAbove,flyRight));
                if(help.Visibility==Visibility.Visible) Motion.In(help,Motion.Fade);
            }
        }
        void FilterMenu(List<Choice> all,string query) {
            options.Children.Clear(); shown.Clear(); highlight=-1;
            string[] words=query.ToLowerInvariant().Split(new[]{' '},StringSplitOptions.RemoveEmptyEntries);
            bool cmd=flyoutKind=="command" || flyoutKind=="mention";
            int selected=-1;
            foreach(var choice in all) {
                var item=choice;
                if (!String.IsNullOrEmpty(query) && (item.Separator || !words.All(word=>(item.Title+" "+item.Hint+" "+item.Keywords).ToLowerInvariant().Contains(word)))) continue;
                if (item.Separator) { options.Children.Add(U.Divider()); continue; }
                int i=shown.Count;
                if(i>=100 && !item.Selected && item.Title!=L.T("管理模型服务","Manage providers","Gérer les fournisseurs")) continue;
                shown.Add(item);
                if (item.Selected) selected=i;
                var button=U.Button(null,()=>InvokeChoice(item)); button.HorizontalContentAlignment=HorizontalAlignment.Stretch;
                button.Height=cmd?28:32; button.Padding=new Thickness(10,0,10,0);
                var row=U.Grid("a * a");
                if(!String.IsNullOrEmpty(item.Icon)) U.Add(row,U.Space(U.Icon(item.Icon,17,"#DDDCD9"),0,0,10));
                item.Caption=U.Add(row,U.Label(item.Title,14.6,"#EEEDEB"),1);
                if (item.Title.Length>24) button.ToolTip=item.Title;
                var trail=U.Row(); U.Add(row,trail,2);
                if (item.Hint=="›") trail.Children.Add(U.Icon("right",15,"#B5B5B1"));
                else if (!String.IsNullOrEmpty(item.Hint)) { var suffix=U.Space(U.Label(item.Hint,12.5,"#ACACAA"),8); suffix.MaxWidth=130; trail.Children.Add(suffix); }
                if(item.Selected) trail.Children.Add(U.Space(U.Icon("check",15,"#DADAD7"),8));
                button.Content=row; item.Button=button;
                System.Windows.Automation.AutomationProperties.SetName(button,item.Title);
                button.MouseMove+=delegate { Highlight(i,false); };
                options.Children.Add(button);
            }
            if (shown.Count==0) {
                options.Children.Add(U.Space(U.Text(L.T("没有匹配的模型","No matching models","Aucun modèle correspondant"),13,"#B3B3B0"),10,12,10,12));
                options.Children.Add(U.Button(L.T("管理模型服务","Manage providers","Gérer les fournisseurs"),ShowSettings));
            }
            menuScroll.ScrollToTop(); PositionFlyout();
            if (shown.Count!=0 && flyoutKind!="menu") Highlight(selected>=0 && query==""?selected:0,true);
            Dispatcher.BeginInvoke(DispatcherPriority.Loaded,new Action(PositionFlyout));
        }
        void InvokeChoice(Choice item) {
            if(item==null) return;
            DismissFlyout(); FocusInput(); item.Click();
        }
        void Highlight(int i,bool scroll) {
            if(i<0 || i>=shown.Count || (i==highlight && !scroll)) return;
            if(highlight>=0 && highlight<shown.Count) { var prev=shown[highlight]; prev.Button.Background=Brushes.Transparent; prev.Button.BorderThickness=new Thickness(0); prev.Caption.Foreground=U.Brush("#EEEDEB"); }
            highlight=i;
            var b=shown[i].Button;
            bool blue=flyoutKind=="command" || flyoutKind=="mention";
            b.Background=U.Brush(blue?"#2676CF":"#454544");
            if(blue) { shown[i].Caption.Foreground=Brushes.White; b.BorderThickness=new Thickness(1); b.BorderBrush=U.Brush("#609DE4"); }
            if(scroll) b.BringIntoView(); PositionHelp();
        }
        void PositionFlyout() {
            if (flyoutKind==null || anchor==null || root.ActualWidth<60 || root.ActualHeight<60) return;
            if(!anchor.IsDescendantOf(root)) { HideFlyout(); return; }
            var p=anchor.TranslatePoint(new Point(0,0),root);
            bool completion=flyoutKind=="command" || flyoutKind=="mention";
            double above=p.Y-15, below=root.ActualHeight-p.Y-anchor.ActualHeight-15;
            bool up=completion ? above>135 || above>below : flyoutKind=="context" ? above>200 || above>below : above>=below;
            double available=Math.Max(56,up?above:below);
            fly.Width=Math.Min(desiredWidth,root.ActualWidth-22); fly.MaxHeight=Math.Min(available,completion?295:430);
            fly.Measure(new Size(fly.Width,fly.MaxHeight));
            double x=completion ? p.X+30 : p.X;
            flyAbove=up; flyRight=!completion && (p.X>root.ActualWidth*.53 || flyoutKind=="context");
            if(flyRight) x+=anchor.ActualWidth-fly.Width;
            double y=up?p.Y-fly.DesiredSize.Height-(completion?0:5):p.Y+anchor.ActualHeight+5;
            Canvas.SetLeft(flyCard,Math.Max(9,Math.Min(root.ActualWidth-fly.Width-9,x))); Canvas.SetTop(flyCard,Math.Max(6,y));
            PositionHelp();
        }
        void PositionHelp() {
            U.Visible(help,false);
            if(highlight<0 || highlight>=shown.Count || String.IsNullOrEmpty(shown[highlight].Detail)) return;
            var x=Canvas.GetLeft(flyCard)+fly.Width+5; double room=root.ActualWidth-x-10;
            if (room<135) {
                x=Canvas.GetLeft(flyCard); room=fly.Width;
                detail.Text=shown[highlight].Detail; detail.MaxWidth=room-20; detail.MaxHeight=60;
                U.Visible(help,true); help.Measure(new Size(room,76));
                var top=Canvas.GetTop(flyCard)-help.DesiredSize.Height-4;
                if (top<5) { U.Visible(help,false); shown[highlight].Button.ToolTip=detail.Text; return; }
                Canvas.SetLeft(help,x); Canvas.SetTop(help,top); return;
            }
            var y=Canvas.GetTop(flyCard)+7+highlight*28-menuScroll.VerticalOffset;
            if (y<Canvas.GetTop(flyCard)-3 || y>Canvas.GetTop(flyCard)+fly.MaxHeight) return;
            detail.Text=shown[highlight].Detail; detail.MaxWidth=Math.Min(L.Locale=="fr"?231:210,room-20); detail.MaxHeight=121;
            U.Visible(help,true); help.Measure(new Size(room,143));
            double limit=root.ActualHeight-6;
            if(anchor!=null && Canvas.GetTop(flyCard)<anchor.TranslatePoint(new Point(),root).Y) limit=anchor.TranslatePoint(new Point(),root).Y-3;
            Canvas.SetLeft(help,x); Canvas.SetTop(help,Math.Max(8,Math.Min(limit-help.DesiredSize.Height,y)));
        }
        bool HandleOverlayKeys(KeyEventArgs e) {
            if(flyoutKind!=null) {
                if(e.Key==Key.Escape) { DismissFlyout(); FocusInput(); return true; }
                if(shown.Count==0) return false;
                if(e.Key==Key.Up || e.Key==Key.Down) {
                    int n=e.Key==Key.Down?1:-1;
                    Highlight(highlight<0?(n==1?0:shown.Count-1):(highlight+shown.Count+n)%shown.Count,true); return true;
                }
                if(e.Key==Key.Tab && Keyboard.Modifiers==ModifierKeys.None && flyoutKind=="command" && highlight>=0) { string command=shown[highlight].Title; HideFlyout(); SetInput("/"+command+" "); return true; }
                if((e.Key==Key.Enter || e.Key==Key.Tab) && highlight>=0 && Keyboard.Modifiers==ModifierKeys.None) { InvokeChoice(shown[highlight]); return true; }
            } else if(DialogOpen && e.Key==Key.Escape) { CloseDialog(); return true; }
            return false;
        }
        void CloseDialog() {
            var card=modalLayer.Child as Grid;
            if(card!=null) {
                Motion.Ghost((FrameworkElement)card.Children[1],ghosts,Motion.ModalOut,U.Shadow(54,20,.5));
                Motion.Leave(scrim,Motion.Fade,delegate { U.Visible(scrim,false); });
            }
            modalLayer.Child=null; U.Visible(modalLayer,false); FocusInput();
        }
        StackPanel Dialog(string titleText,double width=500) {
            HideFlyout();
            var panel=U.Grid("*","a *"); var top=U.Grid("* a"); U.Add(top,U.Text(titleText,17,"#EEEDEA",true)); U.Add(top,U.Tool("close",L.T("关闭","Close","Fermer"),CloseDialog),1);
            U.Add(panel,U.Space(top,4,0,0,12)); var body=new StackPanel(); U.Add(panel,U.Scroll(body),0,1);
            var box=U.Box(panel,"#252524",18,"#414140"); box.Padding=new Thickness(18);
            var card=U.Lift(box,54,20,.5); card.MaxWidth=width; card.Margin=new Thickness(22,40,22,34); card.VerticalAlignment=VerticalAlignment.Center;
            // A dialog that replaces another (the next step of the same task) only swaps its content.
            bool next=modalLayer.Child!=null; dialogFresh=!next;
            modalLayer.Child=card; U.Visible(modalLayer,true); KeyboardNavigation.SetTabNavigation(box,KeyboardNavigationMode.Cycle);
            box.Focusable=true; box.Focus();
            if(next) Motion.In(card,Motion.Swap);
            else { U.Visible(scrim,true); Motion.In(scrim,Motion.Fade); Motion.In(card,Motion.Modal); }
            return body;
        }
        bool dialogFresh;
        // Rows of a dialog come in one after another: those it opens with only when the
        // dialog itself has just opened, those it fetches whenever they arrive.
        void Cascade(Panel pane,int from=0,bool fetched=false) {
            if(fetched || dialogFresh) Motion.Stagger(pane.Children.OfType<FrameworkElement>().Skip(from),Motion.Item,18,12,fetched?0:70);
        }
        void Prompt(string label,string initial,Action<string> accept) {
            var pane=Dialog(label,440); var fieldBox=U.Input(initial); pane.Children.Add(fieldBox);
            Action ok=delegate { string value=fieldBox.Text.Trim(); if(value!="") { CloseDialog(); accept(value); } };
            var action=U.Button(L.T("确定","OK","OK"),ok); action.Background=U.Brush("#985335"); action.Width=76; action.HorizontalAlignment=HorizontalAlignment.Right;
            pane.Children.Add(U.Space(action,0,14)); fieldBox.KeyDown+=(s,e)=>{ if(e.Key==Key.Return) { e.Handled=true; ok(); } };
            fieldBox.Focus(); fieldBox.SelectAll();
        }
        void AppMenu(FrameworkElement target) {
            Menu(target,L.Locale=="zh-CN"?258:312,
                Option("settings",L.T("设置","Settings","Paramètres"),ShowGeneral,"Ctrl+,"),
                Option("meter",L.T("使用量","Usage","Utilisation"),Usage),
                Option("globe",L.T("语言","Language","Langue"),()=>LanguageMenu(target),"›"),
                Option("type",L.T("字体与外观","Fonts and appearance","Polices et apparence"),ShowGeneral),
                Option("help",L.T("帮助","Help","Aide"),Help,"›"),Divider(),
                Option("box",L.T("模型服务","Model providers","Fournisseurs de modèles"),ShowSettings),
                Option("folderPlus",L.T("打开文件夹","Open folder","Ouvrir un dossier"),PickFolder,"Ctrl+O"),Option("upload",L.T("导入会话","Import sessions","Importer des sessions"),ImportSources),Option("history",L.T("历史记录","History","Historique"),delegate { History(); }),Option("laptop",L.T("远程访问","Remote access","Accès à distance"),Remote),Divider(),Option("appClose",L.T("退出 Super Codex","Quit Super Codex","Quitter Super Codex"),Close,"Alt+F4"));
        }
        void WorkspaceMenu(FrameworkElement target,object ws) {
            string url="/api/workspaces/"+J.Q(Id(ws));
            Menu(target,L.Locale=="zh-CN"?220:294,Option("edit",L.T("新建会话","New session","Nouvelle session"),()=>StartMode(false,ws)),Option("chat",L.T("新建对话（不使用工具）","New chat (no tools)","Discussion sans outils"),()=>StartMode(true,ws)),Option("history",L.T("项目会话","Project sessions","Sessions du projet"),()=>History(false,Id(ws))),
                Option("copy",L.T("复制路径","Copy path","Copier le chemin"),()=>Copy(J.S(ws,"path"))),Option("folder",L.T("重命名项目","Rename project","Renommer le projet"),()=>Prompt(L.T("重命名项目","Rename project","Renommer le projet"),J.S(ws,"name"),s=>Run(()=>api.Send("PATCH",url,new { name=s })))));
        }
        void SessionMenu(FrameworkElement target,object se) {
            bool pinned=J.B(se,"pinned"), archived=J.B(se,"archived");
            string url="/api/sessions/"+J.Q(Id(se));
            Menu(target,L.Locale=="zh-CN"?220:294,Option("pin",pinned?L.T("取消置顶","Unpin","Désépingler"):L.T("置顶","Pin","Épingler"),()=>Run(()=>api.Send("PATCH",url,new { pinned=!pinned }))),
                Option("edit",L.T("重命名","Rename","Renommer"),()=>Rename(se)),Option("plus",L.T("新建标签页","New tab","Nouvel onglet"),delegate { Run(async delegate { if (Id(session)!=Id(se)) await OpenSession(se); if(Id(session)==Id(se)) AddTab(); }); },"Ctrl+T"),
                Option("archive",archived?L.T("取消归档","Unarchive","Désarchiver"):L.T("归档","Archive","Archiver"),delegate {
                    if (!archived && J.S(se,"worktreeId")!="" && !Confirm(L.T("归档后会清理此会话的工作树，是否继续？","Archiving will clean up the worktree for this session. Continue?","L’archivage supprimera le worktree de cette session. Continuer ?"))) return;
                    Run(async delegate { await api.Send("PATCH",url,new { archived=!archived }); if(!archived && Id(session)==Id(se)) NewChat(ParentWorkspace); });
                }),Divider(),Option("trash",L.T("删除会话","Delete session","Supprimer la session"),delegate { if(Confirm(L.T("确定永久删除「","Permanently delete “","Supprimer définitivement « ")+TitleOf(se)+L.T("」和其中的所有对话？","” and all its conversations?"," » et toutes ses conversations ?"))) Run(()=>api.Send("DELETE",url)); }));
        }
        void Rename(object se,string initial="") {
            if(se==null) return;
            Action<string> change=name=>Run(async delegate {
                await api.Send("PATCH","/api/sessions/"+J.Q(Id(se)),new { title=name });
                if(J.A(se,"threadIds").Length==1) await api.Send("PATCH","/api/threads/"+J.Q((string)J.A(se,"threadIds")[0]),new { title=name });
            });
            if(initial!="") change(initial); else Prompt(L.T("重命名会话","Rename session","Renommer la session"),TitleOf(se),change);
        }
        void Copy(string value) { try { Clipboard.SetText(value); Notify(L.T("已复制","Copied","Copié")); } catch { Notify(L.T("剪贴板暂时不可用","Clipboard unavailable","Presse-papiers indisponible")); } }
    }
}
