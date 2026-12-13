using System;
using System.Linq;
using System.Windows;
using System.Windows.Automation;
using System.Windows.Controls;
using System.Windows.Media;
using System.Windows.Shapes;
using System.Windows.Threading;

namespace SuperCodex {
    internal sealed partial class MainWindow {
        readonly DispatcherTimer ringHover=new DispatcherTimer { Interval=TimeSpan.FromMilliseconds(140) };
        readonly DispatcherTimer ringLeave=new DispatcherTimer { Interval=TimeSpan.FromMilliseconds(180) };
        bool ringPinned;
        Ring ring;
        string ringKey, cardKey;
        int ringPercent;
        long contextUsed, contextLimit;
        string ContextTitle { get { return L.T("上下文窗口","Context window","Fenêtre de contexte"); } }
        void ConnectContext() {
            meterButton.ToolTip=null;
            meterButton.MouseEnter+=delegate { ringLeave.Stop(); if (flyoutKind==null) ringHover.Start(); };
            meterButton.MouseLeave+=delegate { ringHover.Stop(); if (!ringPinned && flyoutKind=="context") ringLeave.Start(); };
            fly.MouseEnter+=delegate { ringLeave.Stop(); };
            fly.MouseLeave+=delegate { if (!ringPinned && flyoutKind=="context") ringLeave.Start(); };
            ringHover.Tick+=delegate { ringHover.Stop(); if (meterButton.IsMouseOver && flyoutKind==null && !DialogOpen && settingsHost.Child==null) ShowContext(false); };
            ringLeave.Tick+=delegate { ringLeave.Stop(); if (!ringPinned && flyoutKind=="context" && !fly.IsMouseOver && !meterButton.IsMouseOver) DismissFlyout(); };
        }
        void ToggleContext() {
            if (flyoutKind=="context" && ringPinned) { DismissFlyout(); FocusInput(); }
            else if (flyoutKind=="context") { ringLeave.Stop(); ringPinned=true; }
            else ShowContext(true);
        }
        void UpdateContext(Model picked) {
            object stats=J.Get(thread,"stats");
            contextUsed=Math.Max(0,J.N(stats,"contextTokens"));
            contextLimit=Math.Max(0,J.N(stats,"contextWindow"));
            if (contextLimit==0 && picked!=null) contextLimit=Math.Max(0,J.N(picked.Info,"contextWindow"));
            double percent=contextLimit==0?0:Math.Min(1,contextUsed/(double)contextLimit);
            ringPercent=(int)Math.Round(percent*100,MidpointRounding.AwayFromZero);
            bool running=J.S(thread,"status")=="running";
            string key=ThreadId+":"+contextUsed+":"+contextLimit+":"+running+":"+L.Locale+":"+U.Light;
            if (key!=ringKey) {
                ringKey=key;
                if(ring==null) { ring=new Ring(16); meterButton.Content=ring; }
                // While the model works the ring turns, showing at least a short arc.
                ring.Set(Math.Max(percent,running ? .18 : 0),percent>.8?"#E89D68":"#3486E0",running);
                AutomationProperties.SetName(meterButton,ContextTitle+(contextLimit==0?"":" · "+ringPercent+"%"));
            }
            if(flyoutKind=="context" && cardKey!=key+J.Json(stats)+Busy) ShowContext(ringPinned);
        }
        static string TokenLabel(long count) {
            return count>=1000000 ? (count/1000000d).ToString("0.##")+"M" : count>=10000 ? (count/1000d).ToString("0.#")+"k" : count.ToString("N0");
        }
        void ShowContext(bool pin) {
            bool opening=flyoutKind!="context";
            if(opening) HideFlyout();
            ringHover.Stop(); ringLeave.Stop(); ringPinned=pin;
            string id=ThreadId; var stats=J.Get(thread,"stats"); var parts=J.Get(stats,"contextParts");
            cardKey=ringKey+J.Json(stats)+Busy;
            flyoutKind="context"; anchor=meterButton; desiredWidth=L.Locale=="fr"?338:314;
            options.Children.Clear(); var box=new StackPanel { Margin=new Thickness(9,7,9,6) }; options.Children.Add(box);
            var head=U.Grid("* a"); U.Add(head,U.Text(ContextTitle,14.5,"#ECEBE8",true));
            if(contextLimit>0) U.Add(head,U.Text(ringPercent+"%",14,ringPercent>80?"#EBA56C":"#D6D6D2",true),1);
            box.Children.Add(head);
            string units=L.T("tokens","tokens","jetons");
            string summary=contextLimit>0 ? L.F("{0} / {1} {2} · 剩余 {3}%","{0} / {1} {2} · {3}% left","{0} / {1} {2} · {3} % restants",contextUsed.ToString("N0"),contextLimit.ToString("N0"),units,100-ringPercent) :
                contextUsed>0?contextUsed.ToString("N0")+" "+units:L.T("模型首次回复后会显示用量。","Usage appears after the first reply.","Les données apparaîtront après la première réponse.");
            var counts=U.Text(summary,12.7,"#C4C4C0"); counts.TextWrapping=TextWrapping.Wrap; box.Children.Add(U.Space(counts,0,6));
            string[] keys={"system","tools","skills","messages","other"};
            string[] names={L.T("系统提示词","System prompt","Instructions système"),L.T("系统工具","Tools","Outils"),L.T("技能","Skills","Compétences")+(J.N(parts,"skillCount")>0?" ("+J.N(parts,"skillCount")+")":""),L.T("消息","Messages","Messages"),L.T("其他（图片）","Other (images)","Autres (images)")};
            string[] colors={"#73AEF3","#568CD0","#84BD96",ringPercent>80?"#D59058":"#527597","#A6A5A0"};
            var layers=keys.Select(k=>(double)Math.Max(0,J.N(parts,k))).ToArray(); double sum=layers.Sum();
            if(contextLimit>0) {
                var bar=U.Grid(); bar.ColumnDefinitions.Clear(); bar.Height=6;
                var clip=new RectangleGeometry(new Rect(0,0,1,6),3,3); bar.Clip=clip;
                bar.SizeChanged+=delegate { clip.Rect=new Rect(0,0,bar.ActualWidth,6); };
                Action<double,string> segment=(weight,fill)=>{
                    if(weight<=0) return;
                    int col=bar.ColumnDefinitions.Count; bar.ColumnDefinitions.Add(new ColumnDefinition { Width=new GridLength(weight,GridUnitType.Star) });
                    U.Add(bar,new Border { Background=U.Brush(fill) },col);
                };
                double pct=Math.Min(1,contextUsed/(double)contextLimit);
                if(sum>0) { for(int i=0;i<keys.Length;i++) segment(layers[i]/sum*pct,colors[i]); }
                else segment(pct,ringPercent>80?"#D59058":"#529BE8");
                segment(1-pct,"#494948"); box.Children.Add(U.Space(bar,0,11,0,3));
                if (opening) { var grow=new ScaleTransform(1,1); bar.RenderTransform=grow; Motion.Play(grow,ScaleTransform.ScaleXProperty,0,1,520,Motion.Out); }
            }
            if(sum>0 && contextUsed>0) {
                double cumulative=0; long assigned=0;
                for(int i=0;i<keys.Length;i++) {
                    if(layers[i]<=0) continue;
                    cumulative+=layers[i]; long end=(long)Math.Round(contextUsed*cumulative/sum);
                    var row=U.Grid("15 * a 49"); var dot=new Ellipse { Width=7,Height=7,Fill=U.Brush(colors[i]),HorizontalAlignment=HorizontalAlignment.Left };
                    U.Add(row,dot); U.Add(row,U.Label(names[i],12.4,"#D7D6D1"),1);
                    U.Add(row,U.Text(TokenLabel(end-assigned),12.5,"#D7D6D1"),2); assigned=end;
                    var share=U.Text((layers[i]*100/sum).ToString("0.#")+"%",12,"#A4A4A1");share.TextAlignment=TextAlignment.Right;U.Add(row,share,3);
                    box.Children.Add(U.Space(row,0,7));
                }
            }
            if(contextUsed>0) {
                var expl=U.Text(L.T("压缩会总结较早的消息，腾出上下文空间。","Compacting summarizes earlier messages to free up space.","La compression résume les anciens messages pour libérer de la place."),12.4,"#ACA9A4");
                expl.TextWrapping=TextWrapping.Wrap; expl.LineHeight=18; box.Children.Add(U.Space(expl,0,10));
            }
            var totals=new WrapPanel(); string[] captions={L.T("输入","Input","Entrée"),L.T("缓存命中","Cached","Cache"),L.T("输出","Output","Sortie")};int j=0;
            foreach(var key in new[]{"inputTokens","cachedTokens","outputTokens"}) {
                long value=J.N(stats,key); string caption=captions[j++];
                if(value>0) totals.Children.Add(U.Space(U.Text(caption+"  "+TokenLabel(value),12.1,"#C1C1BC"),0,4,13));
            }
            if (totals.Children.Count>0) {
                box.Children.Add(U.Space(U.Divider(),0,10,0,8)); box.Children.Add(U.Text(L.T("本对话累计","This conversation","Cette conversation"),12.5,"#E3E2DE",true));box.Children.Add(totals);
            }
            if (contextUsed>0 && thread!=null && !Busy) {
                var compact=U.Button(null,delegate { if(ThreadId!=id || Busy) return; HideFlyout(); PostThread("/compact"); FocusInput(); });
                var label=L.T("压缩上下文","Compact context","Compresser le contexte"); AutomationProperties.SetName(compact,label);
                compact.Content=U.Row(U.Space(U.Icon("fold",15),0,0,7),U.Text(label,13)); compact.Background=U.Brush("#414140"); box.Children.Add(U.Space(compact,0,11));
            }
            U.Visible(flyCard,true); PositionFlyout();
            if(opening) {
                menuScroll.ScrollToTop(); Motion.In(flyCard,Motion.Pop(flyAbove,flyRight));
                Dispatcher.BeginInvoke(DispatcherPriority.Loaded,new Action(PositionFlyout));
            }
        }
    }

