using System;
using System.Collections.Generic;
using System.Windows;
using System.Windows.Controls;
using System.Windows.Controls.Primitives;
using System.Windows.Media;
using System.Windows.Media.Animation;
using System.Windows.Media.Effects;
using System.Windows.Media.Imaging;
using System.Windows.Shapes;
using System.Windows.Threading;

namespace SuperCodex {
    // A timing curve: a cubic Bézier the framework evaluates itself, or a table of samples
    // for the shapes a KeySpline cannot hold (overshoot above 1, springs).
    internal sealed class Ease {
        internal readonly KeySpline Spline;
        internal readonly double[] Table;   // progress at equal steps of time, first 0, last 1
        internal readonly int Natural;      // a spring's own settling time in ms; 0 for a curve
        readonly double x1, y1, x2, y2;

        Ease(double a,double b,double c,double d,bool sampled) {
            x1=a; y1=b; x2=c; y2=d;
            if(sampled) { Table=new double[33]; for(int i=0;i<=32;i++) Table[i]=Curve(i/32d); Table[32]=1; }
            else { Spline=new KeySpline(a,b,c,d); Spline.Freeze(); }
        }
        Ease(double[] table,int natural) { Table=table; Natural=natural; }

        // y may leave 0…1 (an overshoot); then the curve is sampled.
        internal static Ease Bezier(double a,double b,double c,double d) { return new Ease(a,b,c,d,b<0 || b>1 || d<0 || d>1); }
        internal static Ease Samples(int ms,params double[] table) { return new Ease(table,ms); }

        // A damped spring released at rest: m·x″ + c·x′ + k·(x − 1) = 0, all three regimes.
        internal static Ease Spring(double k,double c,double m=1) {
            double w=Math.Sqrt(k/m), z=c/(2*Math.Sqrt(k*m));
            Func<double,double> x;
            if(z<1-1e-6) { double wd=w*Math.Sqrt(1-z*z); x=t=>1-Math.Exp(-z*w*t)*(Math.Cos(wd*t)+z*w/wd*Math.Sin(wd*t)); }
            else if(z<=1+1e-6) x=t=>1-Math.Exp(-w*t)*(1+w*t);
            else { double r=Math.Sqrt(z*z-1), s1=-w*(z-r), s2=-w*(z+r); x=t=>1-(s2*Math.Exp(s1*t)-s1*Math.Exp(s2*t))/(s2-s1); }
            // Settled once it stays within a thousandth of the target.
            double end=.06;
            for(double t=2.4;t>.06;t-=.004) if(Math.Abs(x(t)-1)>.001) { end=t+.004; break; }
            int ms=(int)Math.Ceiling(end*100)*10, n=Math.Max(8,ms/8);
            var table=new double[n+1];
            for(int i=0;i<n;i++) table[i]=x(end*i/n);
            table[0]=0; table[n]=1;
            return new Ease(table,ms);
        }

        double Curve(double x) {
            double cx=3*x1, bx=3*(x2-x1)-cx, ax=1-cx-bx, t=x;
            for(int i=0;i<8;i++) {
                double f=((ax*t+bx)*t+cx)*t-x, slope=(3*ax*t+2*bx)*t+cx;
                if(Math.Abs(f)<1e-7 || Math.Abs(slope)<1e-7) break;
                t-=f/slope;
            }
            if(t<0 || t>1 || Math.Abs(((ax*t+bx)*t+cx)*t-x)>1e-4) {
                double lo=0, hi=1;
                for(int i=0;i<40;i++) { t=(lo+hi)/2; if(((ax*t+bx)*t+cx)*t<x) lo=t; else hi=t; }
            }
            double cy=3*y1, by=3*(y2-y1)-cy, ay=1-cy-by;
            return ((ay*t+by)*t+cy)*t;
        }
        // Progress at a fraction of the duration, for motion stepped by hand.
        internal double At(double t) {
            if(t<=0) return 0; if(t>=1) return 1;
            if(Table==null) return Curve(t);
            double at=t*(Table.Length-1); int i=(int)at;
            return Table[i]+(Table[i+1]-Table[i])*(at-i);
        }
    }

    // Where an element comes from when it enters, and goes to when it leaves.
    internal sealed class Look {
        internal double X, Y, Scale=1, Angle;
        internal int Ms=Motion.Slow, FadeMs;
        internal Ease Ease=Motion.Out, FadeEase;
        internal Point Origin=new Point(.5,.5);
        internal Look With(Point origin) { return new Look { X=X,Y=Y,Scale=Scale,Angle=Angle,Ms=Ms,FadeMs=FadeMs,Ease=Ease,FadeEase=FadeEase,Origin=origin }; }
    }

