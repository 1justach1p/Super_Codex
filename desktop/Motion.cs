using System;
using System.Windows;
using System.Windows.Controls;
using System.Windows.Media;
using System.Windows.Media.Animation;
using System.Windows.Shapes;

namespace SuperCodex {
    // Native WPF animation clocks; no UI-thread render loop. Only live status indicators
    // repeat. Follow Windows' animation preference, including for newly created controls.
    internal static class Motion {
        internal static bool Enabled { get { return SystemParameters.ClientAreaAnimation && !SystemParameters.HighContrast; } }
        static readonly KeySpline Snap=Spline(.32,.72,0,1), Out=Spline(.165,.84,.44,1), Enter=Spline(.22,1,.36,1);
        static KeySpline Spline(double a,double b,double c,double d) { var k=new KeySpline(a,b,c,d); k.Freeze(); return k; }
        static TimeSpan Ms(double n) { return TimeSpan.FromMilliseconds(n); }
        internal static DoubleAnimationUsingKeyFrames Curve(double from,double to,int ms,bool snap=false) {
            var a=new DoubleAnimationUsingKeyFrames { FillBehavior=FillBehavior.Stop, Duration=Ms(ms) };
            a.KeyFrames.Add(new DiscreteDoubleKeyFrame(from,KeyTime.FromTimeSpan(TimeSpan.Zero)));
            a.KeyFrames.Add(new SplineDoubleKeyFrame(to,KeyTime.FromTimeSpan(Ms(ms)),snap?Snap:Out));
            return a;
        }
        // Sample the small damped response once into native keyframes. The last keyframe
        // lands exactly at rest and FillBehavior.Stop returns ownership to layout.
        static DoubleAnimationUsingKeyFrames Spring(double start,double end,double k,double damping,int ms) {
            var a=new DoubleAnimationUsingKeyFrames { Duration=Ms(ms), FillBehavior=FillBehavior.Stop };
            double r=damping*.5, w=Math.Sqrt(k-r*r);
            for(int n=0;n<ms;n+=12) {
                double t=n*.001;
                double rem=Math.Exp(-r*t)*(Math.Cos(w*t)+r/w*Math.Sin(w*t));
                a.KeyFrames.Add(new LinearDoubleKeyFrame(end+(start-end)*rem,KeyTime.FromTimeSpan(Ms(n))));
            }
            a.KeyFrames.Add(new LinearDoubleKeyFrame(end,KeyTime.FromTimeSpan(Ms(ms)))); return a;
        }
        internal static void In(FrameworkElement view,string kind="menu",bool above=true,bool right=false) {
            if(!Enabled) return;
            bool dialog=kind=="dialog", bubble=kind=="user", answer=kind=="answer";
            double scale=dialog ? .96 : bubble ? .94 : answer ? 1 : .95, y=dialog?10:bubble?8:answer?12:above?4:-4;
            double k=dialog?400:bubble?450:320, damping=dialog?32:bubble?24:28;
            var group=new TransformGroup(); var s=new ScaleTransform(1,1); var offset=new TranslateTransform();
            group.Children.Add(s); group.Children.Add(offset); view.RenderTransform=group;
            view.RenderTransformOrigin=dialog?new Point(.5,.5):new Point(bubble || right ? 1:0,above?1:0);
            var fade=Curve(0,1,150); ((SplineDoubleKeyFrame)fade.KeyFrames[1]).KeySpline=Enter;
            view.BeginAnimation(UIElement.OpacityProperty,fade);
            if(scale!=1) {
                var zoom=Spring(scale,1,k,damping,320);
                s.BeginAnimation(ScaleTransform.ScaleXProperty,zoom); s.BeginAnimation(ScaleTransform.ScaleYProperty,zoom);
            }
            offset.BeginAnimation(TranslateTransform.YProperty,Spring(y,0,k,damping,320));
        }
        internal static void FadeAway(FrameworkElement view,Action finished) {
            if(!Enabled || !view.IsVisible) { finished(); return; }
            view.IsHitTestVisible=false;
            var fade=Curve(view.Opacity,0,120);
            fade.Completed+=delegate { finished(); };
            view.BeginAnimation(UIElement.OpacityProperty,fade);
            var group=new TransformGroup(); var zoom=new ScaleTransform(); var offset=new TranslateTransform();
            group.Children.Add(zoom); group.Children.Add(offset); view.RenderTransform=group;
            zoom.BeginAnimation(ScaleTransform.ScaleXProperty,Curve(1,.96,120));
            zoom.BeginAnimation(ScaleTransform.ScaleYProperty,Curve(1,.96,120));
            offset.BeginAnimation(TranslateTransform.YProperty,Curve(0,2,120));
        }
        internal static void Slide(FrameworkElement elem,double dx,int ms=300) {
            if (!Enabled || Math.Abs(dx)<.5) return;
            var tx=new TranslateTransform(); elem.RenderTransform=tx;
            tx.BeginAnimation(TranslateTransform.XProperty,Curve(dx,0,ms,ms==120));
        }
        internal static void IconChange(FrameworkElement icon) {
            if(!Enabled || icon==null) return;
            var scale=new ScaleTransform(); icon.RenderTransformOrigin=new Point(.5,.5); icon.RenderTransform=scale;
            var a=Spring(.72,1,600,30,300);
            scale.BeginAnimation(ScaleTransform.ScaleXProperty,a); scale.BeginAnimation(ScaleTransform.ScaleYProperty,a);
            icon.BeginAnimation(UIElement.OpacityProperty,Curve(.3,1,120));
        }
        internal static void Press(object sender,DependencyPropertyChangedEventArgs ev) {
            var button=(Button)sender;
            if(!Enabled || !button.IsLoaded || button.ActualWidth>150) return;
            var tx=button.RenderTransform as ScaleTransform;
            if(tx==null || tx.IsFrozen) {
                if(!button.RenderTransform.Value.IsIdentity) return;
                tx=new ScaleTransform(); button.RenderTransform=tx; button.RenderTransformOrigin=new Point(.5,.5);
            }
            double before=tx.ScaleX, to=button.IsMouseCaptureWithin ? .965 : 1;
            tx.ScaleX=tx.ScaleY=to;
            var animation=to<1 ? Curve(before,to,60,true):Spring(before,to,450,26,300);
            tx.BeginAnimation(ScaleTransform.ScaleXProperty,animation); tx.BeginAnimation(ScaleTransform.ScaleYProperty,animation);
        }
        internal static void Pulse(FrameworkElement dot) {
            if (!Enabled) return;
            dot.Loaded+=delegate {
                if(!Enabled) return;
                var a=new DoubleAnimation(1,.38,Ms(600)) { AutoReverse=true,RepeatBehavior=RepeatBehavior.Forever,EasingFunction=new SineEase { EasingMode=EasingMode.EaseInOut } };
                dot.BeginAnimation(UIElement.OpacityProperty,a);
            };
            dot.Unloaded+=delegate { dot.BeginAnimation(UIElement.OpacityProperty,null); };
        }
        internal static void Rotate(FrameworkElement ring) {
            var tx=new RotateTransform(); ring.RenderTransformOrigin=new Point(.5,.5); ring.RenderTransform=tx;
            ring.Loaded+=delegate { if(Enabled) tx.BeginAnimation(RotateTransform.AngleProperty,new DoubleAnimation(0,360,Ms(1300)) { RepeatBehavior=RepeatBehavior.Forever }); };
            ring.Unloaded+=delegate { tx.BeginAnimation(RotateTransform.AngleProperty,null); };
        }
        internal static FrameworkElement QuietDots() {
            var row=U.Row();
            for(int i=0;i<3;i++) {
                int delay=i*150;var tx=new TranslateTransform();
                var dot=U.Space(new Ellipse { Width=3.5, Height=3.5, Fill=U.Brush("#D98B6D"), RenderTransform=tx },1.75,0,1.75);
                dot.Loaded+=delegate {
                    if(!Enabled) return;
                    var a=new DoubleAnimationUsingKeyFrames { BeginTime=Ms(delay), Duration=Ms(1900),RepeatBehavior=RepeatBehavior.Forever };
                    var ease=Spline(.4,0,.2,1);
                    a.KeyFrames.Add(new SplineDoubleKeyFrame(-3,KeyTime.FromTimeSpan(Ms(280)),ease));
                    a.KeyFrames.Add(new SplineDoubleKeyFrame(0,KeyTime.FromTimeSpan(Ms(625)),ease));
                    tx.BeginAnimation(TranslateTransform.YProperty,a);
                };
                dot.Unloaded+=delegate { tx.BeginAnimation(TranslateTransform.YProperty,null); }; row.Children.Add(dot);
            }
            return row;
        }
    }
}
