using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.IO;
using System.Linq;
using System.Reflection;
using System.Threading;
using System.Threading.Tasks;
using System.Windows;
using System.Windows.Automation;
using System.Windows.Controls;
using System.Windows.Input;
using System.Windows.Markup;
using System.Windows.Media;
using System.Windows.Media.Imaging;
using System.Windows.Shell;
using System.Windows.Threading;

namespace SuperCodex {
    internal sealed partial class MainWindow : Window {
        readonly string home;
        readonly bool capture = !String.IsNullOrEmpty(Program.Capture);
        readonly Service service;
        readonly RegisteredWaitHandle activation;
        Api api;
        bool stopping, stopped, ready, sideHidden, forceSide, connected, attached;
        readonly Grid root = U.Grid(), shell=U.Grid("250 * a", "46 *"), chat=U.Grid("*","a * a"), title=U.Grid("a * a"), nav=U.Grid("*","a * a");
        readonly Border leftTop=new Border(), rightHost=new Border(), settingsHost=new Border();
        readonly Border loading=U.Box(null,"#191919",0), toast=U.Box(null,"#383837",10,"#4A4A49");
        readonly TextBlock toastText=U.Text("",13), status=U.Text(L.T("正在连接本地服务…","Connecting to the local service…","Connexion au service local…"),14,"#B1B0AC");
        readonly StackPanel recent=new StackPanel(), topLeft=U.Row(), topRight=U.Row(), tabRow=U.Row(), footer=new StackPanel();
        readonly Border page=U.Box(null,"#191919",0);
        readonly TextBlock crumb=U.Label("",13.5,"#D6D6D3",true);
        readonly Transcript transcript=new Transcript();
        readonly Grid welcome=U.Grid("*","a a a"), composer=U.Grid("*","a a a a");
        readonly DispatcherTimer toastTimer=new DispatcherTimer { Interval=TimeSpan.FromSeconds(4) };
        readonly DispatcherTimer refreshTimer=new DispatcherTimer { Interval=TimeSpan.FromMilliseconds(120) };
        Button commitButton, maximize, sidebarToggle, menuButton, userButton, fileButton, newButton, diffButton, sessionOptions;
        ProjectPanel project;
        string lastProject="";
        bool minimizedFromMax;