    // One table for every duration, curve and spring in the app, and the few primitives all
    // motion goes through. The values are the ones the web client was designed with
    // (web/src/styles/base.css: --t-*, --ease-*), which match the Claude desktop tokens
    // (60 / 120 / 200 / 300 / 450 ms); see docs/desktop.md.
    //
    // Rules the primitives keep:
    //  - A property ends on its plain value: the target is set first and the animation only
    //    covers the way there, so nothing is left held by a finished clock.
    //  - A new animation starts from wherever the last one had got to.
    //  - Opacity and transforms run on the render thread; only sizes are stepped by layout.
    //  - What arrives stands where it comes from through the frame that lays it out, and
    //    sets off on the next: a new page can take several frames' worth of time to
    //    measure, and a clock started before that would have run past its fastest part
    //    by the time anything is drawn.
    //  - With animations turned off in Windows everything jumps to its end state.
    internal static class Motion {
        internal const int Press=60, Fast=110, Snap=120, Med=190, Slow=300, Release=450;
        internal static readonly Ease
            Out=Ease.Bezier(.22,1,.36,1),          // entrances and anything that settles
            Decel=Ease.Bezier(.165,.84,.44,1),     // exits
            Snappy=Ease.Bezier(.32,.72,0,1),       // a thumb snapping to its slot
            InOut=Ease.Bezier(.65,0,.35,1),        // loops that breathe
            Expand=Ease.Bezier(.19,1,.22,1),       // heights opening
            Hop=Ease.Bezier(.4,0,.2,1),            // the thinking dots
            Plain=Ease.Bezier(.25,.1,.25,1),       // CSS "ease": colours and fades
            Line=Ease.Bezier(0,0,1,1),
            Overshoot=Ease.Bezier(.34,1.36,.64,1), // pills, toasts, the action button
            Squish=Ease.Samples(Release,0,.2459,.6526,.9468,1.0764,1.0915,1.0585,1.0219,.9993,.9914,.9921,.9957,.9988,1.0004,1),
            Bubble=Ease.Spring(450,24);            // a sent message

        static readonly string forced=Environment.GetEnvironmentVariable("SC_MOTION");
        internal static bool Enabled {
            // A capture (documentation, tests) is of the settled interface.
            get { return String.IsNullOrEmpty(Program.Capture) && (forced=="1" || forced!="0" && SystemParameters.ClientAreaAnimation && !SystemParameters.HighContrast); }
        }

        // ───────────── looks ─────────────
        internal static readonly Look
            Item=new Look { Y=5,Ms=260 },                               // a new row in a conversation
            Row=new Look { X=-6 },                                      // a row in the sidebar
            View=new Look { Y=6 },                                      // a page taking the place of another
            Rise=new Look { Y=8,Ms=360 },                               // welcome content, empty states
            Panel=new Look { X=14 },                                    // the side panel's content
            Body=new Look { Y=-4 },                                     // what a collapsed row opens to
            Pill=new Look { Y=6,Scale=.9,Ease=Overshoot },              // chips, attachments
            Approval=new Look { Y=6,Scale=.985,Ease=Overshoot },        // a request for permission
            Modal=new Look { Y=10,Scale=.972 },
            ModalOut=new Look { Y=6,Scale=.97,Ms=150,Ease=Decel },
            Toast=new Look { Y=-12,Scale=.94,Ease=Overshoot,FadeMs=Med,FadeEase=Plain },
            ToastOut=new Look { Y=-6,Ms=170,Ease=Decel },
            Sent=new Look { Y=8,Scale=.94,Ms=Bubble.Natural,Ease=Bubble,FadeMs=150,FadeEase=Out,Origin=new Point(1,1) },
            Tab=new Look { Y=3,Scale=.96 },
            Swap=new Look { Y=4,Ms=Med },
            Splash=new Look { Scale=.8,Ms=520,Ease=Overshoot,FadeMs=260,FadeEase=Plain },
            Fade=new Look { Ms=Med,Ease=Plain },
            FadeOut=new Look { Ms=150,Ease=Decel },
            Deeper=new Look { X=18 },                                   // into a page under the one shown
            Shallower=new Look { X=-18 },                               // and back out of it
            Soft=new Look { Y=3,Ms=Med };                               // one view of a panel for another
        // A floating layer grows out of the corner nearest to what opened it.
        internal static Look Pop(bool above,bool right) {
            return new Look { Y=above?4:-4,Scale=.955,Ms=Med,Origin=new Point(right?1:0,above?1:0) };
        }
        internal static Look PopOut(bool above,bool right) {
            return new Look { Y=above?2:-2,Scale=.97,Ms=Snap,Ease=Decel,Origin=new Point(right?1:0,above?1:0) };
        }

        // ───────────── plumbing ─────────────
        static TimeSpan Time(double ms) { return TimeSpan.FromMilliseconds(ms); }

        // From one value to another, holding the first through an optional delay.
        internal static DoubleAnimationUsingKeyFrames Tween(double from,double to,int ms,Ease ease,int delay=0) {
            var a=new DoubleAnimationUsingKeyFrames { Duration=Time(delay+ms),FillBehavior=FillBehavior.Stop };
            a.KeyFrames.Add(new DiscreteDoubleKeyFrame(from,KeyTime.FromTimeSpan(TimeSpan.Zero)));
            if(delay>0) a.KeyFrames.Add(new DiscreteDoubleKeyFrame(from,KeyTime.FromTimeSpan(Time(delay))));
            if(ease.Table==null) a.KeyFrames.Add(new SplineDoubleKeyFrame(to,KeyTime.FromTimeSpan(Time(delay+ms)),ease.Spline));
            else {
                int n=ease.Table.Length-1;
                for(int i=1;i<=n;i++) a.KeyFrames.Add(new LinearDoubleKeyFrame(from+(to-from)*ease.Table[i],KeyTime.FromTimeSpan(Time(delay+ms*(double)i/n))));
            }
            return a;
        }

