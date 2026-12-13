using System;
using System.Collections.Generic;
using System.Globalization;
using System.Linq;
using System.IO;
using System.Text.RegularExpressions;
using System.Threading;
using System.Windows;
using System.Windows.Controls;
using System.Windows.Media;
using Microsoft.Win32;

namespace SuperCodex {
    // Translate authored labels only. Paths, code, model names and messages remain opaque.
    internal static class L {
        static readonly string system = CultureInfo.CurrentUICulture.Name;
        internal static string Locale = Resolve("auto");
        internal static string Resolve(string requested) {
            string name=String.IsNullOrEmpty(requested) || requested=="auto" ? system : requested;
            return name.StartsWith("fr",StringComparison.OrdinalIgnoreCase)?"fr":name.StartsWith("zh",StringComparison.OrdinalIgnoreCase)?"zh-CN":"en";
        }
        internal static void SetLanguage(string language) {
            Locale=Resolve(language);
            var culture=CultureInfo.GetCultureInfo(Locale=="fr"?"fr-FR":Locale=="en"?"en-US":"zh-CN");
            Thread.CurrentThread.CurrentUICulture=culture;
            Thread.CurrentThread.CurrentCulture=culture;
        }
        internal static string T(string zh,string en,string fr) { return Locale=="zh-CN"?zh:Locale=="fr"?fr:en; }
        internal static string F(string zh,string en,string fr,params object[] values) {
            return String.Format(CultureInfo.CurrentCulture,T(zh,en,fr),values);
        }
    }