        internal MainWindow(string home, string[] args, EventWaitHandle wake) {
            this.home=home;
            service=new Service(home,args);
            LoadTheme();
            Title="Super Codex"; FontFamily=U.Font; FontSize=14;
            Background=U.Brush("#191919"); Foreground=U.Brush("#E8E8E6");
            UseLayoutRounding=true; TextOptions.SetTextFormattingMode(this,TextFormattingMode.Ideal);
            TextOptions.SetTextRenderingMode(this,TextRenderingMode.Grayscale);
            WindowStartupLocation=WindowStartupLocation.CenterScreen;
            Width=Math.Min(1344,SystemParameters.WorkArea.Width*.92); Height=Math.Min(882,SystemParameters.WorkArea.Height*.92);
            MinWidth=540; MinHeight=400;
            WindowChrome.SetWindowChrome(this,new WindowChrome { CaptionHeight=43, GlassFrameThickness=new Thickness(0), CornerRadius=new CornerRadius(0), ResizeBorderThickness=new Thickness(5), UseAeroCaptionButtons=false });
            if (capture) {
                ShowInTaskbar=false; ShowActivated=false; Opacity=0; MinWidth=MinHeight=0;
                Width=Setting("SC_WINDOW_WIDTH",1320,400,4096); Height=Setting("SC_WINDOW_HEIGHT",840,340,4096);
            } else RestorePlacement();
            root.Background=Background; Content=root;
            U.Add(root,shell);
            BuildShell(); BuildComposer(); BuildOverlays(); ConnectContext();
            Activated+=delegate { if (ready && !stopping && J.S(Settings,"theme")=="system") ApplyAppearance(); };
            var splash=U.Grid(); U.Add(root,splash); U.Add(splash,loading);
            var exit=Caption("appClose",L.T("关闭","Close","Fermer"),Close); exit.HorizontalAlignment=HorizontalAlignment.Right; exit.VerticalAlignment=VerticalAlignment.Top;
            U.Add(splash,exit); Chrome(exit);
            loading.IsVisibleChanged+=delegate { if (loading.Visibility==Visibility.Collapsed) U.Visible(splash,false); };
            status.TextWrapping=TextWrapping.Wrap; status.MaxWidth=520; status.TextAlignment=TextAlignment.Center;
            var start=new StackPanel { HorizontalAlignment=HorizontalAlignment.Center, VerticalAlignment=VerticalAlignment.Center };
            start.Children.Add(U.Mark(36)); start.Children.Add(U.Space(status,0,18)); loading.Child=start;
            toast.VerticalAlignment=VerticalAlignment.Top; toast.HorizontalAlignment=HorizontalAlignment.Center; toast.Margin=new Thickness(12,54,12,0);
            toast.Padding=new Thickness(14,9,14,9); toastText.TextWrapping=TextWrapping.Wrap; toastText.MaxWidth=580; toast.Child=toastText;
            U.Add(root,toast); U.Visible(toast,false); toastTimer.Tick+=delegate { toastTimer.Stop(); U.Visible(toast,false); };
            toast.MouseDown+=delegate { U.Visible(toast,false); };
            refreshTimer.Tick+=delegate { refreshTimer.Stop(); RenderChrome(); };
            SizeChanged+=delegate { LayoutShell(); PositionFlyout(); };
            StateChanged+=delegate { LayoutShell(); };
            Deactivated+=delegate { if (!capture && flyoutKind!="command") HideFlyout(); };
            PreviewKeyDown+=Shortcuts;
            Loaded+=async delegate { await Connect(); };
            activation=ThreadPool.RegisterWaitForSingleObject(wake,delegate {
                Dispatcher.BeginInvoke(new Action(delegate {
                    if (stopping) return;
                    if (WindowState==WindowState.Minimized) WindowState=minimizedFromMax ? WindowState.Maximized : WindowState.Normal;
                    Activate();
                }));
            },null,Timeout.Infinite,false);
        }

