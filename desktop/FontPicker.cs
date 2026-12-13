using System;
using System.Collections.Generic;
using System.Linq;
using System.Windows;
using System.Windows.Automation;
using System.Windows.Controls;
using System.Windows.Input;
using System.Windows.Media;

namespace SuperCodex {
    // Keep the previous CSS font stacks intact, including missing families and the order
    // of fallbacks. Only enumerate Windows' fonts when someone opens the custom picker.
    internal sealed partial class SettingsPanel {
        static string[] installed;
        TextBox previewFont;
        static string FontName(string value,bool mono,bool prose) {
            var names=U.Families(value);
            if(names.Count==0) return prose?L.T("跟随界面字体","Match interface","Comme l’interface"):L.T("系统默认","System default","Par défaut");
            return names[0];
        }
        FrameworkElement FontControl(TextBox value,bool mono,bool prose=false) {
            if(prose) previewFont=value;
            var row=U.Grid("* a"); var choose=U.Button(null,null); choose.Height=36; choose.HorizontalContentAlignment=HorizontalAlignment.Stretch;
            choose.BorderThickness=new Thickness(1); choose.BorderBrush=U.Brush(Line); choose.Background=U.Brush("#202020");
            string tip=L.T("选择字体与回退顺序","Choose fonts and fallback order","Choisir les polices et leur ordre de priorité");
            var custom=U.Tool("sliders",tip,null,16);
            var caption=U.Grid("* a"); var label=U.Add(caption,U.Label("")); U.Add(caption,U.Icon("down",13),1); choose.Content=caption;
            Action sync=delegate {
                label.Text=FontName(value.Text,mono,prose); label.FontFamily=value.Text=="" ? mono?U.CodeFont:U.Font : U.StackFont(value.Text,mono);
                choose.ToolTip=value.Text==""?tip:value.Text; AutomationProperties.SetName(choose,label.Text);
            };
            Action open=()=>FontDialog(value,mono,prose);
            choose.Click+=delegate { open(); }; custom.Click+=delegate { open(); };
            AutomationProperties.SetAutomationId(choose,mono?"font-code":prose?"font-prose":"font-ui");
            value.TextChanged+=delegate { sync(); }; sync();
            U.Add(row,choose); U.Add(row,U.Space(custom,4),1); return row;
        }
        void FontDialog(TextBox value,bool mono,bool prose) {
            if (dialog!=null) return;
            string titleText=mono?L.T("代码字体","Code font","Police du code"):prose?L.T("对话字体","Chat font","Police des conversations"):L.T("界面字体","Interface font","Police de l’interface");
            if(installed==null) installed=Fonts.SystemFontFamilies.Select(f=>f.Source).Concat(new[]{"Atkinson Hyperlegible Next"}).Where(f=>!String.IsNullOrWhiteSpace(f)).Distinct(StringComparer.OrdinalIgnoreCase).OrderBy(f=>f,StringComparer.CurrentCultureIgnoreCase).ToArray();
            var preferred=U.Families(value.Text); string result=value.Text;
            var top=U.Grid("* a"); U.Add(top,U.Text(titleText,19,Ink,true)); U.Add(top,U.Tool("close",L.T("关闭","Close","Fermer"),Dismiss),1);
            var panel=U.Grid("*","a a a * a a a"); panel.MaxWidth=760; panel.MaxHeight=600;
            U.Add(panel,top);
            var presets=new WrapPanel(); U.Add(panel,U.Space(presets,0,10,0,13),0,1);
            var columns=U.Grid("* 20 *"); U.Add(panel,columns,0,2);
            var filter=U.Input(); filter.Tag="filter"; string hint=L.T("搜索本机字体","Search installed fonts","Rechercher une police installée");
            AutomationProperties.SetName(filter,hint);
            var search=U.Grid(); U.Add(search,filter);
            var hintLabel=U.Add(search,U.Space(U.Label(hint,13,Muted),11,0,6));hintLabel.IsHitTestVisible=false;
            filter.TextChanged+=delegate { U.Visible(hintLabel,filter.Text==""); };
            U.Add(columns,search);
            U.Add(columns,U.Text(L.T("优先顺序","Fallback order","Ordre de priorité"),13,Muted,true),2);
            var area=U.Grid("* 20 *"); U.Add(panel,U.Space(area,0,7,0,11),0,3);
            var available=new StackPanel(); var chosen=new StackPanel();
            U.Add(area,U.Scroll(available)); U.Add(area,U.Scroll(chosen),2);
            var sample=U.Input(L.T("今天想做点什么？","What should we work on?","Sur quoi travaillons-nous ?")+"   Aa  →  { 0, 1 }  éàç  中文");
            sample.FontSize=mono?U.CodeSize+2:17; sample.Tag="filter"; sample.MinHeight=50;
            U.Add(panel,sample,0,4);
            var info=U.Text("",12,Muted); info.TextWrapping=TextWrapping.Wrap; U.Add(panel,U.Space(info,0,7,0,10),0,5);
            Action<bool> render=null;
            render=edited=>{
                if(edited) result=preferred.Count==0?"":String.Join(", ",preferred.Select(f=>"\""+f+"\""))+(mono?", monospace":", sans-serif");
                sample.FontFamily=preferred.Count==0?(mono?U.StackFont(U.MonoStack,true):U.Font):U.StackFont(result,mono);
                chosen.Children.Clear();
                if(preferred.Count==0) chosen.Children.Add(U.Text(FontName("",mono,prose),13,Muted));
                for(int i=0;i<preferred.Count;i++) {
                    int index=i; string name=preferred[i];bool found=installed.Contains(name,StringComparer.OrdinalIgnoreCase);
                    var line=U.Grid("* a a a"); line.Height=34;
                    var t=U.Add(line,U.Label(name,13,found?Ink:Muted)); t.FontFamily=U.StackFont(name,mono);
                    t.ToolTip=found?name:L.T("未安装，将使用下一项","Not installed; the next font will be used","Non installée, utilisation de la police suivante");
                    Action<int> move=delta=>{preferred.RemoveAt(index); if(delta!=0) preferred.Insert(index+delta,name); render(true);};
                    var up=U.Add(line,U.Tool("up",L.T("上移","Move up","Monter"),()=>move(-1),13),1); up.Width=25;up.IsEnabled=i>0;
                    var down=U.Add(line,U.Tool("down",L.T("下移","Move down","Descendre"),()=>move(1),13),2);down.Width=25;down.IsEnabled=i<preferred.Count-1;
                    U.Add(line,U.Tool("close",L.T("移除","Remove","Retirer"),()=>move(0),13),3).Width=25;
                    chosen.Children.Add(line);
                }
                string resolved=U.Families(sample.FontFamily.Source).FirstOrDefault(f=>installed.Contains(f,StringComparer.OrdinalIgnoreCase));
                info.Text=L.F("当前可用：{0}。缺字时按顺序回退。","First available: {0}. Missing glyphs use the next font.","Première police disponible : {0}. Les suivantes complètent les caractères manquants.",resolved??"—");
            };
            Action<string,string> preset=(label,css)=>{
                var b=Btn(label,delegate { preferred=U.Families(css); result=css; render(false); }); b.FontFamily=U.StackFont(css,mono);
                b.Background=U.Brush("#30302F"); presets.Children.Add(U.Space(b,0,2,6,2));
            };
            preset(FontName("",mono,prose),"");
            if(mono) { preset("Anthropic Mono",U.MonoStack); preset("Cascadia Code","Cascadia Code, Consolas, monospace"); }
            else { preset("Anthropic Sans",U.SansStack); preset("Anthropic Serif",U.SerifStack); preset("Atkinson Hyperlegible Next","\"Atkinson Hyperlegible Next\", \"AtkinsonHyperlegibleNext\", \"Atkinson Hyperlegible Next Web\", \"Segoe UI\", \"PingFang SC\", \"Microsoft YaHei UI\", system-ui, sans-serif"); }
            Action draw=delegate {
                available.Children.Clear();string term=filter.Text.Trim();
                var matches=installed.Where(f=>f.IndexOf(term,StringComparison.CurrentCultureIgnoreCase)>=0).ToArray();int shown=0;
                Action more=null; more=delegate {
                    int n=Math.Min(shown+50,matches.Length);
                    while(shown<n) {
                        string name=matches[shown++]; var b=U.Button(null,delegate {
                            if(!preferred.Contains(name,StringComparer.OrdinalIgnoreCase) && preferred.Count<36) { preferred.Add(name); render(true); }
                        },name);
                        b.HorizontalContentAlignment=HorizontalAlignment.Stretch;
                        var line=U.Grid("* a"); var text=U.Add(line,U.Label(name,14)); text.FontFamily=U.StackFont(name,mono); U.Add(line,U.Icon("plus",13),1);b.Content=line; available.Children.Add(b);
                    }
                    if(n<matches.Length) { Button next=null; next=Btn(L.T("显示更多","Show more","Afficher plus"),delegate { available.Children.Remove(next); more(); }); available.Children.Add(next); }
                };
                more(); if(matches.Length==0) available.Children.Add(U.Text(L.T("未找到字体","No matching fonts","Aucune police trouvée"),13,Muted));
            };
            filter.TextChanged+=delegate { draw(); }; render(false); draw();
            var cancel=Btn(L.T("取消","Cancel","Annuler"),Dismiss);
            var ok=Btn(L.T("使用此字体","Use font","Choisir"),delegate { if(result!=value.Text) value.Text=result; Dismiss(); },null,true);
            var buttons=U.Row(cancel,U.Space(ok,8)); buttons.HorizontalAlignment=HorizontalAlignment.Right; U.Add(panel,buttons,0,6);
            var frame=U.Box(panel,Surface,16,Line); frame.MaxWidth=805; frame.MaxHeight=640; frame.Padding=new Thickness(20);
            dialog=U.Box(frame,"#7B000000",0); dialog.Padding=new Thickness(18);
            KeyboardNavigation.SetTabNavigation(dialog,KeyboardNavigationMode.Cycle); SetRowSpan(dialog,2); SetColumnSpan(dialog,2);
            Children.Add(dialog); main.IsEnabled=rail.IsEnabled=false; filter.Focus(); Motion.In(frame,"dialog");
        }
    }
}