    // How full the context window is: a track and an arc from twelve o'clock. The arc
    // glides to a new share; the whole ring turns while the model is at work.
    internal sealed class Ring : FrameworkElement {
        internal static readonly DependencyProperty ShareProperty=DependencyProperty.Register("Share",typeof(double),typeof(Ring),
            new FrameworkPropertyMetadata(0d,FrameworkPropertyMetadataOptions.AffectsRender));
        readonly RotateTransform turn=new RotateTransform();
        string lit="#3486E0";
        bool busy;
        internal Ring(double side) {
            Width=Height=side; IsHitTestVisible=false; RenderTransformOrigin=new Point(.5,.5); RenderTransform=turn;
            Unloaded+=delegate { turn.BeginAnimation(RotateTransform.AngleProperty,null); busy=false; };
        }
        internal void Set(double share,string color,bool working) {
            if(color!=lit) { lit=color; InvalidateVisual(); }
            if(IsLoaded) Motion.To(this,ShareProperty,share,500,Motion.Out); else Motion.Settle(this,ShareProperty,share);
            if(working==busy || !IsLoaded && working) return;
            busy=working;
            if(working && Motion.Enabled) turn.BeginAnimation(RotateTransform.AngleProperty,new System.Windows.Media.Animation.DoubleAnimation(0,360,TimeSpan.FromMilliseconds(1100)) { RepeatBehavior=System.Windows.Media.Animation.RepeatBehavior.Forever });
            else {
                // Finish the turn it is on instead of snapping back to the top.
                double at=turn.Angle%360;
                Motion.Play(turn,RotateTransform.AngleProperty,at,360,(int)(420*(360-at)/360),Motion.Out,0,delegate { if(!busy) Motion.Settle(turn,RotateTransform.AngleProperty,0); });
            }
        }
        protected override void OnRender(DrawingContext dc) {
            const double weight=2.1;
            double r=(Math.Min(ActualWidth,ActualHeight)-weight)/2; var c=new Point(ActualWidth/2,ActualHeight/2);
            if(r<=0) return;
            dc.PushOpacity(.4); dc.DrawEllipse(null,new Pen(U.Brush("#858582"),weight),c,r,r); dc.Pop();
            double share=Math.Max(0,Math.Min(1,(double)GetValue(ShareProperty)));
            if(share<.004) return;
            var pen=new Pen(U.Brush(lit),weight) { StartLineCap=PenLineCap.Round,EndLineCap=PenLineCap.Round };
            if(share>.996) { dc.DrawEllipse(null,pen,c,r,r); return; }
            double a=share*2*Math.PI;
            var arc=new StreamGeometry();
            using(var g=arc.Open()) {
                g.BeginFigure(new Point(c.X,c.Y-r),false,false);
                g.ArcTo(new Point(c.X+r*Math.Sin(a),c.Y-r*Math.Cos(a)),new Size(r,r),0,share>.5,SweepDirection.Clockwise,true,false);
            }
            arc.Freeze(); dc.DrawGeometry(null,pen,arc);
        }
    }
}
