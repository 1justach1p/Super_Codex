using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Threading.Tasks;
using System.Windows;
using System.Windows.Automation;
using System.Windows.Controls;
using System.Windows.Input;
using System.Windows.Media;
using System.Windows.Media.Imaging;
using System.Windows.Threading;
using Microsoft.Win32;

namespace SuperCodex {
    internal sealed partial class MainWindow {
        readonly TextBox input=U.Input();
        readonly TextBlock placeholder=U.Text("",15,"#A6A6A3"), header=U.Text(L.T("今天想做点什么？","What should we work on?","Sur quoi travaillons-nous ?"),32,"#F1EEE9");
        readonly Grid entry=U.Grid("a * a a"), toolbar=U.Grid("* a");
        readonly WrapPanel attachments=new WrapPanel(), starters=new WrapPanel { HorizontalAlignment=HorizontalAlignment.Center };
        readonly StackPanel ribbon=new StackPanel();
        readonly Border field=U.Box(null,"#303030",14,"#464645");
        // Colours that change with state are the composer's own brushes, so they can glide.
        readonly SolidColorBrush fieldEdge=new SolidColorBrush();
        FrameworkElement sendArrow, sendSquare, micFace, micStopFace, micHalo;
        Reveal ribbonSlot;
        readonly HashSet<string> drawnFiles=new HashSet<string>();
        int sendMode=-1;
        readonly StackPanel toolsLeft=U.Row(), toolsRight=U.Row();
        Button attach, send, voice, worktreeButton, folderButton, modelButton, permissionButton, effortButton, meterButton;
        string draftPermission,draftEffort,baseBranch="";
        object draftModel;
        bool draftPlan,draftFast,useTree,sending,savingSelection,restoring,unreadableDrafts;
        int uploads;
        readonly List<object> attachedFiles=new List<object>();
        readonly Dictionary<string,object> drafts=new Dictionary<string,object>();
        readonly DispatcherTimer draftTimer=new DispatcherTimer { Interval=TimeSpan.FromMilliseconds(650) };
        string DraftKey { get { return thread!=null ? ThreadId : (draftChat?"chat:":"new:")+WorkspaceId; } }
        string DraftPath { get { return Path.Combine(home,"runtime","wpf-drafts.json"); } }
        bool Plan { get { return thread!=null ? J.B(thread,"planMode") : draftPlan; } }
        bool Fast { get { return thread!=null ? J.B(thread,"fast") : draftFast; } }
        string Permission { get { return thread==null ? draftPermission??J.S(Settings,"defaultPermissionMode","ask") : J.S(thread,"permissionMode","ask"); } }
        void BuildComposer() {
            welcome.VerticalAlignment=VerticalAlignment.Center; welcome.MaxWidth=916;
            var heading=U.Row(U.Space(U.Spark(38),0,1,13),header); heading.HorizontalAlignment=HorizontalAlignment.Center;
            U.Add(welcome,U.Space(heading,0,0,0,29));
            U.Add(welcome,starters,0,2); starters.Margin=new Thickness(0,20,0,0);
            composer.MaxWidth=1000; composer.VerticalAlignment=VerticalAlignment.Bottom;
            ribbonSlot=new Reveal(ribbon,false); U.Add(composer,ribbonSlot);
            field.BorderBrush=fieldEdge;
            var shade=U.Box(null,"#191919",15); shade.IsHitTestVisible=false; shade.Effect=fieldShadow;
            U.Add(composer,shade,0,1); U.Add(composer,field,0,1); U.Add(composer,toolbar,0,2);
            var stack=U.Grid("*","a a"); field.Child=stack; field.SnapsToDevicePixels=true;
            U.Add(stack,attachments); U.Add(stack,entry,0,1); entry.Margin=new Thickness(7,5,8,5); entry.MinHeight=34;
            attach=U.Tool("plus",L.T("添加附件、引用文件或使用命令","Add files, references or commands","Ajouter des fichiers, des références ou des commandes"),AttachMenu,21,"#E2E1DE"); U.Add(entry,attach); attach.VerticalAlignment=VerticalAlignment.Bottom; attach.Margin=new Thickness(0,0,4,2);
            input.Background=Brushes.Transparent; input.BorderThickness=new Thickness(0); input.FontSize=15.5; input.MinHeight=34;
            input.MaxHeight=172; input.Padding=new Thickness(1,5,4,5); input.VerticalAlignment=VerticalAlignment.Center;
            input.TextWrapping=TextWrapping.Wrap; input.AcceptsReturn=true; input.AcceptsTab=false; input.VerticalScrollBarVisibility=ScrollBarVisibility.Auto;
            input.HorizontalScrollBarVisibility=ScrollBarVisibility.Disabled; input.SelectionOpacity=.72; input.CaretBrush=U.Brush("#E8E8E6");
            TextBlock.SetLineHeight(input,23); TextBlock.SetLineStackingStrategy(input,LineStackingStrategy.BlockLineHeight);
            AutomationProperties.SetName(input,L.T("消息","Message","Message")); input.UndoLimit=80;
            U.Add(entry,input,1); placeholder.IsHitTestVisible=false; placeholder.TextTrimming=TextTrimming.CharacterEllipsis; U.Add(entry,U.Space(placeholder,1,0,4),1);
            input.PreviewKeyDown+=ComposerKey; input.TextChanged+=delegate {
                RefreshInput();
                if(restoring || !ready) return;
                ScheduleDraft(); Suggest();
            };
            input.IsKeyboardFocusedChanged+=delegate { PaintField(); };
            field.MouseEnter+=delegate { PaintField(); }; field.MouseLeave+=delegate { PaintField(); };
            field.MouseLeftButtonDown+=(s,e)=>{ if (!e.Handled) input.Focus(); };
            input.SizeChanged+=delegate { PositionFlyout(); };
            input.PreviewDragOver+=DragFiles; input.PreviewDrop+=DropFiles;
            AllowDrop=true; PreviewDragOver+=DragFiles; PreviewDrop+=DropFiles;
            DataObject.AddPastingHandler(input,PasteFiles);
            // One slot, two faces, as Claude Code has them: a return arrow sends, a plain
            // square stops. The faces turn into each other; neither has a colour of its own,
            // and the microphone stays last in the row.
            send=U.Button(null,delegate { if (Busy && input.Text.Trim()=="" && attachedFiles.Count==0) PostThread("/interrupt"); else Submit(); },L.T("发送消息","Send message","Envoyer le message"));
            send.Width=send.Height=32; send.Padding=new Thickness(0);
            sendArrow=U.Icon("return",19,"#E8E8E6");
            sendSquare=new Border { Width=14,Height=14,CornerRadius=new CornerRadius(2.8),Background=U.Brush("#F1F1EF"),HorizontalAlignment=HorizontalAlignment.Center,VerticalAlignment=VerticalAlignment.Center,Opacity=0 };
            var faces=new Grid(); faces.Children.Add(sendArrow); faces.Children.Add(sendSquare); send.Content=faces;
            Motion.Feel(send,1,.9);
            voice=U.Button(null,Dictate,L.T("语音输入","Dictate","Dicter")); voice.Width=voice.Height=32; voice.Padding=new Thickness(0);
            micFace=U.Icon("mic",19,"#E1E0DE"); micStopFace=U.Icon("stop",16,"#E09079"); micStopFace.Opacity=0;
            var micFaces=new Grid(); micFaces.Children.Add(micFace); micFaces.Children.Add(micStopFace); voice.Content=micFaces;
            micHalo=Motion.Halo("#D98B6D",30); micHalo.Visibility=Visibility.Collapsed;
            U.Add(entry,send,2); U.Add(entry,micHalo,3); U.Add(entry,voice,3);
            send.VerticalAlignment=voice.VerticalAlignment=micHalo.VerticalAlignment=VerticalAlignment.Bottom;
            send.Margin=voice.Margin=new Thickness(1,0,0,2); micHalo.Margin=new Thickness(2,0,1,3);
            toolbar.Margin=new Thickness(4,4,4,0); toolsLeft.ClipToBounds=true; U.Add(toolbar,toolsLeft); U.Add(toolbar,toolsRight,1);
            folderButton=ToolLabel(WorkspaceChoices,L.T("项目文件夹","Project folder","Dossier du projet")); toolsLeft.Children.Add(folderButton);
            worktreeButton=ToolLabel(WorktreeMenu,L.T("工作树","Worktree","Worktree")); toolsLeft.Children.Add(worktreeButton);
            modelButton=ToolLabel(delegate { OpenModels(); },L.T("选择模型  Alt+M","Choose model  Alt+M","Choisir le modèle  Alt+M")); toolsRight.Children.Add(modelButton);
            effortButton=ToolLabel(OpenEfforts,L.T("推理强度","Reasoning effort","Effort de raisonnement")); toolsRight.Children.Add(effortButton);
            permissionButton=ToolLabel(Permissions,L.T("权限模式","Permissions","Autorisations")); toolsRight.Children.Add(permissionButton);
            meterButton=ToolLabel(ToggleContext,L.T("上下文用量","Context window","Fenêtre de contexte")); toolsRight.Children.Add(meterButton);
            draftTimer.Tick+=delegate { draftTimer.Stop(); if(!SaveDrafts()) Notify(L.T("无法将草稿保存到本机","Could not save drafts on this computer","Impossible d’enregistrer les brouillons sur cet ordinateur")); };
        }
        Button ToolLabel(Action action,string hint) {
            Button b=U.Button(null,action,hint); b.Padding=new Thickness(8,0,8,0); b.Height=31; return b;
        }
        void Starter(string icon,string label,string prompt) {
            var b=U.Button(null,delegate { SetInput(input.Text+(input.Text.Length>0?"\n\n":"")+prompt); },prompt);
            b.Content=U.Row(U.Space(U.Icon(icon,15,"#B0AEAA"),0,0,7),U.Text(label,13.6,"#C7C5C1"));
            b.Height=34; b.Padding=new Thickness(11,0,11,0); b.Margin=new Thickness(3,2,3,2);
            b.BorderBrush=U.Brush("#383837"); b.BorderThickness=new Thickness(1);
            starters.Children.Add(b);
        }
        void LayoutComposer() {
            if(modelButton==null) return;
            bool start=thread==null; double w=chat.ActualWidth;
            var gap=w<590?14:w<850?24:38;
            composer.Margin=new Thickness(gap,0,gap,start?0:12); welcome.Margin=new Thickness(0,0,0,Math.Min(62,chat.ActualHeight*.08));
            header.FontSize=w<540 ? 24:w<720?30:36; header.MaxWidth=Math.Max(165,w-108); header.TextTrimming=TextTrimming.CharacterEllipsis;
            U.Visible(starters,chat.ActualHeight>420 && w>415 && workspace!=null && !IsChat);
            U.Visible(welcome.Children[0],chat.ActualHeight>355 || input.ActualHeight<100);
            if (ready) SizeToolbar();
        }
        void SizeToolbar() {
            double w=Math.Min(thread==null?916:1000,chat.ActualWidth)-composer.Margin.Left*2;
            bool tiny=w<(L.Locale=="fr"?600:515) || U.InterfaceSize>16 && w<720;
            U.Visible(permissionButton,!IsChat);
            U.Visible(folderButton,true);
            U.Visible(worktreeButton,w>=(L.Locale=="fr"?730:650) && !IsChat && workspace!=null);
            // The labels are built again only when what they say changes, not on every resize.
            string said=tiny+"|"+NameOf(workspace,"")+"|"+Plan+"|"+Permission+"|"+L.Locale+"|"+U.InterfaceSize+"|"+U.Light;
            if(said!=toolbarKey) {
                toolbarKey=said;
                if(tiny) { folderName=null; folderButton.Content=U.Icon("laptop",16); permissionButton.Content=U.Icon("shield",16,Plan?"#A5BDF6":"#C8C8C6"); }
                else { FolderLabel(w); PermissionLabel(); }
            }
            if(folderName!=null) folderName.MaxWidth=Math.Max(60,Math.Min(172,w*.20));
            if (modelButton.Content is TextBlock) ((TextBlock)modelButton.Content).MaxWidth=Math.Max(62,Math.Min(239,w*(tiny ? .33 : .265)));
            if (permissionButton.Content is TextBlock) { var p=(TextBlock)permissionButton.Content; p.TextTrimming=TextTrimming.CharacterEllipsis; p.MaxWidth=Math.Max(102,Math.Min(213,w*.24)); }
            U.Visible(meterButton,true); U.Visible(effortButton,w>385 && Current!=null && J.A(Current.Info,"efforts").Length>0);
        }
        string toolbarKey;
        TextBlock folderName;
        void FolderLabel(double width) {
            folderName=U.Label(NameOf(workspace,L.T("选择项目","Select project","Choisir un projet")),13.4,"#D9D8D5"); folderName.MaxWidth=Math.Max(60,Math.Min(172,width*.20));
            folderButton.Content=U.Row(U.Icon("laptop",16,"#D5D5D2"),U.Space(folderName,7,0,6),U.Icon("down",12,"#A7A7A5"));
        }
        void PermissionLabel() {
            permissionButton.Content=U.Text(Plan?L.T("计划模式","Plan mode","Mode plan"):PermissionName(Permission),13.3,Plan?"#A5BDF6":Permission=="full"?"#E6A18B":"#DEDDDA");
        }
        void RenderToolbar() {
            if(!ready || modelButton==null) return;
            var picked=Current;
            modelButton.Content=U.Label(picked==null?L.T("选择模型","Choose model","Choisir un modèle"):picked.Name,13.7,"#EAE9E6");
            modelButton.ToolTip=picked==null ? L.T("添加模型  Alt+M","Add a model  Alt+M","Ajouter un modèle  Alt+M") : picked.Description+"  ·  Alt+M";
            AutomationProperties.SetName(modelButton,L.T("选择模型","Choose model","Choisir le modèle"));
            AutomationProperties.SetName(folderButton,L.T("项目文件夹","Project folder","Dossier du projet"));
            AutomationProperties.SetName(worktreeButton,L.T("工作树","Worktree","Worktree"));
            effortButton.Content=U.Text(EffortName(Effort),13.2,"#ACACA9");
            folderButton.ToolTip=J.S(workspace,"path",L.T("选择项目文件夹","Select a project folder","Sélectionner un dossier de projet"));
            bool tree=thread!=null?J.Get(workspace,"worktree")!=null:useTree;
            var checkbox=U.Box(tree?U.Icon("check",12,"#F8F8F8"):null,tree?"#286EB9":"Transparent",4,tree?"#5399E1":"#50504F"); checkbox.Width=checkbox.Height=15;
            worktreeButton.Content=U.Row(checkbox,U.Space(U.Text(tree && baseBranch!=""?baseBranch:L.T("工作树","Worktree","Worktree"),13.3,tree?"#E0E0DD":"#A6A6A4"),7)); worktreeButton.MaxWidth=150;
            UpdateContext(picked);
            RenderRibbon();
            toolbarKey=null; PaintField(); RefreshInput(); UpdateGit(); SizeToolbar();
        }
        readonly System.Windows.Media.Effects.DropShadowEffect fieldShadow=new System.Windows.Media.Effects.DropShadowEffect { ShadowDepth=3,BlurRadius=19,Opacity=.095,RenderingBias=System.Windows.Media.Effects.RenderingBias.Performance };
        void PaintField() {
            Motion.Tint(fieldEdge,U.Ink(Plan?"#6881AC":input.IsKeyboardFocused ? "#5C5C5A":field.IsMouseOver?"#4E4E4D":"#414140"),field.IsLoaded?Motion.Med:0);
            double target=(input.IsKeyboardFocused ? .18 : field.IsMouseOver ? .135 : .085)*(U.Light ? .46 : 1);
            if (Math.Abs(target-fieldShadow.Opacity)<.001) return;
            Motion.To(fieldShadow,System.Windows.Media.Effects.DropShadowEffect.OpacityProperty,target,220,Motion.Plain);
        }
        bool? micOn;
        void RefreshInput() {
            bool has=!String.IsNullOrWhiteSpace(input.Text) || attachedFiles.Count>0;
            U.Visible(placeholder,input.Text.Length==0);
            placeholder.Text=recording!=null?L.T("正在录音，再次点击停止，Esc 取消","Recording… Click to finish, Esc to cancel","Enregistrement… Cliquez pour terminer, Échap pour annuler"):Busy?L.T("追加说明，或按 Ctrl + Enter 排队…","Follow up or press Ctrl+Enter to queue…","Ajoutez une précision ou appuyez sur Ctrl+Entrée pour la mettre en attente…"):Plan?L.T("描述要规划的任务…","What would you like to plan?","Que voulez-vous planifier ?"):thread==null ? L.T("描述任务，或输入 / 查看命令","What do you want to do?","Que voulez-vous faire ?"):L.T("继续对话，@ 引用文件，/ 查看命令","Reply or use @ for files and / for commands","Répondez, @ pour les fichiers, / pour les commandes");
            if(IsChat && !Busy && recording==null) placeholder.Text=L.T("说点什么…","How can I help?","Comment puis-je vous aider ?");
            input.Foreground=U.Brush(input.Text.StartsWith("/") && input.Text.IndexOf(' ')==-1?"#69ACF1":"#F1F0EF");
            input.CaretBrush=input.Foreground;
            int mode=Busy && !has ? 1 : 0;   // the square that stops · the arrow that sends
            if (sendMode!=mode) {
                sendMode=mode;
                Motion.Pose(sendArrow,mode==1?0:1,mode==1?.5:1,mode==1?-25:0,320,Motion.Overshoot,160,Motion.Plain);
                Motion.Pose(sendSquare,mode==1?1:0,mode==1?1:.5,mode==1?0:25,320,Motion.Overshoot,160,Motion.Plain);
                Tip(send,mode==1?L.T("停止  Esc","Stop  Esc","Arrêter  Échap"):L.T("发送消息","Send message","Envoyer le message"));
            }
            send.IsEnabled=!sending && !savingSelection && uploads==0 && (has || Busy);
            bool live=recording!=null;
            if (micOn!=live) {
                micOn=live;
                Motion.Pose(micFace,live?0:1,live?.5:1,live?-25:0,320,Motion.Overshoot,160,Motion.Plain);
                Motion.Pose(micStopFace,live?1:0,live?1:.5,live?0:25,320,Motion.Overshoot,160,Motion.Plain);
                voice.Background=live?U.Brush("#26D98B6D"):Brushes.Transparent; U.Visible(micHalo,live);
            }
            attach.IsEnabled=!sending; input.IsReadOnly=sending;
        }
        void SetInput(string text) {
            input.Text=text??""; input.CaretIndex=input.Text.Length; FocusInput();
        }
        void Insert(string text) {
            input.SelectedText=text; input.CaretIndex=input.SelectionStart+input.SelectionLength; FocusInput();
        }
        void ComposerKey(object sender,KeyEventArgs e) {
            if(e.Handled || e.Key==Key.ImeProcessed || e.Key==Key.DeadCharProcessed) return;
            if(e.Key==Key.Up && input.Text.Length==0 && thread!=null) {
                e.Handled=true; int view=viewVersion;
                Run(async delegate {
                    var snapshot=await api.Get(ThreadUrl); var msg=J.A(snapshot,"items").LastOrDefault(o=>J.S(o,"type")=="user");
                    if(view==viewVersion && input.Text.Length==0 && msg!=null) SetInput(J.S(msg,"text"));
                }); return;
            }
            if(e.Key!=Key.Return || (Keyboard.Modifiers & (ModifierKeys.Shift|ModifierKeys.Alt))!=0) return;
            bool ctrl=Keyboard.Modifiers==ModifierKeys.Control;
            if (J.S(Settings,"sendKey")=="mod+enter" && !ctrl) return;
            e.Handled=true; Submit(ctrl && Busy);
        }
        void LoadDrafts() {
            try { var data=J.Parse(File.ReadAllText(DraftPath)) as IDictionary<string,object>; if (data!=null) foreach(var kv in data) drafts[kv.Key]=kv.Value; }
            catch (FileNotFoundException) { } catch (DirectoryNotFoundException) { } catch (Exception) { unreadableDrafts=true; Notify(L.T("无法读取原草稿，新草稿将另存，不会覆盖原文件。","Could not read previous drafts. New drafts will be saved separately.","Impossible de lire les brouillons précédents. Les nouveaux seront enregistrés séparément.")); }
        }
        void RememberDraft() {
            if(!ready || restoring || composer.Parent==null) return;
            if(input.Text=="" && attachedFiles.Count==0) drafts.Remove(DraftKey);
            else drafts[DraftKey]=new Dictionary<string,object> { {"text",input.Text},{"files",attachedFiles.ToArray()} };
        }
        void LoadDraft() {
            restoring=true; object d; drafts.TryGetValue(DraftKey,out d);
            input.IsUndoEnabled=false; input.Text=J.S(d,"text"); input.CaretIndex=input.Text.Length; input.IsUndoEnabled=true;
            attachedFiles.Clear(); attachedFiles.AddRange(J.A(d,"files")); restoring=false; DrawAttachments();
        }
        void ScheduleDraft() { if(!capture) { draftTimer.Stop(); draftTimer.Start(); } }
        bool SaveDrafts() {
            if(capture || !ready) return true;
            RememberDraft();
            try { WriteAtomic(unreadableDrafts ? DraftPath+".recovered" : DraftPath,J.Json(drafts)); return true; } catch { return false; }
        }
        void DrawAttachments() {
            attachments.Children.Clear(); attachments.Margin=attachedFiles.Count==0?new Thickness(0):new Thickness(12,9,8,0);
            foreach (var a in attachedFiles) {
                var f=U.Label(NameOf(a,L.T("文件","File","Fichier")),12.5); f.MaxWidth=175;
                var b=U.Button(null,delegate { if(sending) return; attachedFiles.Remove(a); DrawAttachments(); ScheduleDraft(); },L.T("移除 ","Remove ","Retirer ")+J.S(a,"name"));
                b.Content=U.Row(U.Icon("file",14),U.Space(f,5,0,7),U.Icon("close",13)); b.Background=U.Brush("#414140");
                attachments.Children.Add(U.Space(b,0,1,5,2));
                // Only a file that was not there a moment ago arrives; the others stay put.
                if(drawnFiles.Add(Id(a)) && !restoring) Motion.In(b,Motion.Pill);
            }
            drawnFiles.IntersectWith(attachedFiles.Select(Id));
            RefreshInput();
        }
        void AttachMenu() {
            Menu(attach,L.Locale=="zh-CN"?242:349,Option("plus",L.T("添加图片或文件","Add images or files","Ajouter des images ou fichiers"),ChooseFiles),Option("file",L.T("引用文件或会话","Mention a file or chat","Mentionner un fichier ou une discussion"),()=>Insert("@")),Option("terminal",L.T("命令与技能","Commands and skills","Commandes et compétences"),()=>SetInput("/"+input.Text)),Divider(),Option("sliders",Plan?L.T("退出计划模式","Exit plan mode","Quitter le mode plan"):L.T("计划模式","Plan mode","Mode plan"),TogglePlan,"Shift+Tab"));
        }
        void ChooseFiles() {
            var dialog=new OpenFileDialog { Title=L.T("添加附件","Attach files","Joindre des fichiers"), Multiselect=true, CheckFileExists=true };
            if(dialog.ShowDialog(this)==true) UploadFiles(dialog.FileNames);
        }
        void DragFiles(object s,DragEventArgs e) { if (e.Data.GetDataPresent(DataFormats.FileDrop)) { e.Effects=DragDropEffects.Copy; e.Handled=true; } }
        void DropFiles(object s,DragEventArgs e) {
            if(!e.Data.GetDataPresent(DataFormats.FileDrop)) return;
            e.Handled=true; var files=e.Data.GetData(DataFormats.FileDrop) as string[];
            if(files==null || !ready || DialogOpen || settingsHost.Child!=null || project!=null) return;
            if(files.Length==1 && Directory.Exists(files[0])) { AddWorkspace(files[0]); return; }
            UploadFiles(files);
        }
        void PasteFiles(object s,DataObjectPastingEventArgs e) {
            if (e.DataObject.GetDataPresent(DataFormats.FileDrop)) {
                e.CancelCommand(); var files=e.DataObject.GetData(DataFormats.FileDrop) as string[]; if(files!=null) UploadFiles(files);
            } else if (e.DataObject.GetDataPresent(DataFormats.Bitmap)) {
                e.CancelCommand();
                Run(async delegate {
                    var image=Clipboard.GetImage(); if (image==null) return;
                    var png=new PngBitmapEncoder(); png.Frames.Add(BitmapFrame.Create(image));
                    using(var bytes=new MemoryStream()) { png.Save(bytes); await UploadOne(L.T("剪贴板.png","Clipboard.png","Presse-papiers.png"),bytes.ToArray(),DraftKey); }
                });
            }
        }
        void UploadFiles(string[] files) {
            if(sending) return; string key=DraftKey;
            Run(async delegate {
                foreach(string path in files) {
                    if(key!=DraftKey) return;
                    if (path.StartsWith(@"\\") || !File.Exists(path)) throw new IOException(L.T("请选择本机文件。","Select a local file.","Sélectionnez un fichier local."));
                    if(new FileInfo(path).Length>40*1024*1024) throw new IOException(L.T("单个附件不能超过 40 MB。","Each attachment must be under 40 MB.","La taille maximale par pièce jointe est de 40 Mo."));
                    uploads++; RefreshInput();
                    try { await UploadOne(Path.GetFileName(path),await Task.Run(()=>File.ReadAllBytes(path)),key); }
                    finally { uploads--; RefreshInput(); }
                }
            });
        }
        async Task UploadOne(string name,byte[] data,string key) {
            if (sending || key!=DraftKey) return;
            uploads++; RefreshInput();
            try {
                var att=await api.Upload(name,System.Web.MimeMapping.GetMimeMapping(name),data);
                if (key==DraftKey) { attachedFiles.Add(att); DrawAttachments(); ScheduleDraft(); }
            } finally { uploads--; RefreshInput(); }
        }
        void Submit(bool queue=false) {
            if (sending || savingSelection || uploads>0 || !ready || recording!=null) return;
            string text=input.Text.Trim();
            if(text=="" && attachedFiles.Count==0) return;
            HideFlyout();
            if (text.StartsWith("/") && HandleCommand(text)) return;
            if (workspace==null) { PickFolder(); return; }
            if (thread!=null && J.S(thread,"workspaceId")!=WorkspaceId) { Notify(L.T("会话已转移到另一个目录，请保存当前编辑并重新打开会话。","This session moved. Save your edits and reopen it.","Cette session a été déplacée. Enregistrez vos modifications et rouvrez-la.")); return; }
            var pick=Current;
            if (pick==null) { OpenModels(); return; }
            if (useTree && !draftChat && thread==null && !CloseProject()) return;
            if (!connected) { Notify(L.T("正在等待重新连接，请稍后再发送","Wait for the connection to resume before sending.","Attendez la reconnexion avant d’envoyer le message.")); return; }
            sending=true; RefreshInput();
            Run(async delegate {
                string original=DraftKey;
                try {
                    if(thread==null) {
                        var result=await api.Send("POST","/api/sessions",new { workspaceId=WorkspaceId, kind=draftChat?"chat":"coding", model=pick.Ref, effort=Effort, permissionMode=Permission, worktree=useTree && !draftChat?(object)new { @base=baseBranch }:null });
                        var next=J.Get(result,"thread"); session=J.Get(result,"session");
                        Put("threads",next); Put("sessions",session); thread=next; ++viewVersion;
                        drafts.Remove(original); RememberDraft();
                        if (WorkspaceId!=J.S(thread,"workspaceId")) {
                            await RefreshState(); workspace=Find("workspaces",J.S(thread,"workspaceId")); LoadGit();
                        }
                        if(draftPlan || draftFast) {
                            var changed=await api.Send("PATCH",ThreadUrl,new { planMode=draftPlan,fast=draftFast });
                            SetCurrentThread(changed);
                        }
                        RenderChrome(); await PullThread();
                    }
                    string id=ThreadId;
                    await api.Send("POST",ThreadUrl+"/messages",new { text=text, attachments=attachedFiles.ToArray(), mode=queue?"queue":"steer" });
                    if(id==ThreadId) {
                        attachedFiles.Clear(); sideThread=null; SetInput(""); DrawAttachments(); drafts.Remove(DraftKey); ScheduleDraft();
                    }
                } finally { sending=false; RefreshInput(); FocusInput(); }
            });
        }
        void SetCurrentThread(object th) {
            if(Id(th)!=ThreadId) return;
            thread=th; Put("threads",th); RenderToolbar();
        }
    }
}
