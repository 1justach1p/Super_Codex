// Runs only in a separate QA executable, never compiled into the desktop app.
// Films UI transitions on the isolated test desktop: a contact sheet per scene for a
// person to look at, and a numeric trace per scene for the test to assert on.
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Globalization;
using System.IO;
using System.Linq;
using System.Text;
using System.Threading;
using System.Threading.Tasks;
using System.Windows;
using System.Windows.Automation;
using System.Windows.Controls;
using System.Windows.Documents;
using System.Windows.Media;
using System.Windows.Media.Imaging;
using System.Windows.Threading;

namespace SuperCodex {
    internal sealed partial class MainWindow {
        sealed class Take { internal long Ms; internal BitmapSource Image; internal double[] Values; }
        sealed class Cue { internal int At; internal Action Do; }
        static Cue At(int ms,Action act) { return new Cue { At=ms,Do=act }; }
        string filmDir;

        static IEnumerable<T> Descendants<T>(DependencyObject root) where T:DependencyObject {
            for(int n=0;n<VisualTreeHelper.GetChildrenCount(root);n++) {
                var c=VisualTreeHelper.GetChild(root,n);
                if(c is T) yield return (T)c;
                foreach(var d in Descendants<T>(c)) yield return d;
            }
        }
        async Task Until(Func<bool> ok,string label) {
            for(int n=0;n<300;n++) { if(ok()) return; await Task.Delay(50); }
            throw new Exception("Timed out: "+label+"; "+status.Text+"; "+toastText.Text);
        }
        static void Press(Button b) {
            if(b==null) throw new Exception("Button missing");
            b.RaiseEvent(new RoutedEventArgs(Button.ClickEvent));
        }
        // Everything queued above idle (layout, render, the animation tick) has run.
        Task Idle() { return Dispatcher.InvokeAsync(delegate { },DispatcherPriority.ContextIdle).Task; }

        BitmapSource Grab(Rect crop,double scale) {
            var brush=new VisualBrush(root) { Stretch=Stretch.None,AlignmentX=AlignmentX.Left,AlignmentY=AlignmentY.Top,ViewboxUnits=BrushMappingMode.Absolute,Viewbox=crop };
            var surface=new DrawingVisual();
            using(var dc=surface.RenderOpen()) {
                dc.PushTransform(new ScaleTransform(scale,scale));
                dc.DrawRectangle(brush,null,new Rect(0,0,crop.Width,crop.Height));
            }
            var bitmap=new RenderTargetBitmap((int)Math.Ceiling(crop.Width*scale),(int)Math.Ceiling(crop.Height*scale),96,96,PixelFormats.Pbgra32);
            bitmap.Render(surface); bitmap.Freeze(); return bitmap;
        }

        // Fire the cues at their times and sample the window as fast as it can be drawn.
        async Task<List<Take>> Film(string name,Rect crop,double scale,int ms,string[] labels,Func<double[]> probe,params Cue[] cues) {
            var takes=new List<Take>(); var clock=Stopwatch.StartNew(); int next=0;
            crop.Intersect(new Rect(0,0,root.ActualWidth,root.ActualHeight));
            while(true) {
                long now=clock.ElapsedMilliseconds;
                while(next<cues.Length && now>=cues[next].At) { cues[next].Do(); next++; }
                await Idle();
                now=clock.ElapsedMilliseconds;
                takes.Add(new Take { Ms=now,Image=Grab(crop,scale),Values=probe==null?new double[0]:probe() });
                if(now>=ms) break;
                long spent=clock.ElapsedMilliseconds-now;
                if(spent<10) await Task.Delay((int)(10-spent));
            }
            Sheet(name,takes,4,20);
            var json=new StringBuilder("{\"name\":\""+name+"\",\"probes\":["+String.Join(",",labels.Select(l=>"\""+l+"\""))+"],\"frames\":[");
            for(int i=0;i<takes.Count;i++) {
                json.Append(i==0?"":",").Append('[').Append(takes[i].Ms);
                foreach(double v in takes[i].Values) json.Append(',').Append(Double.IsNaN(v)||Double.IsInfinity(v)?"null":v.ToString("0.####",CultureInfo.InvariantCulture));
                json.Append(']');
            }
            File.WriteAllText(Path.Combine(filmDir,name+".json"),json.Append("]}").ToString());
            Console.WriteLine("scene "+name+": "+takes.Count+" frames in "+takes[takes.Count-1].Ms+" ms");
            return takes;
        }