        // Move a property to a value from wherever it is now.
        internal static void To(DependencyObject target,DependencyProperty property,double to,int ms,Ease ease,int delay=0,Action done=null) {
            Play(target,property,(double)target.GetValue(property),to,ms,ease,delay,done);
        }
        internal static void Play(DependencyObject target,DependencyProperty property,double from,double to,int ms,Ease ease,int delay=0,Action done=null) {
            var subject=(IAnimatable)target;
            if(!Enabled || ms<=0 || Double.IsNaN(from) || Double.IsNaN(to) || (Math.Abs(from-to)<1e-4 && delay==0)) {
                subject.BeginAnimation(property,null); target.SetValue(property,to);
                if(done!=null) done();
                return;
            }
            target.SetValue(property,to);
            var a=Tween(from,to,ms,ease,delay);
            if(done!=null) a.Completed+=delegate { done(); };
            subject.BeginAnimation(property,a);
        }
        internal static void Settle(DependencyObject target,DependencyProperty property,double value) {
            ((IAnimatable)target).BeginAnimation(property,null); target.SetValue(property,value);
        }
        // Keep a property at a value without making it the property's own: whatever is
        // played next, or Settle, takes over.
        static void Hold(DependencyObject target,DependencyProperty property,double value) {
            ((IAnimatable)target).BeginAnimation(property,new DoubleAnimation(value,value,new Duration(TimeSpan.Zero)) { FillBehavior=FillBehavior.HoldEnd });
        }
        // Once the frame now being prepared has been laid out and drawn.
        internal static void Next(Action act) {
            if(!Enabled) { act(); return; }
            Dispatcher.CurrentDispatcher.BeginInvoke(DispatcherPriority.Loaded,act);
        }

        // The transforms motion owns on an element. Kept apart from whatever else the element
        // is, so two motions on one element compose instead of replacing each other.
        sealed class Rig {
            internal readonly ScaleTransform Size=new ScaleTransform(1,1);
            internal readonly RotateTransform Turn=new RotateTransform(0);
            internal readonly TranslateTransform Move=new TranslateTransform();
            internal readonly TransformGroup Group=new TransformGroup();
            internal int Stamp, Shift;
            internal bool Leaving;
            internal Rig() { Group.Children.Add(Size); Group.Children.Add(Turn); Group.Children.Add(Move); }
            internal void Rest() {
                Settle(Size,ScaleTransform.ScaleXProperty,1); Settle(Size,ScaleTransform.ScaleYProperty,1);
                Settle(Turn,RotateTransform.AngleProperty,0);
                Settle(Move,TranslateTransform.XProperty,0); Settle(Move,TranslateTransform.YProperty,0);
            }
        }
        static readonly DependencyProperty RigProperty=DependencyProperty.RegisterAttached("MotionRig",typeof(Rig),typeof(Motion));
        static Rig Of(UIElement el) {
            var rig=(Rig)el.GetValue(RigProperty);
            if(rig==null) { rig=new Rig(); el.SetValue(RigProperty,rig); }
            if(el.RenderTransform!=rig.Group) el.RenderTransform=rig.Group;
            return rig;
        }
        internal static Transform TransformOf(UIElement el) { return Of(el).Group; }

