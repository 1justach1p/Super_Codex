using System;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Windows.Interop;
using System.Windows;
using System.Windows.Controls;
using System.Windows.Media;
using System.Threading.Tasks;
using System.Windows.Threading;

namespace SuperCodex {
    // Native shell folder picker: no Forms bridge, host window or browser component.
    internal static class FolderPicker {
        [ComImport, Guid("DC1C5A9C-E88A-4DDE-A5A1-60F82A20AEF7")] class OpenDialog { }
        [ComImport, Guid("42F85136-DB7E-439C-85F1-E4075D135FC8"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
        interface IFileDialog {
            [PreserveSig] int Show(IntPtr owner);
            void SetFileTypes(uint count,IntPtr spec); void SetFileTypeIndex(uint index); void GetFileTypeIndex(out uint index);
            void Advise(IntPtr sink,out uint cookie); void Unadvise(uint cookie);
            void SetOptions(uint flags); void GetOptions(out uint flags);
            void SetDefaultFolder(IntPtr folder); void SetFolder(IntPtr folder); void GetFolder(out IntPtr folder); void GetCurrentSelection(out IntPtr item);
            void SetFileName([MarshalAs(UnmanagedType.LPWStr)] string value); void GetFileName(out IntPtr name);
            void SetTitle([MarshalAs(UnmanagedType.LPWStr)] string title);
            void SetOkButtonLabel([MarshalAs(UnmanagedType.LPWStr)] string label); void SetFileNameLabel([MarshalAs(UnmanagedType.LPWStr)] string label);
            void GetResult(out IShellItem item);
        }
        [ComImport,Guid("43826D1E-E718-42EE-BC55-A1E261C37BFE"),InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
        interface IShellItem {
            void BindToHandler(IntPtr context,ref Guid handler,ref Guid id,out IntPtr result);
            void GetParent(out IShellItem parent);
            void GetDisplayName(uint format,[MarshalAs(UnmanagedType.LPWStr)] out string name);
        }
        internal static string Choose(IntPtr owner) {
            IFileDialog dialog=(IFileDialog)new OpenDialog(); IShellItem item=null;
            try {
                uint flags; dialog.GetOptions(out flags);
                dialog.SetOptions(flags|0x20|0x40|0x800|0x02000000); // folder, filesystem, existing path, no MRU entry
                dialog.SetTitle(L.T("选择项目文件夹","Select a project folder","Sélectionner un dossier de projet")); dialog.SetOkButtonLabel(L.T("打开项目","Open project","Ouvrir le projet"));
                int result=dialog.Show(owner); if(result==unchecked((int)0x800704C7)) return null;
                Marshal.ThrowExceptionForHR(result); dialog.GetResult(out item);
                string path; item.GetDisplayName(0x80058000,out path); return path;
            } finally { if(item!=null) Marshal.ReleaseComObject(item); Marshal.ReleaseComObject(dialog); }
        }
    }
    internal sealed partial class MainWindow {
        void PickFolder() {
            if(!ready || capture || stopping || sending) return;
            try { var path=FolderPicker.Choose(new WindowInteropHelper(this).Handle); if(path!=null) AddWorkspace(path); }
            catch(Exception ex) { Notify(ex.Message); }
        }
        void AddWorkspace(string path) {
            if (path.StartsWith(@"\\")) { Notify(L.T("请选择本机上的文件夹","Choose a folder on this computer.","Choisissez un dossier sur cet ordinateur.")); return; }
            string key=DraftKey; int version=viewVersion;
            Run(async delegate {
                var ws=await api.Send("POST","/api/workspaces",new { path=path }); Put("workspaces",ws);
                if(version!=viewVersion) return;
                RememberDraft();
                bool transferred=(key=="new:" || key=="chat:") && drafts.ContainsKey(key) && !drafts.ContainsKey(key+Id(ws));
                if(transferred) drafts[key+Id(ws)]=drafts[key];
                NewChat(ws);
                if (transferred && WorkspaceId==Id(ws)) { drafts.Remove(key); ScheduleDraft(); }
            });
        }

        void PreviewAttachment(object attachment) {
            string id=Id(attachment),name=J.S(attachment,"name");
            if(!System.Text.RegularExpressions.Regex.IsMatch(id,@"^at_[a-zA-Z0-9_-]+$") || !ProjectUI.SafePath(name) || name.Contains("/")) {
                ShowProject(J.S(attachment,"path")); return;
            }
            // Read only this attachment under the application's data directory. The
            // path in a transcript (including imported transcripts) is not an authority.
            string relative=id+"/"+name;
            string folder=Path.Combine(home,"attachments").Replace('\\','/');
            string file=Path.Combine(folder,relative);
            var pane=Dialog(name,760); var note=Paragraph(L.T("正在读取附件…","Loading attachment…","Chargement de la pièce jointe…")); pane.Children.Add(note);
            Run(async delegate {
                var info=await api.Get("/api/hostfile?path="+J.Q(file));
                if(!pane.IsLoaded) return;
                note.Text=L.F("附件  ·  {0}","Attachment  ·  {0}","Pièce jointe  ·  {0}",ProjectUI.Bytes(J.N(info,"size")));
                if(J.S(info,"kind")=="image") {
                    var source=await Task.Run(()=>ProjectPanel.Document.ReadImage(folder,relative,J.N(info,"size")));
                    pane.Children.Add(new Image { Source=source, Stretch=Stretch.Uniform, StretchDirection=StretchDirection.DownOnly, MaxHeight=ActualHeight*.68 });
                } else if(J.S(info,"kind")=="text") {
                    string value=J.S(info,"content"); var lines=await Task.Run(()=>new ProjectLines(value,false));
                    var content=lines.View(name,Notify); content.Height=Math.Min(ActualHeight*.62,Math.Max(62,lines.Count*21+24)); pane.Children.Add(content);
                    pane.Children.Add(U.Button(L.T("复制文本","Copy text","Copier le texte"),()=>Copy(value)));
                } else note.Text=L.T("此类型的附件不支持预览。","This attachment type cannot be previewed.","L’aperçu n’est pas disponible pour ce type de pièce jointe.");
            });
        }

        // Windows Multimedia is loaded only on explicit voice input. Never record in the
        // background after switching a thread; never upload a cancelled recording.
        [DllImport("winmm.dll", CharSet=CharSet.Unicode)] static extern uint mciSendString(string command,StringBuilder output,int length,IntPtr callback);
        const int RecordingMinutes=5;
        string recording;
        DispatcherTimer recordingLimit;
        static void Audio(string cmd) {
            if(mciSendString(cmd,null,0,IntPtr.Zero)!=0) throw new IOException(L.T(
                "录音失败，请检查麦克风及 Windows 麦克风权限。",
                "Recording failed. Check your microphone and the microphone permissions in Windows.",
                "Échec de l’enregistrement. Vérifiez votre microphone et les autorisations d’accès au microphone dans Windows."));
        }
        void Dictate() {
            if(recording!=null) { StopRecording(false); return; }
            if(sending || !Confirm(L.F(
                "开始录音？再次点击麦克风或录满 {0} 分钟时，录音会发给已配置的语音转写服务。按 Esc 取消并丢弃录音。",
                "Start recording? When you click the microphone again or reach {0} minutes, the recording will be sent to the configured transcription service. Press Esc to cancel and discard it.",
                "Démarrer l’enregistrement ? Il sera envoyé au service de transcription configuré au prochain clic sur le micro ou au bout de {0} minutes. Appuyez sur Échap pour annuler et supprimer l’enregistrement.",RecordingMinutes))) return;
            try {
                recording=Path.Combine(home,"runtime","voice-"+Guid.NewGuid().ToString("N")+".wav");
                Directory.CreateDirectory(Path.GetDirectoryName(recording));
                Audio("open new type waveaudio alias scVoice");
                Audio("set scVoice time format milliseconds bitspersample 16 channels 1 samplespersec 16000 bytespersec 32000 alignment 2");
                Audio("record scVoice");
                recordingLimit=new DispatcherTimer { Interval=TimeSpan.FromMinutes(RecordingMinutes) };
                recordingLimit.Tick+=delegate { StopRecording(false); }; recordingLimit.Start();
                RefreshInput(); Notify(L.T("正在录音 · 再次点击停止，Esc 取消","Recording · Click again to stop, or press Esc to cancel","Enregistrement en cours · Cliquez à nouveau pour arrêter ou appuyez sur Échap pour annuler"));
            } catch(Exception ex) { StopRecording(true); Notify(ex.Message); }
        }
        void StopRecording(bool cancel) {
            if(recording==null) return;
            if(recordingLimit!=null) { recordingLimit.Stop(); recordingLimit=null; }
            string file=recording; recording=null;
            try {
                try {
                    if(cancel) return;
                    Audio("stop scVoice"); Audio("save scVoice \""+file+"\"");
                } finally { mciSendString("close scVoice",null,0,IntPtr.Zero); }
                if(new FileInfo(file).Length>25*1024*1024) throw new IOException(L.T("录音过长，请分段录制。","The recording is too long. Record shorter clips.","L’enregistrement est trop long. Enregistrez plusieurs extraits plus courts."));
                var bytes=File.ReadAllBytes(file); int version=viewVersion;
                voice.IsEnabled=false; Notify(L.T("正在转写…","Transcribing…","Transcription en cours…"));
                Run(async delegate {
                    try { var data=await api.Transcribe(bytes); if(version==viewVersion) Insert(J.S(data,"text")); }
                    finally { voice.IsEnabled=true; }
                });
            } catch(Exception ex) { Notify(ex.Message); }
            finally {
                try { if(File.Exists(file)) File.Delete(file); }
                catch(IOException) { Notify(L.F("临时录音未能删除：{0}","Could not delete the temporary recording: {0}","Impossible de supprimer l’enregistrement temporaire : {0}",file)); }
                RefreshInput();
            }
        }
    }
}