        void Sheet(string name,List<Take> takes,int columns,int max) {
            var picks=new List<Take>();
            if(takes.Count<=max) picks.AddRange(takes);
            else for(int i=0;i<max;i++) picks.Add(takes[(int)Math.Round(i*(takes.Count-1)/(double)(max-1))]);
            int w=picks[0].Image.PixelWidth,h=picks[0].Image.PixelHeight,pad=5,cap=15;
            int rows=(picks.Count+columns-1)/columns;
            int width=columns*(w+pad)+pad,height=rows*(h+cap+pad)+pad;
            var sheet=new DrawingVisual();
            using(var dc=sheet.RenderOpen()) {
                dc.DrawRectangle(Brushes.Black,null,new Rect(0,0,width,height));
                for(int i=0;i<picks.Count;i++) {
                    double x=pad+(i%columns)*(w+pad),y=pad+(i/columns)*(h+cap+pad);
                    var text=new FormattedText(picks[i].Ms+" ms",CultureInfo.InvariantCulture,FlowDirection.LeftToRight,new Typeface("Segoe UI"),11,Brushes.Yellow,1.0);
                    dc.DrawText(text,new Point(x+2,y));
                    dc.DrawImage(picks[i].Image,new Rect(x,y+cap,w,h));
                }
            }
            var bitmap=new RenderTargetBitmap(width,height,96,96,PixelFormats.Pbgra32); bitmap.Render(sheet);
            var png=new PngBitmapEncoder(); png.Frames.Add(BitmapFrame.Create(bitmap));
            using(var file=File.Create(Path.Combine(filmDir,name+".png"))) png.Save(file);
        }

        static double Dx(UIElement e) { return e.RenderTransform==null?0:e.RenderTransform.Value.OffsetX; }
        static double Dy(UIElement e) { return e.RenderTransform==null?0:e.RenderTransform.Value.OffsetY; }
        static double Zoom(UIElement e) { return e.RenderTransform==null?1:e.RenderTransform.Value.M11; }
        static double Shown(UIElement e) { return e!=null && e.IsVisible?1:0; }