        // ───────────── entering and leaving ─────────────
        internal static void In(FrameworkElement el,Look k,int delay=0,Action done=null) {
            var rig=Of(el); int mine=++rig.Stamp;
            bool back=rig.Leaving; rig.Leaving=false;
            int fade=k.FadeMs>0?k.FadeMs:k.Ms; var fadeEase=k.FadeEase??k.Ease;
            if(!Enabled) { Settle(el,UIElement.OpacityProperty,1); rig.Rest(); if(done!=null) done(); return; }
            el.RenderTransformOrigin=k.Origin;
            if(back) {
                // Called back while leaving: turn round from where it is.
                if(done!=null) After(Math.Max(fade,k.Ms),delegate { if(rig.Stamp==mine) done(); });
                To(el,UIElement.OpacityProperty,1,fade,fadeEase);
                To(rig.Move,TranslateTransform.XProperty,0,k.Ms,k.Ease); To(rig.Move,TranslateTransform.YProperty,0,k.Ms,k.Ease);
                To(rig.Size,ScaleTransform.ScaleXProperty,1,k.Ms,k.Ease); To(rig.Size,ScaleTransform.ScaleYProperty,1,k.Ms,k.Ease);
                To(rig.Turn,RotateTransform.AngleProperty,0,k.Ms,k.Ease);
                return;
            }
            rig.Rest();
            Hold(el,UIElement.OpacityProperty,0);
            if(k.X!=0) Hold(rig.Move,TranslateTransform.XProperty,k.X);
            if(k.Y!=0) Hold(rig.Move,TranslateTransform.YProperty,k.Y);
            if(k.Scale!=1) { Hold(rig.Size,ScaleTransform.ScaleXProperty,k.Scale); Hold(rig.Size,ScaleTransform.ScaleYProperty,k.Scale); }
            if(k.Angle!=0) Hold(rig.Turn,RotateTransform.AngleProperty,k.Angle);
            Next(delegate {
                if(rig.Stamp!=mine) return;
                if(done!=null) After(delay+Math.Max(fade,k.Ms),delegate { if(rig.Stamp==mine) done(); });
                Play(el,UIElement.OpacityProperty,0,1,fade,fadeEase,delay);
                if(k.X!=0) Play(rig.Move,TranslateTransform.XProperty,k.X,0,k.Ms,k.Ease,delay);
                if(k.Y!=0) Play(rig.Move,TranslateTransform.YProperty,k.Y,0,k.Ms,k.Ease,delay);
                if(k.Scale!=1) { Play(rig.Size,ScaleTransform.ScaleXProperty,k.Scale,1,k.Ms,k.Ease,delay); Play(rig.Size,ScaleTransform.ScaleYProperty,k.Scale,1,k.Ms,k.Ease,delay); }
                if(k.Angle!=0) Play(rig.Turn,RotateTransform.AngleProperty,k.Angle,0,k.Ms,k.Ease,delay);
            });
        }
        internal static void After(int ms,Action act) {
            if(ms<=0 || !Enabled) { act(); return; }
            var timer=new DispatcherTimer { Interval=Time(ms) };
            timer.Tick+=delegate { timer.Stop(); act(); };
            timer.Start();
        }
        // Leave, then hand the element back at rest for whoever shows it next.
        internal static void Leave(FrameworkElement el,Look k,Action done) {
            var rig=Of(el); int stamp=++rig.Stamp;
            Action finish=delegate {
                if(rig.Stamp!=stamp) return;
                rig.Leaving=false;
                if(done!=null) done();
                if(rig.Stamp!=stamp) return;
                Settle(el,UIElement.OpacityProperty,1); rig.Rest();
            };
            if(!Enabled || !el.IsVisible) { finish(); return; }
            rig.Leaving=true; el.RenderTransformOrigin=k.Origin;
            To(rig.Move,TranslateTransform.XProperty,k.X,k.Ms,k.Ease); To(rig.Move,TranslateTransform.YProperty,k.Y,k.Ms,k.Ease);
            To(rig.Size,ScaleTransform.ScaleXProperty,k.Scale,k.Ms,k.Ease); To(rig.Size,ScaleTransform.ScaleYProperty,k.Scale,k.Ms,k.Ease);
            var fade=Tween(el.Opacity,0,k.FadeMs>0?k.FadeMs:k.Ms,k.FadeEase??k.Ease);
            fade.Completed+=delegate { finish(); };
            el.Opacity=0; el.BeginAnimation(UIElement.OpacityProperty,fade);
        }
        // Arrive from an offset: the element is already laid out where it belongs.
        internal static void From(FrameworkElement el,double dx,double dy,int ms,Ease ease) {
            var rig=Of(el);
            if(!Enabled) { rig.Rest(); return; }
            double x=rig.Move.X+dx, y=rig.Move.Y+dy; int stamp=rig.Stamp, shift=++rig.Shift;
            if(dx!=0) Hold(rig.Move,TranslateTransform.XProperty,x);
            if(dy!=0) Hold(rig.Move,TranslateTransform.YProperty,y);
            Next(delegate {
                if(rig.Stamp!=stamp || rig.Shift!=shift) return;
                if(dx!=0) Play(rig.Move,TranslateTransform.XProperty,x,0,ms,ease);
                if(dy!=0) Play(rig.Move,TranslateTransform.YProperty,y,0,ms,ease);
            });
        }
        // Forget anything in flight and stand at rest (an element about to be reused).
        internal static void Rest(FrameworkElement el) {
            var rig=(Rig)el.GetValue(RigProperty);
            if(rig==null) return;
            rig.Stamp++; rig.Leaving=false; Settle(el,UIElement.OpacityProperty,1); rig.Rest();
        }
        internal static bool Leaving(UIElement el) { var rig=(Rig)el.GetValue(RigProperty); return rig!=null && rig.Leaving; }
        // Children enter one after another; the tail of a long list comes together.
        internal static void Stagger(IEnumerable<FrameworkElement> items,Look k,int step=30,int most=8,int delay=0) {
            int n=0;
            foreach(var item in items) In(item,k,delay+Math.Min(n++,most)*step);
        }
        // A picture of an element leaves in its place: the element itself is free to be
        // cleared, reused or shown again at once.
        // Take the picture of the surface alone and give the copy a shadow of its own: a
        // blurred shadow is quick for the graphics card and slow to draw into a bitmap.
        internal static void Ghost(FrameworkElement el,Canvas layer,Look k,Effect shadow=null) {
            if(!Enabled || !el.IsVisible || el.ActualWidth<1 || el.ActualHeight<1 || PresentationSource.FromVisual(el)==null) return;
            var dpi=VisualTreeHelper.GetDpi(el);
            double w=el.ActualWidth, h=el.ActualHeight;
            var paint=new DrawingVisual();
            using(var dc=paint.RenderOpen())
                dc.DrawRectangle(new VisualBrush(el) { Stretch=Stretch.None,ViewboxUnits=BrushMappingMode.Absolute,Viewbox=new Rect(0,0,w,h) },null,new Rect(0,0,w,h));
            var picture=new RenderTargetBitmap((int)Math.Ceiling(w*dpi.DpiScaleX),(int)Math.Ceiling(h*dpi.DpiScaleY),dpi.PixelsPerInchX,dpi.PixelsPerInchY,PixelFormats.Pbgra32);
            picture.Render(paint); picture.Freeze();
            var copy=new Image { Source=picture,Width=w,Height=h,IsHitTestVisible=false,Effect=shadow };
            var at=el.TranslatePoint(new Point(),layer);
            Canvas.SetLeft(copy,at.X); Canvas.SetTop(copy,at.Y);
            layer.Children.Add(copy);
            Leave(copy,k,delegate { layer.Children.Remove(copy); });
        }