    internal static partial class U {
        internal const string SansStack="\"Anthropic Sans\", \"AnthropicSans Text\", \"Anthropic Sans Text\", \"AnthropicSans\", \"Anthropic Sans Web\", \"Neue Haas Grotesk Text Pro\", \"Segoe UI\", \"PingFang SC\", \"Microsoft YaHei UI\", system-ui, sans-serif";
        internal const string SerifStack="\"Anthropic Serif\", \"AnthropicSerif Text\", \"Anthropic Serif Text\", \"AnthropicSerif\", \"Anthropic Serif Web\", \"Georgia Pro\", Georgia, \"Noto Serif SC\", \"Source Han Serif SC\", \"Songti SC\", \"PingFang SC\", \"Microsoft YaHei UI\", serif";
        internal const string MonoStack="\"Anthropic Mono\", \"AnthropicMono\", \"Anthropic Mono Web\", \"JetBrains Mono\", \"Cascadia Mono\", Consolas, \"Sarasa Mono SC\", \"Microsoft YaHei UI\", monospace";
        static readonly HashSet<string> generic = new HashSet<string>(new[]{"serif","sans-serif","monospace","system-ui","ui-serif","ui-monospace","ui-sans-serif","cursive","fantasy","-apple-system","blinkmacsystemfont","emoji","math","ui-rounded","fangsong"},StringComparer.OrdinalIgnoreCase);
        internal static FontFamily Font=StackFont(SansStack,false), ProseFont=StackFont(SerifStack,false), CodeFont=StackFont(MonoStack,true);
        internal static double ProseSize=15, CodeSize=13, InterfaceSize=13;
        internal static bool Light;
        internal static List<string> Families(string css) {
            return (css??"").Split(',').Select(f=>f.Trim().Trim('"','\'').Trim()).Where(f=>f.Length>0 && f.Length<=160 && !generic.Contains(f) && f.IndexOfAny(new[]{'\\','/',':','#','\r','\n','\0','"'})<0).Distinct(StringComparer.OrdinalIgnoreCase).Take(36).ToList();
        }
        internal static FontFamily StackFont(string css,bool mono) {
            var list=Families(css);
            // WPF cannot render the web client’s WOFF2 files. Resolve only this
            // app-owned OFL family as a private file URI, never a path from settings.
            if (list.Any(f=>f.Equals("Atkinson Hyperlegible Next",StringComparison.OrdinalIgnoreCase) || f.Equals("AtkinsonHyperlegibleNext",StringComparison.OrdinalIgnoreCase))) {
                var bundle=Path.Combine(Program.Root,"desktop","Fonts");
                if (File.Exists(Path.Combine(bundle,"AtkinsonNext-Regular.ttf"))) {
                    int index=list.FindIndex(f=>f.StartsWith("Atkinson",StringComparison.OrdinalIgnoreCase));
                    list.Insert(index+1,new Uri(bundle+Path.DirectorySeparatorChar).AbsoluteUri.Replace(",","%2C")+"#Atkinson Hyperlegible Next");
                }
            }
            var fallback=mono ? new[]{"Cascadia Mono","Consolas","Microsoft YaHei UI"} : new[]{"Segoe UI","Microsoft YaHei UI"};
            return new FontFamily(String.Join(", ",list.Concat(fallback).Distinct(StringComparer.OrdinalIgnoreCase)));
        }
        internal static bool IsLight(string pref) {
            if(pref!="system") return pref=="light";
            try { return Convert.ToInt32(Registry.GetValue(@"HKEY_CURRENT_USER\Software\Microsoft\Windows\CurrentVersion\Themes\Personalize","AppsUseLightTheme",1))!=0; }
            catch { return false; }
        }
        internal static void Preferences(object prefs,bool light) {
            var face=J.S(prefs,"fontFamily"); var prose=J.S(prefs,"proseFontFamily"); var code=J.S(prefs,"codeFontFamily");
            Font=StackFont(String.IsNullOrWhiteSpace(face)?"Segoe UI, PingFang SC, Microsoft YaHei UI":face,false);
            ProseFont=String.IsNullOrWhiteSpace(prose)?Font:StackFont(prose,false);
            CodeFont=StackFont(String.IsNullOrWhiteSpace(code)?"Cascadia Code, Consolas, Sarasa Mono SC":code,true);
            InterfaceSize=Math.Max(12,Math.Min(20,J.N(prefs,"fontSize",13)));
            ProseSize=InterfaceSize+2; CodeSize=Math.Max(10,Math.Min(20,J.N(prefs,"codeFontSize",13)));
            Light=light;
            foreach(var pair in palette.ToArray()) {
                if(pair.Value.IsFrozen) palette.Remove(pair.Key); else pair.Value.Color=Ink(pair.Key);
            }
        }
        internal static double LabelSize(double size) { return Math.Max(10,size+Math.Min(4,InterfaceSize-13)); }
        // The framework can seal brushes used in templates. Template resources are regenerated
        // on a theme change; live, unsealed brushes keep existing editors and text selections.
        static readonly Dictionary<string,string> paper=new Dictionary<string,string>(StringComparer.OrdinalIgnoreCase) {
            {"#191919","#FCFCFB"},{"#151515","#F3F2EF"},{"#141414","#F3F2EF"},{"#1F1F1E","#F6F5F2"},{"#1E1E1E","#F6F6F4"},
            {"#202020","#F9F9F7"},{"#20201F","#F9F9F7"},{"#252524","#FFFFFF"},{"#252525","#F3F3F0"},{"#252422","#FFF8F4"},
            {"#303030","#FFFFFF"},{"#30302F","#E7E6E0"},{"#383837","#E3E2DC"},{"#464645","#DBDAD5"},{"#414140","#DEDCD6"},
            {"#424241","#DEDCD6"},{"#434342","#D9D8D2"},{"#575756","#C1BFB7"},{"#494948","#D4D2CC"},{"#686866","#A9A69E"},
            {"#E8E8E6","#242422"},{"#F1EEE9","#292824"},{"#D98B6D","#C6613F"},{"#D97757","#C6613F"},{"#E49879","#D97757"},{"#D77B59","#C6613F"},
            {"#251812","#FFFFFF"},{"#241A16","#FFFFFF"},{"#F8F8F8","#FFFFFF"},{"#2676CF","#2676CF"},{"#286EB9","#2676CF"},{"#337AC8","#2168B5"},
            {"#985335","#E9C3AF"},{"#88483D","#FFDAD5"},{"#8B503B","#E5BDA9"},{"#15FFFFFF","#10000000"},{"#25FFFFFF","#18000000"},{"#14FFFFFF","#0E000000"},
            {"#7B000000","#41000000"},{"#AA101010","#44000000"},{"#C42B1C","#C42B1C"},{"#D3A077","#98512F"}
        };
        internal static Color Ink(string key) {
            string replacement;
            if(key=="Transparent" || key=="#00000000") return Colors.Transparent;
            if(Light && paper.TryGetValue(key,out replacement)) key=replacement;
            else if(Light && key.Length==7 && key[0]=='#') {
                var c=(Color)ColorConverter.ConvertFromString(key);
                int lo=Math.Min(c.R,Math.Min(c.G,c.B)), hi=Math.Max(c.R,Math.Max(c.G,c.B));
                if(hi-lo<23) {
                    int v=(int)Math.Round(c.G<90?Math.Min(250,275-c.G*1.13):Math.Max(21,272-c.G*1.07));
                    return Color.FromRgb((byte)v,(byte)v,(byte)Math.Max(0,v-3));
                }
                if(hi>150) return Color.FromRgb((byte)(c.R*.62),(byte)(c.G*.62),(byte)(c.B*.62));
                if(hi<120) return Color.FromRgb((byte)(191+c.R*.53),(byte)(191+c.G*.53),(byte)(191+c.B*.53));
            }
            return (Color)ColorConverter.ConvertFromString(key);
        }
        // Styles written for the dark theme: recoloured for the light one, and with every
        // transition cut to nothing when animations are turned off.
        internal static string ThemeMarkup(string xaml) {
            if(!Motion.Enabled) xaml=Regex.Replace(xaml,@"Duration=(['""])0:0:[0-9.]+\1","Duration=${1}0:0:0${1}");
            return !Light ? xaml : Regex.Replace(xaml,@"#[\da-fA-F]{6}(?:[\da-fA-F]{2})?\b",m=>Ink(m.Value).ToString());
        }
    }
}
