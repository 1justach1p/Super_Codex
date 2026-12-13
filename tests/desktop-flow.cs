// Runs only in a separate QA executable, never compiled into the desktop app.
// Use actual WPF controls and live SSE against the test's local mock providers.
using System;
using System.Linq;
using System.Text;
using System.Threading;
using System.Threading.Tasks;
using System.Windows;
using System.Windows.Controls;
using System.Windows.Automation;
using System.IO;
using System.Windows.Documents;
using System.Windows.Media;
using System.Collections.Generic;

namespace SuperCodex {
    internal sealed partial class MainWindow {
        static IEnumerable<T> Descendants<T>(DependencyObject root) where T:DependencyObject {
            for(int n=0;n<VisualTreeHelper.GetChildrenCount(root);n++) {
                var c=VisualTreeHelper.GetChild(root,n);
                if(c is T) yield return (T)c;
                foreach(var d in Descendants<T>(c)) yield return d;
            }
        }
        bool AnswerContains(string text) {
            return Descendants<RichTextBox>(transcript).Any(t=>new TextRange(t.Document.ContentStart,t.Document.ContentEnd).Text.Contains(text));
        }
        async Task Until(Func<bool> ok,string label) {
            for(int n=0;n<250;n++) { if(ok()) return; await Task.Delay(50); }
            throw new Exception("Timed out: "+label+"; "+status.Text+"; "+toastText.Text);
        }
        static void Press(Button b) {
            if(b==null) throw new Exception("Button missing");
            if (!b.IsEnabled) throw new Exception("Disabled button: "+AutomationProperties.GetName(b)+" / "+b.ToolTip);
            b.RaiseEvent(new RoutedEventArgs(Button.ClickEvent));
        }
        internal async Task TestFlow() {
            await Until(()=>ready && connected && workspace!=null,"connected");
            if(L.Locale!="zh-CN") throw new Exception("Settings locale not applied at startup");
            SetInput("draft-one");
            Press(chatMode); if(!IsChat || input.Text!="" || permissionButton.IsVisible) throw new Exception("Chat mode missing");
            Press(codeMode); if(IsChat || input.Text!="draft-one") throw new Exception("Code draft did not survive mode switch");
            ShowContext(false);
            if (ringPinned || DialogOpen || flyoutKind!="context") throw new Exception("Hover should show a temporary context popover");
            Press(meterButton); if(flyoutKind!="context" || DialogOpen || !ringPinned || anchor!=meterButton) throw new Exception("Context ring opened a modal");
            Press(meterButton); if(flyoutKind!=null) throw new Exception("Context card did not close");
            Press(userButton); Press(shown.First(c=>c.Title=="语言").Button);Press(shown.First(c=>c.Title=="Français").Button);
            await Until(()=>L.Locale=="fr" && header.Text.Contains("travaillons"),"French menu");
            if(input.Text!="draft-one" || !placeholder.Text.Contains("voulez")) throw new Exception("French composer not localized");
            LanguageMenu(userButton); Press(shown.First(c=>c.Title=="English").Button);
            await Until(()=>L.Locale=="en" && header.Text.Contains("work on"),"English menu");
            if(input.Text!="draft-one") throw new Exception("Draft lost on locale change");
            SetInput("draft-one");
            Press(modelButton);
            if(filter==null) throw new Exception("Expected the model filter");
            filter.Text="second";
            if(shown.Count!=1) throw new Exception("Model query ambiguous");
            Press(shown[0].Button);
            await Until(()=>!savingSelection && Current.Name=="Second","new model");
            if(input.Text!="draft-one") throw new Exception("Draft cleared on model change");
            SetInput("/model First/mock-a"); Submit();
            await Until(()=>!savingSelection && Current.Name=="First","direct switch");
            SetInput("/plan"); Submit(); await Until(()=>Plan,"enter plan");
            if(Permission!="ask") throw new Exception("Plan changed permissions");
            SetInput("[plain] hello-native"); Press(send);
            await Until(()=>thread!=null && !sending && !Busy && AnswerContains("hello-native"),"first live reply");
            if(!Plan || Permission!="ask") throw new Exception("Plan did not reach the thread");
            var originalId=ThreadId; var firstSession=session;
            SetInput("/compact"); await Until(()=>flyoutKind=="command" && shown.Count>0,"command completion");
            if (shown[0].Title!="compact" || !help.IsVisible) throw new Exception("Command description missing");
            HideFlyout(); SetInput("/model Second/mock-b"); Submit();
            await Until(()=>!savingSelection && Current.Name=="Second","second model");
            SetInput("[plain] second-answer"); Press(send);
            await Until(()=>!sending && !Busy && AnswerContains("second-answer"),"second live reply");
            if (!AnswerContains("hello-native") || ThreadId!=originalId) throw new Exception("Lost conversation on switch");
            SetInput("unsent text");
            var previousStats=J.Get(thread,"stats");
            Set(thread,"stats",J.Parse(@"{""contextWindow"":950000,""contextTokens"":64051,""inputTokens"":101000,""outputTokens"":532,""contextParts"":{""system"":4040,""messages"":60011}}"));
            RenderToolbar(); Press(meterButton); root.UpdateLayout();
            var labels=Descendants<TextBlock>(fly).Select(e=>e.Text).ToArray();
            if(DialogOpen || !labels.Contains("Context window") || !labels.Any(x=>x.Contains("93% left")) || !labels.Contains("System prompt") || !labels.Contains("Compact context") || labels.Any(x=>x.Contains("This week"))) throw new Exception("Unexpected context: "+String.Join(" / ",labels));
            Press(meterButton); Set(thread,"stats",previousStats); RenderToolbar();
            transcript.FindInThread(); if(!transcript.CloseFind()) throw new Exception("Thread search did not open");
            await api.Send("PATCH","/api/settings",new { locale="fr",theme="light",fontFamily="Georgia, sans-serif",proseFontFamily="Cambria, serif",codeFontFamily="Consolas, monospace",fontSize=15,codeFontSize=16 });
            await Until(()=>U.Light && L.Locale=="fr" && U.CodeSize==16,"appearance update");
            if(!U.Font.Source.StartsWith("Georgia") || !input.FontFamily.Source.StartsWith("Georgia") || !U.ProseFont.Source.StartsWith("Cambria") || !U.CodeFont.Source.StartsWith("Consolas") || input.Text!="unsent text" || !AnswerContains("second-answer")) throw new Exception("The saved fonts or active thread were lost");
            await api.Send("PATCH","/api/settings",new { locale="zh-CN",theme="dark",fontFamily="",proseFontFamily="",codeFontFamily="",fontSize=13,codeFontSize=13 });
            await Until(()=>L.Locale=="zh-CN" && !U.Light && U.CodeSize==13,"Chinese dark theme");
            Press(newButton); SetInput("another draft");
            await OpenSession(firstSession);
            if (input.Text!="unsent text" || !AnswerContains("hello-native")) throw new Exception("Lost saved tab state");
            Press(fileButton); if(project==null) throw new Exception("Missing file panel");
            project.OpenFile("readme.txt");
            Func<DependencyObject,string,Button> named=(parent,name)=>Descendants<Button>(parent).FirstOrDefault(b=>AutomationProperties.GetName(b)==name);
            await Until(()=>named(project,"编辑文件")!=null,"text file preview");
            Press(named(project,"编辑文件"));
            await Until(()=>Descendants<TextBox>(project).Any(t=>t.Text=="Hello native editor"),"edit file");
            var editor=Descendants<TextBox>(project).First(t=>t.Text=="Hello native editor");
            editor.AppendText("!"); var save=named(project,"保存 (Ctrl+S)"); Press(save);
            await Until(()=>!editor.IsReadOnly && !save.IsEnabled,"version-checked save");
            if(!CloseProject()) throw new Exception("Can't close project");
            await UploadOne("test.txt",Encoding.UTF8.GetBytes("native attachment"),DraftKey);
            if(attachedFiles.Count!=1) throw new Exception("Upload not shown");
            PreviewAttachment(attachedFiles[0]);
            await Until(()=>Descendants<ProjectList>(modalLayer).Any(),"attachment preview");
            CloseDialog(); attachedFiles.Clear(); DrawAttachments();
            ShowSettings(); await Task.Delay(100);
            var settings=settingsHost.Child as SettingsPanel;
            if (settings==null || !settings.CanCloseWindow()) throw new Exception("Unexpected settings editor state");
            Press(named(settings,"添加服务"));
            await Until(()=>named(settings,"自定义 API")!=null,"provider presets");
            Press(named(settings,"自定义 API"));
            await Until(()=>Descendants<PasswordBox>(settings).Any(),"API editor");
            settings.OpenGeneral(); await Task.Delay(150);
            var fontButton=Descendants<Button>(settings).First(b=>AutomationProperties.GetAutomationId(b)=="font-prose");
            Press(fontButton); await Task.Delay(140);
            if(settings.CanRefresh) throw new Exception("Missing native font picker");
            Press(Descendants<Button>(settings).First(b=>b.IsEnabled && AutomationProperties.GetName(b)=="Anthropic Serif"));
            Press(Descendants<Button>(settings).First(b=>b.IsEnabled && AutomationProperties.GetName(b)=="使用此字体"));
            if(settings.CanRefresh) throw new Exception("Unsaved font changes could be discarded");
            var language=Descendants<ComboBox>(settings).First(c=>c.Items.Cast<object>().Any(o=>o.ToString().Contains("Français")));
            language.SelectedIndex=3;
            Press(Descendants<Button>(settings).First(b=>AutomationProperties.GetName(b).StartsWith("保存设置")));
            await Until(()=>L.Locale=="fr" && settingsHost.Child!=settings && U.ProseFont.Source.Contains("AnthropicSerif Text"),"General page save and rerender");
            settings=(SettingsPanel)settingsHost.Child;
            if (settings.PageKey!="General" || input.Text!="unsent text" || !AnswerContains("second-answer")) throw new Exception("Lost active conversation while saving appearance");
            var saved=J.Get(await api.Get("/api/bootstrap"),"settings");
            if(J.S(saved,"locale")!="fr" || !J.S(saved,"proseFontFamily").Contains("Anthropic Serif")) throw new Exception("Appearance was not persisted");
            var atkinson=U.StackFont("Atkinson Hyperlegible Next, Segoe UI",false);
            if(!atkinson.Source.Contains("#Atkinson Hyperlegible Next")) throw new Exception("Private Atkinson font is missing");
            settings.OpenMcp(); await Task.Delay(180); CloseSettings();
            if (!SaveDrafts()) throw new Exception("Draft write failed");
            Console.WriteLine("PASS: localization, context popover, font stacks, chat/code modes, commands, plan, search, streaming, model handoff, drafts, files, settings, MCP");
        }
    }
    internal static class FlowTest {
        [STAThread] static int Main(string[] argv) {
            string desk=Environment.GetEnvironmentVariable("SC_TEST_DESKTOP");
            if(String.IsNullOrEmpty(desk) || !Program.OnTestDesktop(desk) || argv.Length!=1) return 5;
            Console.SetError(new StreamWriter(Console.OpenStandardError(), new UTF8Encoding(false)) { AutoFlush=true });
            int code=1;
            try {
                var app=new Application();
                using(var signal=new EventWaitHandle(false,EventResetMode.AutoReset)) {
                    var window=new MainWindow(argv[0],new[]{"--data-dir",argv[0],"--no-lan","--port","0"},signal);
                    window.Loaded+=async delegate {
                        try { await window.TestFlow(); code=0; }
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