        internal async Task MotionQa(string dir,HashSet<string> scenes) {
            filmDir=dir; Directory.CreateDirectory(dir);
            if(scenes.Count==0 || scenes.Contains("splash")) {
                // From the first frame of the window: the mark while the service is found, then its way out.
                Func<double[]> starting=()=>new[]{ Shown(splash),splash.Opacity,ready?1:0 };
                await Film("splash",new Rect(root.ActualWidth/2-260,root.ActualHeight/2-200,520,400),.6,1600,new[]{"visible","opacity","ready"},starting);
            }
            await Until(()=>ready && connected && workspace!=null,"connected");
            var last=Sessions.FirstOrDefault(); if(last!=null) await OpenSession(last);
            await Task.Delay(600); await Idle();
            double W=root.ActualWidth,H=root.ActualHeight;
            Console.WriteLine("motion enabled: "+Motion.Enabled+"; window "+W+"x"+H);
            Func<string,bool> on=s=>scenes.Count==0 || scenes.Contains(s);

            if(scenes.Contains("timing")) {
                var watch=Stopwatch.StartNew();
                userButton.Focus(); await Idle(); watch.Restart(); input.Focus(); long a=watch.ElapsedMilliseconds; await Idle();
                Console.WriteLine("focus the message box: "+a+" ms, then idle after "+watch.ElapsedMilliseconds+" ms");
                History(); await Task.Delay(300); await Idle(); watch.Restart();
                CloseDialog(); long g=watch.ElapsedMilliseconds; await Idle();
                Console.WriteLine("dialog close: "+g+" ms, idle after "+watch.ElapsedMilliseconds);
                watch.Restart(); await RefreshState(); Console.WriteLine("refresh state: "+watch.ElapsedMilliseconds+" ms"); watch.Restart(); RenderChrome(); long rc=watch.ElapsedMilliseconds; await Idle();
                Console.WriteLine("render chrome: "+rc+" ms, idle after "+watch.ElapsedMilliseconds);
                AppMenu(userButton); await Task.Delay(300); watch.Restart(); DismissFlyout(); Console.WriteLine("menu dismiss: "+watch.ElapsedMilliseconds+" ms");
                watch.Restart(); ShowSettings(); long s1=watch.ElapsedMilliseconds; await Idle(); long s2=watch.ElapsedMilliseconds; await Task.Delay(400); watch.Restart();
                settingsHost.Child=null; U.Visible(settingsHost,false); long c1=watch.ElapsedMilliseconds; Arrange(true); long c2=watch.ElapsedMilliseconds; await Idle(); long c3=watch.ElapsedMilliseconds;
                FocusInput(); long c4=watch.ElapsedMilliseconds; await Idle();
                Console.WriteLine("settings: build "+s1+" ms, first frame "+s2+"; close: detach "+c1+", arrange "+c2+", idle "+c3+", focus "+c4+", idle "+watch.ElapsedMilliseconds);
                await Task.Delay(500);
            }
            if(scenes.Contains("stalls")) {
                // The longest the UI thread went without taking a turn after each action, with nothing filmed.
                Func<string,Action,Task> watchFor=async (label,act)=>{
                    var clock=Stopwatch.StartNew(); long prior=0,worst=0,at=0; int ticks=0;
                    var timer=new DispatcherTimer(DispatcherPriority.Input) { Interval=TimeSpan.FromMilliseconds(4) };
                    timer.Tick+=delegate { long now=clock.ElapsedMilliseconds; if(now-prior>worst) { worst=now-prior; at=prior; } prior=now; ticks++; };
                    timer.Start(); await Task.Delay(120); long start=clock.ElapsedMilliseconds; act(); await Task.Delay(700); timer.Stop();
                    Console.WriteLine("stall after "+label+": worst gap "+worst+" ms, "+(at-start)+" ms after the action ("+ticks+" turns)");
                };
                await watchFor("opening a dialog",()=>History());
                await watchFor("closing the dialog",CloseDialog);
                await watchFor("opening settings",ShowSettings);
                await watchFor("closing settings",CloseSettings);
                await watchFor("opening the side panel",()=>ShowProject());
                await watchFor("opening a file in the panel",()=>project.OpenFile("README.md"));
                await watchFor("going back to the list",()=>Press(Descendants<Button>(project).First(b=>AutomationProperties.GetName(b)=="返回")));
                await watchFor("the changes tab",()=>project.ShowChanges());
                await watchFor("closing the side panel",()=>CloseProject());
                ShowSettings(); await Task.Delay(600);
                var pages=(SettingsPanel)settingsHost.Child;
                await watchFor("another settings section",pages.OpenGeneral);
                await watchFor("a third settings section",pages.OpenMcp);
                CloseSettings(); await Task.Delay(400);
                await watchFor("hiding the sidebar",ToggleSide);
                await watchFor("showing the sidebar",ToggleSide);
                await watchFor("opening a menu",()=>AppMenu(userButton));
                await watchFor("dismissing the menu",DismissFlyout);
            }
            if(on("sidebar")) {
                Func<double[]> probe=()=>new[]{ sideSlot.ActualWidth,chat.TranslatePoint(new Point(),root).X,chat.ActualWidth,Shown(nav),title.TranslatePoint(new Point(),root).X,Shown(topLeft) };
                var labels=new[]{"side","chatX","chatWidth","nav","titleX","lead"};
                var area=new Rect(0,0,Math.Min(W,880),430);
                await Film("sidebar-close",area,.55,520,labels,probe,At(40,ToggleSide));
                await Film("sidebar-open",area,.55,520,labels,probe,At(40,ToggleSide));
            }
            if(on("menu")) {
                Func<double[]> probe=()=>new[]{ Shown(flyCard),flyCard.Opacity,Zoom(flyCard),Dy(flyCard),ghosts.Children.Count };
                await Film("menu",new Rect(0,H-470,470,470),.75,900,new[]{"visible","opacity","scale","dy","ghosts"},probe,
                    At(40,()=>AppMenu(userButton)),At(520,DismissFlyout));
            }
            if(on("dialog")) {
                Func<double[]> probe=()=>{ var box=modalLayer.Child as FrameworkElement; return new[]{ Shown(modalLayer),box==null?0:box.Opacity,box==null?1:Zoom(box),box==null?0:Dy(box),Shown(scrim)*scrim.Opacity,ghosts.Children.Count }; };
                await Film("dialog",new Rect(W/2-390,H/2-300,780,600),.55,1000,new[]{"layer","opacity","scale","dy","scrim","ghosts"},probe,
                    At(40,()=>History()),At(600,CloseDialog));
            }
            if(on("toast")) {
                Func<double[]> probe=()=>new[]{ Shown(toastCard),toastCard.Opacity,Dy(toastCard),Zoom(toastCard) };
                await Film("toast",new Rect(W/2-300,30,600,110),1,900,new[]{"visible","opacity","dy","scale"},probe,
                    At(40,()=>Notify(L.T("已复制到剪贴板","Copied","Copié"))),At(560,HideToast));
            }
            if(on("settings")) {
                Func<double[]> probe=()=>{ var page=settingsHost.Child as FrameworkElement; return new[]{ Shown(settingsHost),page==null?0:page.Opacity,page==null?0:Dy(page),sideSlot.ActualWidth,chat.Opacity }; };
                await Film("settings",new Rect(0,0,W,H),.42,1300,new[]{"visible","opacity","dy","side","chatOpacity"},probe,At(40,ShowSettings),At(720,CloseSettings));
            }
            if(on("project")) {
                Func<double[]> probe=()=>new[]{ Shown(rightSlot),rightSlot.ActualWidth,chat.ActualWidth,chat.TranslatePoint(new Point(),root).X,project==null?0:project.Opacity };
                await Film("project",new Rect(0,0,W,H),.42,1400,new[]{"visible","panelWidth","chatWidth","chatX","opacity"},probe,At(40,()=>ShowProject()),At(760,()=>CloseProject()));
            }
            if(on("pages")) {
                // Inside settings: another section, a page under a section and back, the mark in the list.
                ShowSettings(); await Task.Delay(700); await Idle();
                var panel=(SettingsPanel)settingsHost.Child;
                var sheet=Descendants<StackPanel>(panel).First(s=>s.MaxWidth==850);
                var mark=Descendants<Border>(panel).First(b=>b.RenderTransform is TranslateTransform && !b.IsHitTestVisible && b.Child==null);
                var strip=Descendants<Reveal>(panel).First(r=>r.Parent is Grid && Grid.GetRow(r)==1);
                Action escape=()=>panel.RaiseEvent(new System.Windows.Input.KeyEventArgs(System.Windows.Input.Keyboard.PrimaryDevice,PresentationSource.FromVisual(panel),0,System.Windows.Input.Key.Escape) { RoutedEvent=System.Windows.Input.Keyboard.PreviewKeyDownEvent });
                Action<string> press=name=>Press(Descendants<Button>(panel).First(b=>AutomationProperties.GetName(b)==name));
                Func<double[]> probe=()=>new[]{ sheet.Opacity,Dx(sheet),Dy(sheet),Dy(mark),mark.ActualHeight,strip.Amount };
                await Film("pages",new Rect(0,0,W,H),.42,2700,new[]{"opacity","dx","dy","markY","markHeight","strip"},probe,
                    At(40,panel.OpenGeneral),At(650,panel.OpenMcp),At(1250,()=>panel.OpenPage("Models")),At(1800,()=>press("添加服务")),At(2300,escape));
                CloseSettings(); await Task.Delay(500);
            }
            if(on("files")) {
                // Inside the side panel: a file pushed in over the list, popped back out, and the two tabs.
                ShowProject(); await Task.Delay(900); await Idle();
                var layers=Descendants<Canvas>(project).Where(c=>!c.IsHitTestVisible && c.Parent is Grid).Take(2).ToArray();
                var stage=(Grid)layers[0].Parent; var sheet=(FrameworkElement)stage.Children[1];
                Action<string> press=name=>Press(Descendants<Button>(project).First(b=>AutomationProperties.GetName(b)==name));
                Func<double[]> probe=()=>new[]{ Dx(sheet),layers[0].Children.Count,layers[1].Children.Count,sheet.ActualWidth };
                var at=project.TranslatePoint(new Point(),root);
                await Film("files",new Rect(at.X-40,0,W-at.X+40,H),.6,2700,new[]{"dx","under","over","width"},probe,
                    At(40,()=>project.OpenFile("README.md")),At(750,()=>press("返回")),At(1350,()=>project.ShowChanges()),At(1950,()=>press("项目文件")));
                CloseProject(); await Task.Delay(500);
            }
            if(on("welcome")) {
                var open=session;
                Func<double[]> probe=()=>new[]{ composer.TranslatePoint(new Point(),root).Y,Dy(composer),Shown(welcome),((FrameworkElement)welcome.Children[0]).Opacity };
                await Film("welcome",new Rect(sideSlot.ActualWidth,0,W-sideSlot.ActualWidth,H),.5,1500,new[]{"composerY","composerDy","welcome","heading"},probe,
                    At(40,()=>NewChat(ParentWorkspace)),At(800,()=>{ var opening=OpenSession(open); }));
                await Until(()=>thread!=null && !pulling,"reopened"); await Task.Delay(300);
            }
            if(on("composer")) {
                var at=field.TranslatePoint(new Point(),root);
                Func<double[]> probe=()=>new[]{ send.IsEnabled?1:0,sendArrow.Opacity,sendSquare.Opacity,Zoom(sendArrow),Shown(flyCard) };
                await Film("composer",new Rect(at.X+field.ActualWidth-300,at.Y-8,308,field.ActualHeight+52),2,1100,new[]{"enabled","arrow","square","arrowScale","flyout"},probe,
                    At(40,()=>SetInput("帮我看一下输入框")),At(560,()=>SetInput("")));
            }
            if(on("mode")) {
                Func<double[]> probe=()=>new[]{ Grid.GetColumn(segment),Dx(segment),Shown(welcome) };
                await Film("mode",new Rect(0,0,Math.Min(W,720),330),.7,900,new[]{"column","dx","welcome"},probe,At(40,()=>Press(chatMode)),At(460,()=>Press(codeMode)));
                var back=Sessions.FirstOrDefault(); if(back!=null) await OpenSession(back); await Task.Delay(300);
            }
            if(on("fold")) {
                var folder=Descendants<Button>(recent).First(b=>AutomationProperties.GetName(b)=="Super_Codex");
                var rows=Descendants<Reveal>(recent).First();
                Func<double[]> probe=()=>new[]{ rows.Amount,rows.ActualHeight };
                await Film("fold",new Rect(0,150,sideSlot.ActualWidth,330),1,1000,new[]{"open","height"},probe,At(40,()=>Press(folder)),At(520,()=>Press(folder)));
            }
            if(on("tool")) {
                var row=Descendants<Button>(transcript).First(b=>(AutomationProperties.GetName(b)??"").Contains("git status"));
                var at=row.TranslatePoint(new Point(),root);
                var view=Descendants<ScrollViewer>(transcript).First();
                Func<double[]> probe=()=>new[]{ transcript.ActualHeight,row.TranslatePoint(new Point(),root).Y,view.VerticalOffset,view.ScrollableHeight };
                await Film("tool",new Rect(at.X-30,Math.Max(0,at.Y-60),760,330),.8,1100,new[]{"height","rowY","offset","range"},probe,At(40,()=>Press(row)),At(560,()=>Press(row)));
            }
            if(on("ring")) {
                var before=J.Get(thread,"stats"); var at=meterButton.TranslatePoint(new Point(),root);
                Func<double[]> probe=()=>new[]{ ring==null?0:(double)ring.GetValue(Ring.ShareProperty) };
                Action<string> stats=json=>{ Set(thread,"stats",J.Parse(json)); RenderToolbar(); };
                await Film("ring",new Rect(at.X-60,at.Y-14,110,60),4,1500,new[]{"share"},probe,
                    At(40,()=>stats(@"{""contextWindow"":200000,""contextTokens"":64000}")),At(700,()=>stats(@"{""contextWindow"":200000,""contextTokens"":176000}")));
                Set(thread,"stats",before); RenderToolbar();
            }
            if(on("scroll")) {
                var body=Descendants<StackPanel>(transcript).First();
                var view=Descendants<ScrollViewer>(transcript).First();
                Func<double[]> probe=()=>new[]{ view.VerticalOffset,view.ScrollableHeight };
                Action<int> wheel=delta=>body.RaiseEvent(new System.Windows.Input.MouseWheelEventArgs(System.Windows.Input.Mouse.PrimaryDevice,Environment.TickCount,delta) { RoutedEvent=UIElement.PreviewMouseWheelEvent });
                await Film("scroll",new Rect(sideSlot.ActualWidth,60,W-sideSlot.ActualWidth,H-200),.4,1400,new[]{"offset","range"},probe,
                    At(40,()=>wheel(120)),At(90,()=>wheel(120)),At(140,()=>wheel(120)),At(700,()=>wheel(-120)),At(760,()=>wheel(-240)));
            }
            if(on("send")) {
                var at=field.TranslatePoint(new Point(),root);
                // How far the stop face is from grey: it must stay a plain square, never a red one.
                var face=((System.Windows.Media.SolidColorBrush)((Border)sendSquare).Background).Color;
                double tint=Math.Max(Math.Abs(face.R-face.G),Math.Abs(face.R-face.B));
                Func<double[]> probe=()=>new[]{ ribbonSlot.Amount,sendSquare.Opacity,tint,Busy?1:0,Grid.GetColumn(send)<Grid.GetColumn(voice)?1:0 };
                SetInput("[plain] 用一句话介绍这个项目"); await Idle();
                await Film("send",new Rect(sideSlot.ActualWidth,H-470,W-sideSlot.ActualWidth,470),.62,3200,new[]{"strip","square","tint","busy","beforeMic"},probe,At(60,()=>Press(send)));
                await Until(()=>!Busy && !sending,"the reply"); await Task.Delay(400);
            }
            if(on("stop")) {
                // The action slot up close while a reply is on its way: arrow, square, arrow.
                var at=field.TranslatePoint(new Point(),root);
                Func<double[]> probe=()=>new[]{ sendArrow.Opacity,sendSquare.Opacity,Zoom(sendSquare),Busy?1:0 };
                SetInput("[plain] 再说一句"); await Idle();
                await Film("stop",new Rect(at.X+field.ActualWidth-300,at.Y-8,308,field.ActualHeight+52),2,1300,new[]{"arrow","square","squareScale","busy"},probe,At(60,()=>Press(send)));
                await Until(()=>!Busy && !sending,"the reply"); await Task.Delay(400);
            }
            if(on("agent")) {
                Func<double[]> probe=()=>new[]{ ribbonSlot.Amount,Busy?1:0,J.S(thread,"status")=="waiting"?1:0 };
                SetInput("帮我在项目里创建一个文件"); await Idle();
                await Film("agent",new Rect(sideSlot.ActualWidth,H-560,W-sideSlot.ActualWidth,560),.6,5200,new[]{"strip","busy","waiting"},probe,At(60,()=>Press(send)));
                PostThread("/interrupt"); await Until(()=>!Busy,"the turn to stop"); await Task.Delay(300);
            }
            if(on("pin")) {
                var third=Sessions.Skip(2).FirstOrDefault();
                // Where the pinned session's row is on screen: it travels to its new place.
                string pinned=third==null?"":TitleOf(third);
                Func<double[]> probe=()=>{
                    var entry=Descendants<Button>(recent).FirstOrDefault(b=>AutomationProperties.GetName(b)==pinned);
                    return new[]{ entry==null?-1:entry.TranslatePoint(new Point(),root).Y };
                };
                if(third!=null) await Film("pin",new Rect(0,150,sideSlot.ActualWidth,330),1,1100,new[]{"rowY"},probe,
                    At(40,()=>Run(()=>api.Send("PATCH","/api/sessions/"+J.Q(Id(third)),new { pinned=true }))),
                    At(560,()=>Run(()=>api.Send("PATCH","/api/sessions/"+J.Q(Id(third)),new { pinned=false }))));
            }
            await Idle();
        }
    }
    internal static class MotionTest {
        [STAThread] static int Main(string[] argv) {
            string desk=Environment.GetEnvironmentVariable("SC_TEST_DESKTOP");
            if(String.IsNullOrEmpty(desk) || !Program.OnTestDesktop(desk) || argv.Length<2) return 5;
            Console.SetError(new StreamWriter(Console.OpenStandardError(),new UTF8Encoding(false)) { AutoFlush=true });
            Console.SetOut(new StreamWriter(Console.OpenStandardOutput(),new UTF8Encoding(false)) { AutoFlush=true });
            int code=1;
            try {
                var app=new Application();
                using(var signal=new EventWaitHandle(false,EventResetMode.AutoReset)) {
                    var window=new MainWindow(argv[0],new[]{"--data-dir",argv[0],"--no-lan","--port","0"},signal);
                    window.WindowStartupLocation=WindowStartupLocation.Manual; window.Left=0; window.Top=0;
                    window.Width=1280; window.Height=800; window.ShowInTaskbar=false;
                    var scenes=new HashSet<string>(argv.Skip(2));
                    window.Loaded+=async delegate {
                        try { await window.MotionQa(argv[1],scenes); code=0; }
                        catch(Exception ex) { Console.Error.WriteLine(ex); }
                        finally { window.Close(); }
                    };
                    app.Run(window);
                }
            } catch(Exception ex) { Console.Error.WriteLine(ex); }
            return code;
        }
    }
}