        // One face of a control that has several: move to a pose and stay there.
        internal static void Pose(FrameworkElement el,double opacity,double scale,double angle,int ms,Ease ease,int fadeMs=0,Ease fadeEase=null) {
            var rig=Of(el); rig.Stamp++; rig.Leaving=false; el.RenderTransformOrigin=new Point(.5,.5);
            Settle(rig.Move,TranslateTransform.XProperty,0); Settle(rig.Move,TranslateTransform.YProperty,0);
            bool now=!el.IsLoaded;
            To(el,UIElement.OpacityProperty,opacity,now?0:fadeMs>0?fadeMs:ms,fadeEase??ease);
            To(rig.Size,ScaleTransform.ScaleXProperty,scale,now?0:ms,ease); To(rig.Size,ScaleTransform.ScaleYProperty,scale,now?0:ms,ease);
            To(rig.Turn,RotateTransform.AngleProperty,angle,now?0:ms,ease);
        }
        // A colour of the element's own (never a brush shared through the palette).
        internal static void Tint(SolidColorBrush brush,Color to,int ms=Med) {
            if(brush.IsFrozen) return;
            Color from=brush.Color;
            if(!Enabled || ms<=0 || from==to) { brush.BeginAnimation(SolidColorBrush.ColorProperty,null); brush.Color=to; return; }
            brush.Color=to;
            brush.BeginAnimation(SolidColorBrush.ColorProperty,new ColorAnimation(from,to,Time(ms)) { FillBehavior=FillBehavior.Stop,EasingFunction=null });
        }

        // ───────────── touch ─────────────
        // A button gives under the pointer and springs back (60 ms in, 450 ms out); some
        // also lift a little under the pointer. Rows and other wide things do not move.
        sealed class Touch { internal double Hover=1, Down=.975; internal bool Always; }
        static readonly DependencyProperty TouchProperty=DependencyProperty.RegisterAttached("MotionTouch",typeof(Touch),typeof(Motion));
        internal static void Feel(ButtonBase button,double hover=1,double down=.975) {
            var touch=(Touch)button.GetValue(TouchProperty);
            if(touch==null) {
                touch=new Touch(); button.SetValue(TouchProperty,touch);
                button.IsMouseCaptureWithinChanged+=delegate { Respond(button,touch); };
                button.MouseEnter+=delegate { if(touch.Hover!=1) Respond(button,touch); };
                button.MouseLeave+=delegate { if(touch.Hover!=1) Respond(button,touch); };
                button.IsEnabledChanged+=delegate { if(touch.Hover!=1) Respond(button,touch); };
            } else touch.Always=true;
            touch.Hover=hover; touch.Down=down;
        }
        static void Respond(ButtonBase button,Touch touch) {
            if(!button.IsLoaded) return;
            if(!touch.Always && (button.ActualWidth>190 || button.HorizontalContentAlignment==HorizontalAlignment.Stretch)) return;
            var rig=Of(button); button.RenderTransformOrigin=new Point(.5,.5);
            bool down=button.IsMouseCaptureWithin;
            double to=down ? touch.Down : button.IsMouseOver && button.IsEnabled ? touch.Hover : 1;
            bool released=!down && rig.Size.ScaleX<Math.Min(1,touch.Hover)-.004;
            int ms=down ? Press : released ? Release : Fast; var ease=down ? Decel : released ? Squish : Out;
            To(rig.Size,ScaleTransform.ScaleXProperty,to,ms,ease); To(rig.Size,ScaleTransform.ScaleYProperty,to,ms,ease);
        }
        // A switch: the template puts the thumb at its end at once; this carries it there
        // and lets the track's colour follow.
        internal static void Switch(ToggleButton box) {
            RoutedEventHandler moved=delegate {
                if(!box.IsLoaded || !Enabled || box.Template==null) return;
                bool on=box.IsChecked==true;
                var dot=box.Template.FindName("dot",box) as FrameworkElement; var fill=box.Template.FindName("fill",box) as FrameworkElement;
                if(dot!=null) From(dot,on?-12:12,0,Med,Overshoot);
                if(fill!=null) fill.BeginAnimation(UIElement.OpacityProperty,Tween(on?0:1,on?1:0,Med,Plain));
            };
            box.Checked+=moved; box.Unchecked+=moved;
        }
        // A box that was just ticked: the tick lands with a small bounce.
        internal static void Check(ToggleButton box) {
            box.Checked+=delegate {
                if(!box.IsLoaded || !Enabled || box.Template==null) return;
                var fill=box.Template.FindName("fill",box) as FrameworkElement;
                if(fill==null) return;
                var rig=Of(fill); fill.RenderTransformOrigin=new Point(.5,.5);
                var pop=new DoubleAnimationUsingKeyFrames { Duration=Time(Med),FillBehavior=FillBehavior.Stop };
                pop.KeyFrames.Add(new DiscreteDoubleKeyFrame(.78,KeyTime.FromPercent(0)));
                pop.KeyFrames.Add(new SplineDoubleKeyFrame(1.08,KeyTime.FromPercent(.6),Out.Spline));
                pop.KeyFrames.Add(new SplineDoubleKeyFrame(1,KeyTime.FromPercent(1),Plain.Spline));
                rig.Size.BeginAnimation(ScaleTransform.ScaleXProperty,pop); rig.Size.BeginAnimation(ScaleTransform.ScaleYProperty,pop);
                fill.BeginAnimation(UIElement.OpacityProperty,Tween(0,1,Fast,Plain));
            };
            box.Unchecked+=delegate {
                if(!box.IsLoaded || !Enabled || box.Template==null) return;
                var fill=box.Template.FindName("fill",box) as FrameworkElement;
                if(fill!=null) fill.BeginAnimation(UIElement.OpacityProperty,Tween(1,0,Fast,Plain));
            };
        }
        // A wrong answer: the element shakes its head.
        internal static void Shake(FrameworkElement el) {
            if(!Enabled) return;
            var a=new DoubleAnimationUsingKeyFrames { Duration=Time(380),FillBehavior=FillBehavior.Stop };
            double[] at={ 0,-9,8,-6,4,-2,0 };
            for(int i=0;i<at.Length;i++) a.KeyFrames.Add(new SplineDoubleKeyFrame(at[i],KeyTime.FromPercent(i==at.Length-1?1:i*.15),Plain.Spline));
            Of(el).Move.BeginAnimation(TranslateTransform.XProperty,a);
        }

