using System;
using System.Collections.Generic;
using System.Windows;
using System.Windows.Controls;
using System.Windows.Controls.Primitives;
using System.Windows.Media;
using System.Windows.Media.Effects;
using System.Windows.Shapes;
using System.Windows.Automation;

namespace SuperCodex {
    // Shared, DPI-independent geometry. Theme brushes and frozen paths are shared across views.
    internal static partial class U {
        static readonly Dictionary<string, SolidColorBrush> palette = new Dictionary<string, SolidColorBrush>(StringComparer.OrdinalIgnoreCase);
        static readonly Dictionary<string, Geometry> paths = new Dictionary<string, Geometry>();
        internal static SolidColorBrush Brush(string hex) {
            SolidColorBrush brush;
            if (palette.TryGetValue(hex, out brush)) return brush;
            brush = new SolidColorBrush(Ink(hex));
            if (palette.Count < 256) palette[hex] = brush;
            return brush;
        }
        internal static TextBlock Text(string text, double size=14, string color="#E8E8E6", bool bold=false) {
            return new TextBlock { Text=text, FontSize=LabelSize(size), Foreground=Brush(color), FontWeight=bold ? FontWeights.SemiBold : FontWeights.Normal, VerticalAlignment=VerticalAlignment.Center };
        }
        internal static TextBlock Label(string text, double size=14, string color="#E8E8E6", bool bold=false) {
            var label=Text(text,size,color,bold); label.TextTrimming=TextTrimming.CharacterEllipsis; return label;
        }
        internal static Button Button(string label, Action click, string tip=null) {
            var b=new Button { Content=label, FontSize=LabelSize(13.5), Height=30, Padding=new Thickness(9,0,9,0), ToolTip=tip };
            if (!String.IsNullOrEmpty(tip??label)) AutomationProperties.SetName(b, tip??label);
            if (click != null) b.Click += delegate { click(); };
            Motion.Feel(b);
            return b;
        }
        internal static Button Tool(string name, string tip, Action click, double size=17, string color="#BBBBB8") {
            var b=Button(null,click,tip); b.Width=32; b.Height=32; b.Padding=new Thickness(0); b.Content=Icon(name,size,color); return b;
        }
        internal static TextBox Input(string value="") {
            return new TextBox { Text=value??"", FontSize=LabelSize(14), MinHeight=34, Padding=new Thickness(8,5,8,5), FontFamily=Font };
        }
        internal static StackPanel Row(params UIElement[] elements) {
            var row = new StackPanel { Orientation=Orientation.Horizontal, VerticalAlignment=VerticalAlignment.Center };
            foreach (var elem in elements) if (elem!=null) row.Children.Add(elem);
            return row;
        }
        internal static Grid Grid(string columns="*", string rows="*") {
            var grid = new Grid();
            foreach (var col in columns.Split(' ')) grid.ColumnDefinitions.Add(new ColumnDefinition { Width=Size(col) });
            foreach (var row in rows.Split(' ')) grid.RowDefinitions.Add(new RowDefinition { Height=Size(row) });
            return grid;
        }
        static GridLength Size(string s) { return s=="*" ? new GridLength(1,GridUnitType.Star) : s=="a" ? GridLength.Auto : new GridLength(Int32.Parse(s)); }
        internal static T Add<T>(Grid parent, T child, int col=0, int row=0, int span=1) where T:UIElement {
            System.Windows.Controls.Grid.SetColumn(child,col); System.Windows.Controls.Grid.SetRow(child,row); System.Windows.Controls.Grid.SetColumnSpan(child,span);
            parent.Children.Add(child); return child;
        }
        internal static T Space<T>(T e, double l, double t=0, double r=0, double b=0) where T:FrameworkElement { e.Margin=new Thickness(l,t,r,b); return e; }
        internal static Border Divider() { return new Border { Height=1, Background=Brush("#383837"), Margin=new Thickness(8,5,8,5) }; }
        internal static ScrollViewer Scroll(UIElement child) {
            var view=new ScrollViewer { Content=child, HorizontalScrollBarVisibility=ScrollBarVisibility.Disabled, VerticalScrollBarVisibility=ScrollBarVisibility.Auto, Focusable=false, PanningMode=PanningMode.VerticalOnly };
            Glide.Attach(view); return view;
        }
        internal static void Visible(UIElement e, bool show) { e.Visibility=show ? Visibility.Visible : Visibility.Collapsed; }
        internal static Border Box(UIElement child,string bg,double corner=10,string stroke=null) {
            return new Border { Child=child, Background=Brush(bg), CornerRadius=new CornerRadius(corner), BorderBrush=stroke==null ? null : Brush(stroke), BorderThickness=new Thickness(stroke==null?0:1) };
        }
        // A shadow under a surface, on a layer of its own so the surface's text is drawn
        // straight to the window instead of through the shadow's bitmap.
        internal static Grid Lift(Border surface,double blur=22,double depth=5,double opacity=.3) {
            var shade=new Border { Background=surface.Background,CornerRadius=surface.CornerRadius,IsHitTestVisible=false,Effect=Shadow(blur,depth,opacity) };
            var layers=new Grid(); layers.Children.Add(shade); layers.Children.Add(surface); return layers;
        }
        internal static DropShadowEffect Shadow(double blur,double depth,double opacity) {
            return new DropShadowEffect { BlurRadius=blur,ShadowDepth=depth,Direction=270,Opacity=opacity,RenderingBias=RenderingBias.Performance };
        }
        static readonly Dictionary<string,string> lines=new Dictionary<string,string> {
            {"plus","M5,12 H19 M12,5 V19"}, {"minus","M5,12 H19"}, {"close","M6,6 L18,18 M6,18 L18,6"},
            {"check","M4,12 L9.2,17.2 20,6.4"}, {"down","M6.5,9.25 L12,14.75 17.5,9.25"}, {"right","M9.25,6.5 L14.75,12 9.25,17.5"},
            {"up","M6,15 L12,9 18,15"}, {"back","M20,12 H4 M10,5 L3,12 10,19"}, {"arrowUp","M12,20 V4 M5,11 L12,4 19,11"},
            {"return","M20,5 V11 Q20,15 16,15 H4 M9,10 L4,15 9,20"}, {"code","M7.5,6 L2,12 7.5,18 M16.5,6 L22,12 16.5,18 M14,3 L10,21"},
            {"terminal","M4,5 L11,12 4,19 M13,19 H21"}, {"stop","M6,5 H18 Q19,5 19,6 V18 Q19,19 18,19 H6 Q5,19 5,18 V6 Q5,5 6,5 Z"},
            {"laptop","M4,16.5 V5 Q4,4 5,4 H19 Q20,4 20,5 V16.5 M2,17 H22 V18 Q22,20 20,20 H4 Q2,20 2,18 Z"},
            {"folder","M3,5 Q3,4 5,4 H9 L11.5,7 H20 Q22,7 22,9 V18 Q22,20 20,20 H4 Q2,20 2,18 V6 Q2,5 3,5 Z"},
            {"folderPlus","M2,6 Q2,4 4,4 H9 L11,7 H20 Q22,7 22,9 V18 Q22,20 20,20 H4 Q2,20 2,18 Z M9,13.5 H15 M12,10.5 V16.5"},
            {"file","M14,2 H6 Q4,2 4,4 V20 Q4,22 6,22 H18 Q20,22 20,20 V8 Z M14,2 V8 H20 M8,13 H16 M8,17 H13"},
            {"sidebar","M5,3.5 H19 Q21.5,3.5 21.5,6 V18 Q21.5,20.5 19,20.5 H5 Q2.5,20.5 2.5,18 V6 Q2.5,3.5 5,3.5 Z M9,4 V20"},
            {"panel","M5,3.5 H19 Q21.5,3.5 21.5,6 V18 Q21.5,20.5 19,20.5 H5 Q2.5,20.5 2.5,18 V6 Q2.5,3.5 5,3.5 Z M15,4 V20"},
            {"search","M17.5,10.5 A7.25,7.25 0 1 1 3,10.5 A7.25,7.25 0 1 1 17.5,10.5 M15.7,15.7 L21,21"},
            {"edit","M12,4 H6 Q3,4 3,7 V18 Q3,21 6,21 H17 Q20,21 20,18 V12 M9,15 L10,11.5 19,2.5 Q20,1.5 21.5,3 Q23,4.5 22,5.5 L13,14.5 9,15 Z"},
            {"copy","M11,8 H19 Q21,8 21,10 V19 Q21,21 19,21 H11 Q9,21 9,19 V10 Q9,8 11,8 Z M5,16 H4 Q3,16 3,14 V5 Q3,3 5,3 H14 Q16,3 16,5"},
            {"refresh","M21,10 A9,9 0 0 0 5,6 L3,9 M3,4 V9 H8 M3,14 A9,9 0 0 0 19,18 L21,15 M21,20 V15 H16"},
            {"history","M3,10 A9.2,9.2 0 1 1 4,16 M3,4 V10 H9 M12,7 V12 L15,14"},
            {"clock","M21,12 A9,9 0 1 1 3,12 A9,9 0 1 1 21,12 Z M12,7 V12 L15,14"},
            {"settings","M10,2 H14 L15,4.6 17,5.7 19.5,5.4 21.5,9 19.8,11 V13 L21.5,15 19.5,18.6 17,18.3 15,19.4 14,22 H10 L9,19.4 7,18.3 4.5,18.6 2.5,15 4.2,13 V11 L2.5,9 4.5,5.4 7,5.7 9,4.6 Z M15.4,12 A3.4,3.4 0 1 1 8.6,12 A3.4,3.4 0 1 1 15.4,12 Z"},
            {"box","M3,7 L12,2 21,7 V17 L12,22 3,17 Z M3,7 L12,12 21,7 M12,12 V22"},
            {"link","M9,15 L15,9 M10.5,6.5 L13.5,3.5 A5,5 0 0 1 20.5,10.5 L17.5,13.5 M13.5,17.5 L10.5,20.5 A5,5 0 0 1 3.5,13.5 L6.5,10.5"},
            {"trash","M3,6 H21 M9,6 V3 H15 V6 M5.5,6 L7,21 H17 L18.5,6 M10,10 V17 M14,10 V17"},
            {"branch","M6,3 V15 M8.5,17.5 A2.5,2.5 0 1 1 3.5,17.5 A2.5,2.5 0 1 1 8.5,17.5 M20.5,5.5 A2.5,2.5 0 1 1 15.5,5.5 A2.5,2.5 0 1 1 20.5,5.5 M18,8 C18,17 13,17.5 8.5,17.5"},
            {"mic","M9,5 A3,3 0 0 1 15,5 V12 A3,3 0 0 1 9,12 Z M5,11 A7,7 0 0 0 19,11 M12,18 V22"},
            {"meter","M4,19 A10,10 0 1 1 20,19 M12,12 L16,7 M13.5,12 A1.5,1.5 0 1 1 10.5,12 A1.5,1.5 0 1 1 13.5,12"},
            {"chat","M4,16 A9.6,8.8 0 1 1 9,20 L3,21 Z"}, {"pin","M8,3 H16 L15,10 19,14 V15 H5 V14 L9,10 Z M12,15 V22"},
            {"archive","M3,4 H21 V8 H3 Z M5,8 V20 H19 V8 M10,12 H14"}, {"help","M21.5,12 A9.5,9.5 0 1 1 2.5,12 A9.5,9.5 0 1 1 21.5,12 M9,9 A3,3 0 1 1 13.5,11.5 Q12,12.5 12,14 M12,17 L12,17.3"},
            {"more","M5,12 H5.2 M12,12 H12.2 M19,12 H19.2"}, {"sliders","M3,7 H7 M11,7 H21 M3,17 H13 M17,17 H21 M11,7 A2,2 0 1 1 7,7 A2,2 0 1 1 11,7 M17,17 A2,2 0 1 1 13,17 A2,2 0 1 1 17,17"},
            {"book","M2,5 Q7,3 12,6 Q17,3 22,5 V19 Q17,17 12,20 Q7,17 2,19 Z M12,6 V20"},
            {"bug","M6,11 A6,6 0 1 1 18,11 V15 A6,6 0 1 1 6,15 Z M6,10 L2,7 M6,14 H2 M7,18 L3,21 M18,10 L22,7 M18,14 H22 M17,18 L21,21 M9,6 L7,3 M15,6 L17,3 M6,10 H18 M12,14 V21"},
            {"review","M5,3 H18 V10 M5,3 V20 H12 M9,8 H14 M9,12 H12 M20,16 A3.5,3.5 0 1 1 13,16 A3.5,3.5 0 1 1 20,16 M19,19 L22,22"},
            {"shield","M12,2 L20,5 V11 Q20,18 12,22 Q4,18 4,11 V5 Z M9,12 L11,14 15,10"},
            {"min","M5,12 H19"}, {"max","M5,5 H19 V19 H5 Z"}, {"restore","M5,8 H16 V19 H5 Z M8,8 V5 H19 V16 H16"},
            {"globe","M21.5,12 A9.5,9.5 0 1 1 2.5,12 A9.5,9.5 0 1 1 21.5,12 M2.5,12 H21.5 M12,2.5 C6,6 6,18 12,21.5 C18,18 18,6 12,2.5"},
            {"type","M4,18 L9.6,4 H10.4 L16,18 M6.2,13 H13.8 M16.5,11 Q21,9 21,13 V18 M21,14 C14,13 15.5,21 21,17"},
            {"sun","M17,12 A5,5 0 1 1 7,12 A5,5 0 1 1 17,12 M12,1.5 V3.5 M12,20.5 V22.5 M1.5,12 H3.5 M20.5,12 H22.5 M4.6,4.6 L6,6 M18,18 L19.4,19.4 M4.6,19.4 L6,18 M18,6 L19.4,4.6"},
            {"moon","M21,14 A9.5,9.5 0 0 1 10,3 A9.5,9.5 0 1 0 21,14 Z"},
            {"fold","M12,2 V9 M8,5 L12,9 16,5 M4,12 H20 M12,22 V15 M8,19 L12,15 16,19"},
            {"squarePlus","M5,3 H19 Q21,3 21,5 V19 Q21,21 19,21 H5 Q3,21 3,19 V5 Q3,3 5,3 Z M8,12 H16 M12,8 V16"},
            {"activity","M3,10 V14 M7.5,6 V18 M12,3 V21 M16.5,7 V17 M21,10 V14"},
            {"appClose","M5,5 L19,19 M19,5 L5,19"}, {"upload","M3,15 V20 H21 V15 M12,15 V3 M6,9 L12,3 18,9"}
        };
        // A button that is only its content: the content draws every state itself.
        internal static Style Bare { get { return (Style)Application.Current.FindResource("Bare"); } }
        internal static FrameworkElement Icon(string name,double size=16,string color="#C3C3C1",double weight=0) {
            Geometry data;
            if (!paths.TryGetValue(name,out data)) {
                string path; if (!lines.TryGetValue(name,out path)) path=lines["box"];
                data=Geometry.Parse(path); data.Freeze(); paths[name]=data;
            }
            var c = new Canvas { Width=24, Height=24 };
            c.Children.Add(new Path { Data=data, Stroke=Brush(color), StrokeThickness=weight>0?weight:name=="more"?3.2:size<14?2.1:1.75, StrokeLineJoin=PenLineJoin.Round, StrokeStartLineCap=PenLineCap.Round, StrokeEndLineCap=PenLineCap.Round, SnapsToDevicePixels=false });
            return new Viewbox { Width=size, Height=size, Child=c, VerticalAlignment=VerticalAlignment.Center, SnapsToDevicePixels=false, IsHitTestVisible=false };
        }
        // A pair of folded chevrons make an S in the negative space.
        internal static FrameworkElement Mark(double side) {
            var c=new Canvas { Width=40, Height=40 };
            for (int i=0; i<2; i++) {
                var m=new Path { Data=Geometry.Parse("M4,15 L14,4 Q15.6,2 18,2 H34 Q37,2 35,4.7 L29.5,11 Q28,13 25.7,13 H17.5 L24,20 H12 Q10,20 8.5,18.5 Z"), Fill=Brush(i==0?"#E49879":"#D77B59") };
                if (i==1) m.RenderTransform=new RotateTransform(180,20,20);
                c.Children.Add(m);
            }
            return new Viewbox { Width=side, Height=side, Child=c, VerticalAlignment=VerticalAlignment.Center, SnapsToDevicePixels=false };
        }
    }
}