        static int Setting(string key,int fallback,int min,int max) {
            int n; return Int32.TryParse(Environment.GetEnvironmentVariable(key),out n) ? Math.Max(min,Math.Min(max,n)) : fallback;
        }
        string PlacementPath { get { return Path.Combine(home,"runtime","wpf-window.json"); } }
        void RestorePlacement() {
            try {
                object p=J.Parse(File.ReadAllText(PlacementPath));
                sideHidden=J.B(p,"sidebarHidden"); lastProject=J.S(p,"workspace"); draftChat=J.B(p,"chatMode");
                var r=new Rect(J.N(p,"left"),J.N(p,"top"),J.N(p,"width"),J.N(p,"height"));
                if (r.Width<MinWidth || r.Height<MinHeight || r.Width>16384 || r.Height>16384) return;
                if (r.Right < SystemParameters.VirtualScreenLeft+150 || r.Left > SystemParameters.VirtualScreenLeft+SystemParameters.VirtualScreenWidth-150 || r.Top<SystemParameters.VirtualScreenTop-12 || r.Top>SystemParameters.VirtualScreenTop+SystemParameters.VirtualScreenHeight-60) return;
                WindowStartupLocation=WindowStartupLocation.Manual;
                Left=r.Left; Top=r.Top; Width=r.Width; Height=r.Height;
                if (J.B(p,"max")) WindowState=WindowState.Maximized;
            } catch { /* first launch without a saved placement */ }
        }
        void SavePlacement() {
            Rect r=RestoreBounds;
            try { WriteAtomic(PlacementPath,J.Json(new { left=(int)r.X, top=(int)r.Y, width=(int)r.Width, height=(int)r.Height,
                max=WindowState==WindowState.Maximized || (WindowState==WindowState.Minimized && minimizedFromMax), sidebarHidden=sideHidden, workspace=Id(ParentWorkspace), chatMode=draftChat })); } catch (Exception) { }
        }
        static void WriteAtomic(string path,string text) {
            Directory.CreateDirectory(Path.GetDirectoryName(path));
            string temp=path+"."+Guid.NewGuid().ToString("N")+".tmp";
            try {
                File.WriteAllText(temp,text);
                if (File.Exists(path)) File.Replace(temp,path,null); else File.Move(temp,path);
            } finally { if (File.Exists(temp)) File.Delete(temp); }
        }
        async Task Connect() {
            try {
                api=await service.ConnectAsync();
                if (stopping) return;
                api.Event+=Receive; api.Connected+=ConnectionChanged;
                try { state=await api.Get("/api/bootstrap"); }
                catch (ApiException ex) {
                    if (ex.Status!=401 || capture) throw;
                }
                if(state==null) state=await PairDesktop();
                if (stopping) return;
                ApplyAppearance(); ready=true; LoadDrafts();
                NewChat(Find("workspaces",lastProject)??Projects.FirstOrDefault(),false);
                U.Visible(loading,false);
                api.Listen();
                FocusInput();
                if (capture) await CaptureWindow();
            } catch (Exception error) {
                if (stopping) return;
                Program.ExitCode=1;
                if (capture) { Console.Error.WriteLine(error); Close(); return; }
                status.Text=L.T("无法连接本地服务\n\n","Could not connect to the local service\n\n","Connexion au service local impossible\n\n")+error.Message+L.T("\n\n日志：","\n\nLog: ","\n\nJournal : ")+Path.Combine(home,"logs","server.log");
                U.Visible(loading,true);
            }
        }
        async Task CaptureWindow() {
            // Exercise the same controls as the interactive app. No script, URL, or arbitrary action is accepted.
            string view=Environment.GetEnvironmentVariable("SC_WINDOW_VIEW")??"";
            if (view=="thread" || view=="commands" || view=="files" || view=="changes" || view=="context") {
                var last=Sessions.FirstOrDefault(); if (last!=null) await OpenSession(last);
            }
            if (view=="context") ShowContext(true);
            if (view=="commands") SetInput("/compact");
            if (view=="appearance" || view=="fonts") {
                ShowGeneral();
                if(view=="fonts") ((SettingsPanel)settingsHost.Child).OpenFontPreview();
            }
            if (view=="language") LanguageMenu(userButton);
            if (view=="models") OpenModels();
            if (view=="menu") AppMenu(userButton);
            if (view=="settings") ShowSettings();
            if (view=="files") ShowProject();
            if (view=="changes") ShowProject(null,true);
            if (view=="history") History();
            if (view=="schedule") EditSchedule(null);
            if (view=="chat") StartMode(true,ParentWorkspace);
            await Task.Delay(Setting("SC_WINDOW_DELAY",630,0,30000));
            if (stopping) return;
            root.UpdateLayout(); PositionFlyout(); root.UpdateLayout();
            int scale=Setting("SC_WINDOW_SCALE",1,1,2);
            if(root.ActualWidth*root.ActualHeight*scale*scale>18000000) scale=1;
            var image=new RenderTargetBitmap((int)Math.Ceiling(root.ActualWidth*scale),(int)Math.Ceiling(root.ActualHeight*scale),96*scale,96*scale,PixelFormats.Pbgra32);
            image.Render(root);
            var encoder=new PngBitmapEncoder(); encoder.Frames.Add(BitmapFrame.Create(image));
            using (var stream=File.Create(Program.Capture)) encoder.Save(stream);
            Close();
        }
        protected override async void OnClosing(CancelEventArgs e) {
            base.OnClosing(e);
            if (stopped || e.Cancel) return;
            e.Cancel=true;
            if (stopping || (settingsHost.Child!=null && !((SettingsPanel)settingsHost.Child).CanCloseWindow())) return;
            if (!capture && ready && !SaveDrafts() && !Confirm(L.T("草稿保存失败。仍要退出吗？","Drafts could not be saved. Quit anyway?","Impossible d’enregistrer les brouillons. Quitter quand même ?"))) return;
            if (!CloseProject()) return;
            stopping=true;
            if (!capture && ready) SavePlacement();
            ringHover.Stop(); ringLeave.Stop(); Hide(); activation.Unregister(null); refreshTimer.Stop(); toastTimer.Stop(); draftTimer.Stop();
            StopRecording(true);
            try { if(api!=null) api.Dispose(); await service.StopAsync(); }
            catch (Exception ex) { Console.Error.WriteLine(ex.Message); }
            finally { service.Dispose(); stopped=true; }
            await Dispatcher.InvokeAsync(Close);
        }
        void Notify(string text) {
            if (stopping || String.IsNullOrWhiteSpace(text)) return;
            toastText.Text=text.Length>450 ? text.Substring(0,450)+"…" : text;
            toastTimer.Stop(); U.Visible(toast,true); toastTimer.Start();
        }
        async void Run(Func<Task> work) {
            if(stopping || !ready) return;
            try { await work(); } catch (Exception ex) { if (!stopping) Notify(ex.Message); }
        }
        bool Confirm(string what) {
            return !capture && MessageBox.Show(this,what,"Super Codex",MessageBoxButton.YesNo,MessageBoxImage.Question,MessageBoxResult.No)==MessageBoxResult.Yes;
        }
        void FocusInput() {
            if (!stopping && settingsHost.Child==null && !DialogOpen && flyoutKind==null) input.Focus();
        }
        static void Chrome(UIElement element) { WindowChrome.SetIsHitTestVisibleInChrome(element,true); }
        void BuildShell() {
            var left=U.Box(null,"#151515",0); left.BorderBrush=U.Brush("#30302F"); left.BorderThickness=new Thickness(0,0,1,0);
            U.Add(shell,left); Grid.SetRowSpan(left,2);
            U.Add(shell,leftTop); U.Add(shell,nav,0,1);
            nav.Margin=new Thickness(10,6,10,9);
            U.Add(nav,links); U.Add(nav,U.Scroll(recent),0,1); U.Add(nav,footer,0,2);
            LocalizeSide();
            U.Add(shell,title,1,0,2); title.Margin=new Thickness(12,0,0,0);
            U.Add(title,topLeft);
            var heading=U.Grid("a a"); heading.HorizontalAlignment=HorizontalAlignment.Left;
            U.Add(heading,U.Space(crumb,8,0,5));
            sessionOptions=U.Add(heading,U.Tool("more",L.T("会话选项","Session options","Options de session"),delegate { if(session!=null) SessionMenu(sessionOptions,session); },16),1);
            Chrome(sessionOptions); U.Add(title,heading,1); U.Add(title,topRight,2);
            title.SizeChanged+=delegate { crumb.MaxWidth=Math.Max(70,title.ActualWidth-topLeft.ActualWidth-topRight.ActualWidth-62); };
            Chrome(topLeft); Chrome(topRight);
            sidebarToggle=U.Tool("sidebar",L.T("展开侧栏  Ctrl+B","Show sidebar  Ctrl+B","Afficher la barre latérale  Ctrl+B"),ToggleSide); topLeft.Children.Add(sidebarToggle);
            var create=U.Tool("edit",L.T("新建会话  Ctrl+N","New session  Ctrl+N","Nouvelle session  Ctrl+N"),delegate { NewChat(ParentWorkspace); }); topLeft.Children.Add(create);
            diffButton=U.Button(null,delegate { ShowProject(null,true); },L.T("查看更改","Review changes","Examiner les modifications")); topRight.Children.Add(diffButton);
            fileButton=U.Tool("panel",L.T("文件和更改  Ctrl+J","Files and changes  Ctrl+J","Fichiers et modifications  Ctrl+J"),delegate { if (project!=null) CloseProject(); else ShowProject(); });
            topRight.Children.Add(U.Space(fileButton,2,0,14));
            commitButton=U.Button(null,delegate { ShowProject(null,true); });
            commitButton.BorderThickness=new Thickness(1); commitButton.BorderBrush=U.Brush("#414140"); commitButton.Height=28;
            topRight.Children.Insert(1,U.Space(commitButton,3,0,5));
            topRight.Children.Add(Caption("min",L.T("最小化","Minimize","Réduire"),delegate { minimizedFromMax=WindowState==WindowState.Maximized; WindowState=WindowState.Minimized; }));
            maximize=Caption("max",L.T("最大化 / 还原","Maximize / Restore","Agrandir / Restaurer"),delegate { WindowState=WindowState==WindowState.Maximized ? WindowState.Normal : WindowState.Maximized; });
            topRight.Children.Add(maximize); topRight.Children.Add(Caption("appClose",L.T("关闭","Close","Fermer"),Close));
            U.Add(shell,chat,1,1); chat.ClipToBounds=true;
            U.Add(chat,new ScrollViewer { Content=tabRow, VerticalScrollBarVisibility=ScrollBarVisibility.Disabled, HorizontalScrollBarVisibility=ScrollBarVisibility.Hidden, Margin=new Thickness(16,0,16,0), Focusable=false });
            U.Add(chat,page,0,1); page.Child=transcript;
            U.Add(shell,rightHost,2,1); U.Visible(rightHost,false);
            U.Add(shell,settingsHost,0,1,3); U.Visible(settingsHost,false);
            chat.SizeChanged+=delegate { LayoutComposer(); };
            transcript.Approve+=(id,body)=>PostThread("/approvals/"+J.Q(id),body);
            transcript.StopItem+=id=>PostThread("/items/"+J.Q(id)+"/stop");
            transcript.OpenFile+=path=>ShowProject(path);
            transcript.OpenAttachment+=PreviewAttachment;
            transcript.Quote+=passage=>{
                if(sending) return;
                var block=String.Join("\n",passage.Replace("\r\n","\n").Split('\n').Select(line=>"> "+line));
                SetInput(input.Text+(input.Text.Length==0?"":"\n\n")+block+"\n\n");
            };
            transcript.RestoreItem+=ReviewCheckpoint;
            transcript.ForkItem+=itemId=>Fork(itemId,"",false);
        }
        Button Caption(string icon,string tip,Action click) {
            var b=U.Tool(icon,tip,click,16,"#CBCBC9"); b.Width=45; b.Height=39; b.Focusable=false;
            if (icon=="appClose") { b.MouseEnter+=delegate { b.Background=U.Brush("#C42B1C"); }; b.MouseLeave+=delegate { b.Background=Brushes.Transparent; }; }
            return b;
        }
        Button NavItem(string icon,string label,Action click,string hint="") {
            var b=U.Button(null,click,label); b.Height=34; b.HorizontalContentAlignment=HorizontalAlignment.Stretch;
            var row=U.Grid("28 * a"); U.Add(row,U.Icon(icon,17,"#D2D2CF")).HorizontalAlignment=HorizontalAlignment.Left;
            U.Add(row,U.Label(label,14.5),1); var key=U.Add(row,U.Text(hint,12,"#9B9B98"),2);
            U.Visible(key,false); b.MouseEnter+=delegate { U.Visible(key,true); }; b.MouseLeave+=delegate { U.Visible(key,false); };
            b.Content=row; b.Margin=new Thickness(0,1,0,1); return b;
        }
        void ToggleSide() {
            bool visible=nav.IsVisible;
            sideHidden=visible; forceSide=!visible;
            double before=shell.ColumnDefinitions[0].ActualWidth;
            LayoutShell();
            double after=shell.ColumnDefinitions[0].Width.Value;
            if (!visible) { Motion.Slide(nav,-after); Motion.Slide(leftTop,-after); }
            Motion.Slide(chat,(before-after)*.42);
        }
        void LayoutShell() {
            if(maximize==null) return;
            root.Margin=WindowState==WindowState.Maximized ? new Thickness(SystemParameters.WindowResizeBorderThickness.Left+4) : new Thickness(0);
            maximize.Content=U.Icon(WindowState==WindowState.Maximized ? "restore":"max",16);
            bool show=!sideHidden && (forceSide || ActualWidth>=(project==null ? 820 : 1240));
            double w=show ? (ActualWidth<1000 ? 230 : 268) : 0;
            bool inSettings=settingsHost.Child!=null;
            if(inSettings) { w=ActualWidth<720?0:ActualWidth<940?176:220; show=w!=0; }
            shell.ColumnDefinitions[0].Width=new GridLength(w);
            U.Visible(fileButton,!inSettings && workspace!=null && !IsChat);
            U.Visible(diffButton,!inSettings && thread!=null && !IsChat && J.N(git,"added")+J.N(git,"removed")>0);
            U.Visible(sessionOptions,!inSettings && thread!=null);
            U.Visible(commitButton,!inSettings && thread!=null && !IsChat && workspace!=null && ActualWidth>=780);
            U.Visible(crumb,!inSettings); leftTop.IsHitTestVisible=!inSettings;
            topLeft.IsEnabled=!inSettings;
            U.Visible(nav,show && !inSettings); U.Visible(leftTop,show); U.Visible(topLeft,!show && !inSettings);
            chat.IsEnabled=!inSettings; rightHost.IsEnabled=!inSettings;
            KeyboardNavigation.SetTabNavigation(leftTop,inSettings ? KeyboardNavigationMode.None : KeyboardNavigationMode.Continue);
            if (project!=null) {
                double avail=ActualWidth-w;
                bool cover=avail<880;
                Grid.SetColumn(rightHost,cover ? 1:2); Grid.SetColumnSpan(rightHost,cover ? 2:1);
                rightHost.Width=cover ? Double.NaN : Math.Max(385,Math.Min(620,avail*.45));
            }
        }
        bool CloseProject() {
            if (project!=null && !project.CanClose()) return false;
            project=null; rightHost.Child=null; U.Visible(rightHost,false); LayoutShell(); return true;
        }
        void ShowProject(string path=null,bool changes=false) {
            if (workspace==null) { PickFolder(); return; }
            if(project==null) {
                project=new ProjectPanel(api,workspace,delegate { CloseProject(); },Notify);
                rightHost.Child=project; U.Visible(rightHost,true); LayoutShell(); Motion.Slide(project,70);
            }
            if(changes) project.ShowChanges(); else if(!String.IsNullOrEmpty(path)) project.OpenFile(path);
        }
        void ShowGeneral() { ShowSettings(); ((SettingsPanel)settingsHost.Child).OpenGeneral(); }
        void ShowSettings() {
            HideFlyout(); CloseDialog();
            settingsHost.Child=new SettingsPanel(api,state,CloseSettings,delegate { Run(RefreshState); },Notify);
            U.Visible(settingsHost,true); settingsHost.Child.Focus(); LayoutShell(); Motion.Slide(settingsHost.Child as FrameworkElement,30,200);
        }
        void CloseSettings() { settingsHost.Child=null; U.Visible(settingsHost,false); LayoutShell(); Run(RefreshState); FocusInput(); }
        void Shortcuts(object sender, KeyEventArgs e) {
            if(!ready || stopping || e.Handled || e.Key==Key.ImeProcessed) return;
            if (HandleOverlayKeys(e)) { e.Handled=true; return; }
            if (DialogOpen) return;
            if (settingsHost.Child!=null) return;
            bool ctrl=Keyboard.Modifiers==ModifierKeys.Control;
            if (ctrl && e.Key==Key.N) NewChat(ParentWorkspace);
            else if (ctrl && e.Key==Key.O) PickFolder();
            else if (ctrl && e.Key==Key.T) AddTab();
            else if (ctrl && e.Key==Key.B) ToggleSide();
            else if (ctrl && e.Key==Key.J) { if (project!=null) CloseProject(); else ShowProject(); }
            else if (ctrl && e.Key==Key.F && thread!=null && (project==null || !project.IsKeyboardFocusWithin)) transcript.FindInThread();
            else if (ctrl && (e.Key==Key.K || e.Key==Key.F && project==null)) History(true);
            else if (e.Key==Key.Escape && transcript.CloseFind()) FocusInput();
            else if (ctrl && e.Key==Key.OemComma) ShowGeneral();
            else if (Keyboard.Modifiers==ModifierKeys.Alt && e.SystemKey==Key.M) OpenModels();
            else if (e.Key==Key.Escape && recording!=null) StopRecording(true);
            else if (e.Key==Key.Escape && project!=null) CloseProject();
            else if (e.Key==Key.Escape && Busy) PostThread("/interrupt");
            else if (e.Key==Key.Tab && Keyboard.Modifiers==ModifierKeys.Shift && input.IsKeyboardFocused) TogglePlan();
            else return;
            e.Handled=true;
        }
    }
}