        // ───────────── things that keep moving ─────────────
        static void Loop(FrameworkElement owner,Action start,Action stop) {
            owner.Loaded+=delegate { if(Enabled) start(); };
            owner.Unloaded+=delegate { stop(); };
            if(owner.IsLoaded && Enabled) start();
        }
        internal static void Spin(FrameworkElement el,int period) {
            var turn=new RotateTransform(); el.RenderTransformOrigin=new Point(.5,.5); el.RenderTransform=turn;
            Loop(el,delegate { turn.BeginAnimation(RotateTransform.AngleProperty,new DoubleAnimation(0,360,Time(period)) { RepeatBehavior=RepeatBehavior.Forever }); },
                delegate { turn.BeginAnimation(RotateTransform.AngleProperty,null); });
        }
        // Opacity (and size, when asked) swinging between two values.
        internal static void Breathe(FrameworkElement el,double low,double high,int period,double small=1) {
            var size=new ScaleTransform(1,1);
            if(small!=1) { el.RenderTransformOrigin=new Point(.5,.5); el.RenderTransform=size; }
            Loop(el,delegate {
                el.BeginAnimation(UIElement.OpacityProperty,Swing(high,low,period));
                if(small!=1) { size.BeginAnimation(ScaleTransform.ScaleXProperty,Swing(1,small,period)); size.BeginAnimation(ScaleTransform.ScaleYProperty,Swing(1,small,period)); }
            },delegate {
                el.BeginAnimation(UIElement.OpacityProperty,null);
                size.BeginAnimation(ScaleTransform.ScaleXProperty,null); size.BeginAnimation(ScaleTransform.ScaleYProperty,null);
            });
        }
        static DoubleAnimationUsingKeyFrames Swing(double a,double b,int period) {
            var swing=new DoubleAnimationUsingKeyFrames { Duration=Time(period),RepeatBehavior=RepeatBehavior.Forever };
            swing.KeyFrames.Add(new DiscreteDoubleKeyFrame(a,KeyTime.FromPercent(0)));
            swing.KeyFrames.Add(new SplineDoubleKeyFrame(b,KeyTime.FromPercent(.5),InOut.Spline));
            swing.KeyFrames.Add(new SplineDoubleKeyFrame(a,KeyTime.FromPercent(1),InOut.Spline));
            return swing;
        }
        // A ring that keeps leaving a control that is listening.
        internal static FrameworkElement Halo(string color,double side) {
            var size=new ScaleTransform(1,1);
            var ring=new Ellipse { Width=side,Height=side,Fill=U.Brush(color),IsHitTestVisible=false,RenderTransformOrigin=new Point(.5,.5),RenderTransform=size,Opacity=0 };
            Loop(ring,delegate {
                var grow=new DoubleAnimationUsingKeyFrames { Duration=Time(1400),RepeatBehavior=RepeatBehavior.Forever };
                grow.KeyFrames.Add(new DiscreteDoubleKeyFrame(1,KeyTime.FromPercent(0))); grow.KeyFrames.Add(new SplineDoubleKeyFrame(1.45,KeyTime.FromPercent(.5),InOut.Spline)); grow.KeyFrames.Add(new DiscreteDoubleKeyFrame(1,KeyTime.FromPercent(1)));
                var fade=new DoubleAnimationUsingKeyFrames { Duration=Time(1400),RepeatBehavior=RepeatBehavior.Forever };
                fade.KeyFrames.Add(new DiscreteDoubleKeyFrame(.42,KeyTime.FromPercent(0))); fade.KeyFrames.Add(new SplineDoubleKeyFrame(0,KeyTime.FromPercent(.5),InOut.Spline)); fade.KeyFrames.Add(new DiscreteDoubleKeyFrame(0,KeyTime.FromPercent(1)));
                size.BeginAnimation(ScaleTransform.ScaleXProperty,grow); size.BeginAnimation(ScaleTransform.ScaleYProperty,grow); ring.BeginAnimation(UIElement.OpacityProperty,fade);
            },delegate { size.BeginAnimation(ScaleTransform.ScaleXProperty,null); size.BeginAnimation(ScaleTransform.ScaleYProperty,null); ring.BeginAnimation(UIElement.OpacityProperty,null); });
            return ring;
        }
        // The dot of a session that is working: a core that tightens and relaxes.
        internal static FrameworkElement Beat(string color,double side=6) {
            var dot=new Ellipse { Width=side,Height=side,Fill=U.Brush(color) };
            Breathe(dot,.7,1,1600,.55); return dot;
        }
        // Three dots rising in turn while the model thinks.
        internal static FrameworkElement QuietDots(string color="#D98B6D") {
            var row=new StackPanel { Orientation=Orientation.Horizontal,VerticalAlignment=VerticalAlignment.Center,Height=10 };
            for(int i=0;i<3;i++) {
                int delay=i*150; var move=new TranslateTransform();
                var dot=new Ellipse { Width=3,Height=3,Fill=U.Brush(color),RenderTransform=move,Margin=new Thickness(i==0?0:3.5,0,0,0),VerticalAlignment=VerticalAlignment.Center };
                Loop(dot,delegate {
                    var fade=new DoubleAnimationUsingKeyFrames { BeginTime=Time(delay),Duration=Time(1900),RepeatBehavior=RepeatBehavior.Forever };
                    var hop=new DoubleAnimationUsingKeyFrames { BeginTime=Time(delay),Duration=Time(1900),RepeatBehavior=RepeatBehavior.Forever };
                    Frame(fade,0,0); Frame(fade,.08,0); Frame(fade,.22,1); Frame(fade,.70,1); Frame(fade,.90,0); Frame(fade,1,0);
                    Frame(hop,0,2); Frame(hop,.08,2); Frame(hop,.22,-2.5); Frame(hop,.36,0); Frame(hop,1,0);
                    dot.Opacity=0;
                    dot.BeginAnimation(UIElement.OpacityProperty,fade); move.BeginAnimation(TranslateTransform.YProperty,hop);
                },delegate { dot.BeginAnimation(UIElement.OpacityProperty,null); move.BeginAnimation(TranslateTransform.YProperty,null); dot.Opacity=1; });
                row.Children.Add(dot);
            }
            return row;
        }
        static void Frame(DoubleAnimationUsingKeyFrames a,double at,double value) {
            if(at==0) a.KeyFrames.Add(new DiscreteDoubleKeyFrame(value,KeyTime.FromPercent(0)));
            else a.KeyFrames.Add(new SplineDoubleKeyFrame(value,KeyTime.FromPercent(at),Hop.Spline));
        }
        // A ring with a quarter lit, turning: something is being fetched.
        internal static FrameworkElement Spinner(double side=14,string color="#BCBCB9") {
            double r=side/2-.9;
            var arc=new Path { Stroke=U.Brush(color),StrokeThickness=1.6,StrokeStartLineCap=PenLineCap.Round,StrokeEndLineCap=PenLineCap.Round,
                Data=Geometry.Parse(String.Format(System.Globalization.CultureInfo.InvariantCulture,"M{0},{1} A{2},{2} 0 0 1 {3},{0}",side/2,.9,r,side-.9)) };
            var ring=new Grid { Width=side,Height=side,VerticalAlignment=VerticalAlignment.Center,IsHitTestVisible=false };
            ring.Children.Add(new Ellipse { Stroke=U.Brush(color),StrokeThickness=1.6,Opacity=.22,Margin=new Thickness(.1) });
            ring.Children.Add(arc);
            Spin(ring,720); return ring;
        }
        // Text with a highlight passing across it while its subject is in progress.
        static readonly DependencyProperty InkProperty=DependencyProperty.RegisterAttached("MotionInk",typeof(Brush),typeof(Motion));
        internal static void Shimmer(TextBlock text,bool on) {
            var plain=(Brush)text.GetValue(InkProperty);
            if(!on) { if(plain!=null) { text.Foreground=plain; text.ClearValue(InkProperty); } return; }
            if(plain!=null || !Enabled) return;
            text.SetValue(InkProperty,text.Foreground);
            Color dim=(Color)ColorConverter.ConvertFromString(U.Light?"#8A8A8A":"#7A7A7A"), lit=(Color)ColorConverter.ConvertFromString(U.Light?"#111111":"#F2F2F2");
            var sweep=new TranslateTransform(-1.44,0);
            var brush=new LinearGradientBrush { StartPoint=new Point(0,0),EndPoint=new Point(1,0),MappingMode=BrushMappingMode.RelativeToBoundingBox,SpreadMethod=GradientSpreadMethod.Pad };
            brush.GradientStops.Add(new GradientStop(dim,0)); brush.GradientStops.Add(new GradientStop(dim,.35)); brush.GradientStops.Add(new GradientStop(lit,.5));
            brush.GradientStops.Add(new GradientStop(dim,.65)); brush.GradientStops.Add(new GradientStop(dim,1));
            var place=new TransformGroup(); place.Children.Add(new ScaleTransform(2.2,1)); place.Children.Add(sweep);
            brush.RelativeTransform=place; text.Foreground=brush;
            Loop(text,delegate { sweep.BeginAnimation(TranslateTransform.XProperty,new DoubleAnimation(-1.44,1.2,Time(1900)) { RepeatBehavior=RepeatBehavior.Forever }); },
                delegate { sweep.BeginAnimation(TranslateTransform.XProperty,null); });
        }
    }

    // Shows a share of its child, measured once at full size: a height (or width) that
    // opens and closes without the content being laid out again on every frame.
    internal sealed class Reveal : Decorator {
        internal static readonly DependencyProperty AmountProperty=DependencyProperty.Register("Amount",typeof(double),typeof(Reveal),
            new FrameworkPropertyMetadata(1d,FrameworkPropertyMetadataOptions.AffectsMeasure));
        internal bool Sideways;
        int stamp;
        internal Reveal() { ClipToBounds=true; IsOpen=true; }
        internal Reveal(UIElement child,bool open=true) : this() { Child=child; IsOpen=open; if(!open) { SetValue(AmountProperty,0d); Visibility=Visibility.Collapsed; } }
        internal bool IsOpen { get; private set; }
        internal double Amount { get { return (double)GetValue(AmountProperty); } }

        protected override Size MeasureOverride(Size available) {
            if(Child==null) return new Size();
            Child.Measure(Sideways ? new Size(Double.PositiveInfinity,available.Height) : new Size(available.Width,Double.PositiveInfinity));
            var full=Child.DesiredSize; double share=Math.Max(0,Amount);
            return Sideways ? new Size(full.Width*share,full.Height) : new Size(full.Width,full.Height*share);
        }
        protected override Size ArrangeOverride(Size final) {
            if(Child!=null) {
                var full=Child.DesiredSize;
                Child.Arrange(Sideways ? new Rect(0,0,full.Width,final.Height) : new Rect(0,0,final.Width,full.Height));
            }
            return final;
        }
        // Open or close; `then` runs once the new state is reached (not if it is reversed first).
        internal void Set(bool open,bool animate=true,Action then=null,int ms=Motion.Slow) {
            int mine=++stamp; IsOpen=open;
            if(open) Visibility=Visibility.Visible;
            Action end=delegate {
                if(mine!=stamp) return;
                if(!open) Visibility=Visibility.Collapsed;
                if(then!=null) then();
            };
            if(!animate || !IsLoaded) { Motion.Settle(this,AmountProperty,open?1:0); end(); return; }
            if(!open) { Motion.To(this,AmountProperty,0,ms,Motion.Decel,0,end); return; }
            // What is being opened may have just been built: it is measured in this frame
            // and starts to open on the next.
            Motion.Next(delegate { if(mine==stamp) Motion.To(this,AmountProperty,1,ms,Motion.Out,0,end); });
        }
    }

    // Wheel steps become a glide towards the place they add up to.
    internal static class Glide {
        sealed class Run { internal ScrollViewer View; internal double Target, Last; internal bool End; }
        static readonly List<Run> runs=new List<Run>();
        static TimeSpan stamp;
        static bool hooked;

        internal static void Attach(ScrollViewer view,double step=1) {
            view.PreviewMouseWheel+=delegate(object s,System.Windows.Input.MouseWheelEventArgs e) {
                if(e.Handled || view.ScrollableHeight<=0) return;
                // Leave the wheel to a scrolling child that can still move.
                for(var hit=e.OriginalSource as DependencyObject;hit!=null && hit!=view;hit=hit is Visual ? VisualTreeHelper.GetParent(hit) : LogicalTreeHelper.GetParent(hit)) {
                    var inner=hit as ScrollViewer;
                    if(inner!=null && inner.ScrollableHeight>0 && (e.Delta>0 ? inner.VerticalOffset>0 : inner.VerticalOffset<inner.ScrollableHeight)) return;
                }
                By(view,-e.Delta*step*.8); e.Handled=true;
            };
        }
        internal static void By(ScrollViewer view,double delta) {
            Run run=runs.Find(r=>r.View==view);
            if(!Motion.Enabled) { view.ScrollToVerticalOffset(view.VerticalOffset+delta); return; }
            if(run==null) { run=new Run { View=view,Target=view.VerticalOffset,Last=view.VerticalOffset }; runs.Add(run); }
            else if(Math.Abs(view.VerticalOffset-run.Last)>1) run.Target=view.VerticalOffset;
            run.Target=Math.Max(0,Math.Min(view.ScrollableHeight,run.Target+delta)); if(delta!=0) run.End=false;
            if(!hooked) { hooked=true; stamp=TimeSpan.Zero; CompositionTarget.Rendering+=Step; }
        }
        // All the way down, wherever the end has got to by the time it arrives.
        internal static void ToEnd(ScrollViewer view) {
            if(!Motion.Enabled || view.ScrollableHeight-view.VerticalOffset>view.ViewportHeight*6) { Stop(view); view.ScrollToEnd(); return; }
            By(view,0); runs.Find(r=>r.View==view).End=true;
        }
        internal static void Stop(ScrollViewer view) { runs.RemoveAll(r=>r.View==view); }
        internal static bool Moving(ScrollViewer view) { return runs.Exists(r=>r.View==view); }

        static void Step(object sender,EventArgs e) {
            var now=((RenderingEventArgs)e).RenderingTime;
            double dt=stamp==TimeSpan.Zero ? 16 : Math.Max(1,Math.Min(64,(now-stamp).TotalMilliseconds));
            if(now==stamp) return;
            stamp=now;
            for(int i=runs.Count-1;i>=0;i--) {
                var run=runs[i]; var view=run.View;
                // Someone else moved it (following the tail, a jump): theirs wins.
                if(Math.Abs(view.VerticalOffset-run.Last)>1 || !view.IsLoaded) { runs.RemoveAt(i); continue; }
                run.Target=run.End ? view.ScrollableHeight : Math.Min(run.Target,view.ScrollableHeight);
                double left=run.Target-view.VerticalOffset;
                if(Math.Abs(left)<.5) { view.ScrollToVerticalOffset(run.Target); runs.RemoveAt(i); continue; }
                double next=view.VerticalOffset+left*(1-Math.Exp(-dt/52));
                view.ScrollToVerticalOffset(next); run.Last=next;
            }
            if(runs.Count==0) { CompositionTarget.Rendering-=Step; hooked=false; }
        }
    }
}
