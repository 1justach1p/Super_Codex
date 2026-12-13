using System;
using System.Collections.Generic;
using System.Globalization;
using System.Linq;
using System.Windows;
using System.Windows.Automation;
using System.Windows.Controls;
using System.Windows.Input;
using System.Windows.Markup;
using Map = System.Collections.Generic.Dictionary<string,object>;

namespace SuperCodex {
    // Share the settings theme and prevent a scroll over a closed picker from changing its value.
    internal sealed partial class SettingsPanel {
        internal static void StyleScheduleForm(FrameworkElement form) {
            form.Resources.MergedDictionaries.Add((ResourceDictionary)XamlReader.Parse(U.ThemeMarkup(FormStyles)));
        }
        internal static ComboBox SchedulePicker() { return Select("",new List<Choice>()); }
    }

    internal sealed partial class MainWindow {
        const string SchedulePath="/api/schedules";
        const string ScheduleDateFormat="yyyy-MM-dd HH:mm";
        static readonly string[] ScheduleModes={"readonly","ask","auto","full"};
        static readonly string[] ScheduleTypes={"interval","daily","weekly","once"};

        static string ScheduleMode(string mode) {
            switch(mode) {
                case "readonly": case "ask": return PermissionName(mode);
                case "auto": return L.T("自动接受编辑","Auto-accept edits","Modifications automatiques");
                case "full": return L.T("完全访问","Full access","Accès complet");
                default: return L.T("未知权限","Unknown permissions","Autorisations inconnues");
            }
        }
        static string SchedulePermissionNote(string mode) {
            switch(mode) {
                case "readonly": return L.T("只能读取和搜索，不能修改文件。需要审批的操作会暂停等待。",
                    "Can read and search, but cannot change files. Requests for approval pause the task.",
                    "Lecture et recherche uniquement, sans modification de fichiers. Toute demande d’autorisation suspend la tâche.");
                case "ask": return L.T("修改文件或运行非只读命令前，任务会暂停等待你确认。",
                    "The task waits for approval before changing files or running commands that are not read-only.",
                    "La tâche attend votre accord avant de modifier un fichier ou d’exécuter une commande autre qu’en lecture seule.");
                case "auto": return L.T("可自动修改工作区内的文件，其他命令仍可能需要你确认。",
                    "Files in the workspace can be edited automatically. Other commands may require approval.",
                    "Les fichiers de l’espace de travail peuvent être modifiés automatiquement. D’autres commandes peuvent nécessiter votre accord.");
                case "full": return L.T("警告：即使无人值守，任务也能运行任意命令、修改任意位置的文件，无需再次确认。",
                    "Warning: The task can run any command and change files anywhere without further approval, even while unattended.",
                    "Attention : même en votre absence, la tâche peut exécuter toute commande et modifier des fichiers partout sans autre confirmation.");
                default: return ScheduleMode(mode);
            }
        }
        static string ScheduleEffort(string level) {
            switch(level) {
                case "": return L.T("默认","Default","Par défaut");
                case "off": return L.T("关闭","Off","Désactivé");
                case "none": return L.T("无","None","Aucun");
                case "ultra": return L.T("超高","Ultra","Ultra");
                default: return EffortName(level);
            }
        }
        static string ScheduleType(string type) {
            switch(type) {
                case "interval": return L.T("固定间隔","Interval","Intervalle");
                case "daily": return L.T("每天","Daily","Chaque jour");
                case "weekly": return L.T("每周","Weekly","Chaque semaine");
                case "once": return L.T("单次","Once","Une seule fois");
                default: return L.T("未知触发类型","Unknown trigger","Déclencheur inconnu");
            }
        }
        static IEnumerable<int> ScheduleWeek() {
            return L.Locale=="en" ? new[]{0,1,2,3,4,5,6} : new[]{1,2,3,4,5,6,0};
        }
        static string ScheduleDay(int day) {
            return CultureInfo.GetCultureInfo(L.Locale).DateTimeFormat.GetAbbreviatedDayName((DayOfWeek)day);
        }
        // The desktop service runs on this machine. Only one-off triggers use Unix
        // milliseconds; daily and weekly times are wall-clock strings, never UTC.
        static string ScheduleDate(long stamp) {
            if(stamp<=0 || stamp>253402300799999L) return "";
            return DateTimeOffset.FromUnixTimeMilliseconds(stamp).LocalDateTime.ToString(ScheduleDateFormat,CultureInfo.InvariantCulture);
        }
        string ScheduleZone { get { return J.S(state,"timeZone",TimeZoneInfo.Local.Id); } }
        static string ScheduleDescription(object trigger) {
            string type=J.S(trigger,"type"), time=J.S(trigger,"time");
            switch(type) {
                case "interval":
                    long minutes=J.N(trigger,"minutes");
                    return minutes==1 ? L.T("每分钟","Every minute","Chaque minute") : L.F("每隔 {0} 分钟","Every {0} minutes","Toutes les {0} minutes",minutes);
                case "daily": return L.F("每天 {0}","Daily at {0}","Chaque jour à {0}",time);
                case "weekly":
                    var days=J.A(trigger,"days");
                    string list=String.Join(L.T("、",", ",", "),ScheduleWeek().Where(d=>days.Contains(d)).Select(ScheduleDay));
                    return L.F("每周 · {0} {1}","Weekly · {0} at {1}","Chaque semaine · {0} à {1}",list,time);
                case "once": return L.F("单次 · {0}","Once · {0}","Une seule fois · {0}",ScheduleDate(J.N(trigger,"at")));
                default: return ScheduleType(type);
            }
        }
        static string ScheduleWorkspace(object ws) {
            string path=J.S(ws,"path"), name=NameOf(ws,path);
            return path=="" || name==path ? name : name+"  ·  "+path;
        }
        static string ScheduleModelLabel(Model m) {
            string label=m.ProviderName+" / "+m.Name;
            return m.Name==Id(m.Info) ? label : label+" ("+Id(m.Info)+")";
        }
        string ScheduleModel(object reference) {
            if(reference==null) {
                var def=Models.FirstOrDefault(m=>m.Matches(J.Get(Settings,"defaultModel")));
                return def==null ? L.T("默认模型","Default model","Modèle par défaut") : L.F("默认模型 · {0}","Default model · {0}","Modèle par défaut · {0}",def.Name);
            }
            var choice=Models.FirstOrDefault(m=>m.Matches(reference));
            if(choice!=null) return ScheduleModelLabel(choice);
            return L.F("{0}（不可用）","{0} (unavailable)","{0} (indisponible)",J.S(reference,"providerId")+" / "+J.S(reference,"modelId"));
        }
        string ScheduleSummary(object spec,bool? enabled=null) {
            string mode=J.S(spec,"permissionMode"), effort=J.S(spec,"effort");
            var ws=Find("workspaces",J.S(spec,"workspaceId"));
            string project=ws==null ? L.T("工作区不可用","Workspace unavailable","Espace de travail indisponible") : ScheduleWorkspace(ws);
            string model=ScheduleModel(J.Get(spec,"model"))+(effort=="" ? "" : " · "+ScheduleEffort(effort));
            string when=ScheduleDescription(J.Get(spec,"trigger"))+" · "+ScheduleZone;
            string status=(enabled??J.B(spec,"enabled")) ? L.T("已启用","Enabled","Activée") : L.T("已暂停","Paused","En pause");
            string prompt=J.S(spec,"prompt").Replace('\r',' ').Replace('\n',' ');
            if(prompt.Length>160) prompt=prompt.Substring(0,160)+"…";
            return L.F("工作区：{0}\n模型：{1}\n权限：{2}\n计划：{3} · {4}\n任务内容：{5}",
                "Workspace: {0}\nModel: {1}\nPermissions: {2}\nSchedule: {3} · {4}\nPrompt: {5}",
                "Espace de travail : {0}\nModèle : {1}\nAutorisations : {2}\nPlanification : {3} · {4}\nConsigne : {5}",project,model,ScheduleMode(mode),when,status,prompt)
                +(mode=="full" ? "\n\n"+SchedulePermissionNote(mode) : "");
        }

        static string ScheduleLastRun(object s) {
            string status;
            switch(J.S(s,"lastStatus")) {
                case "running": status=L.T("运行中","Running","En cours"); break;
                case "completed": status=L.T("已完成","Completed","Terminée"); break;
                case "failed": status=L.T("失败","Failed","Échec"); break;
                default: return L.T("尚未运行","Not run yet","Pas encore exécutée");
            }
            string last=ScheduleDate(J.N(s,"lastRunAt"));
            return last=="" ? status : L.F("上次运行：{0} · {1}","Last run: {0} · {1}","Dernière exécution : {0} · {1}",last,status);
        }
        void Schedules() {
            var pane=Dialog(L.T("计划任务","Scheduled tasks","Tâches planifiées"),680);
            pane.Children.Add(Paragraph(L.F("任务按本机时间（{0}）运行。请保持本地服务运行，每次执行都会新建一个会话。",
                "Tasks use local time ({0}). Keep the local service running. Each run starts a new session.",
                "Les tâches utilisent l’heure locale ({0}). Laissez le service local en marche. Chaque exécution ouvre une nouvelle session.",ScheduleZone)));
            var project=ParentWorkspace??Projects.FirstOrDefault();
            pane.Children.Add(Listing("plus",L.T("新建计划任务","New scheduled task","Nouvelle tâche planifiée"),NameOf(project,L.T("选择工作区","Choose workspace","Choisir un espace")),()=>EditSchedule(null)));
            pane.Children.Add(U.Divider());
            var schedules=J.A(state,"schedules");
            if(schedules.Length==0) pane.Children.Add(Paragraph(L.T("暂无计划任务。","No scheduled tasks yet.","Aucune tâche planifiée pour le moment.")));
            foreach(var item in schedules) {
                string id=Id(item), title=NameOf(item,L.T("计划任务","Scheduled task","Tâche planifiée"));
                string next=ScheduleDate(J.N(item,"nextRunAt"));
                string status=!J.B(item,"enabled") ? L.T("已暂停","Paused","En pause") : next=="" ? L.T("无后续运行","No next run","Aucune exécution prévue")
                    : L.F("下次：{0}","Next: {0}","Prochaine : {0}",next);
                string when=ScheduleDescription(J.Get(item,"trigger"));
                var ws=Find("workspaces",J.S(item,"workspaceId"));
                string subtitle=when+" · "+NameOf(ws,L.T("工作区不可用","Workspace unavailable","Espace de travail indisponible"))+" · "+J.S(item,"prompt");
                var row=U.Grid("* a");
                Button entry=null;
                entry=Listing("clock",title,status,()=>ScheduleMenu(pane,entry,id),subtitle,225);
                // Resolve model details on demand, not for every row on each refresh.
                entry.ToolTip="";
                entry.ToolTipOpening+=delegate { entry.ToolTip=Paragraph(ScheduleSummary(item)+"\n"+status+"\n"+ScheduleLastRun(item)); };
                U.Add(row,entry);
                U.Add(row,U.Tool("edit",L.T("编辑计划任务","Edit scheduled task","Modifier la tâche planifiée"),()=>EditSchedule(id)),1);
                pane.Children.Add(row);
            }
            Cascade(pane);
        }
        void ScheduleMissing() {
            Schedules(); Notify(L.T("这项计划任务已不存在。","This scheduled task no longer exists.","Cette tâche planifiée n’existe plus."));
        }
        void ScheduleMenu(StackPanel pane,Button entry,string id) {
            var s=Find("schedules",id); if(s==null) { ScheduleMissing(); return; }
            string path=SchedulePath+"/"+J.Q(id), name=J.S(s,"name"); bool enabled=J.B(s,"enabled");
            Func<bool> canRun=delegate {
                if(Find("workspaces",J.S(s,"workspaceId"))!=null) return true;
                Notify(L.T("工作区不可用。请编辑任务，选择其他工作区。","The workspace is unavailable. Edit the task to choose another one.","L’espace de travail n’est pas disponible. Modifiez la tâche pour en choisir un autre."));
                return false;
            };
            var options=new List<Choice>();
            options.Add(Option("edit",L.T("编辑任务","Edit task","Modifier la tâche"),()=>EditSchedule(id)));
            options.Add(Option("refresh",L.T("立即运行","Run now","Exécuter maintenant"),delegate {
                if(!canRun()) return;
                if(J.S(s,"lastStatus")=="running") { Notify(L.T("任务正在运行。","The task is already running.","La tâche est déjà en cours.")); return; }
                if(Confirm(L.F("立即在新会话中运行「{0}」？","Run “{0}” now in a new session?","Exécuter « {0} » maintenant dans une nouvelle session ?",name)+"\n\n"+ScheduleSummary(s)))
                    SendSchedule(pane,"POST",path+"/run",new {},L.T("已请求运行任务","Task run requested","Exécution demandée"));
            }));
            options.Add(Option("clock",enabled ? L.T("暂停","Pause","Suspendre") : L.T("恢复","Resume","Reprendre"),delegate {
                if(!enabled && !canRun()) return;
                var trigger=J.Get(s,"trigger");
                if(!enabled && J.S(trigger,"type")=="once" && ScheduleNext(trigger,s,DateTimeOffset.UtcNow.ToUnixTimeMilliseconds())==0) {
                    Notify(L.T("此单次任务已过期或已执行，请编辑任务并选择将来的时间。",
                        "This one-time task has expired or already ran. Edit it to set a future time.",
                        "Cette tâche ponctuelle a expiré ou a déjà été exécutée. Modifiez-la pour choisir une date future."));
                    return;
                }
                string question=enabled ? L.F("暂停「{0}」的后续运行？","Pause future runs of “{0}”?","Suspendre les prochaines exécutions de « {0} » ?",name)
                    : L.F("恢复「{0}」的计划运行？","Resume scheduled runs of “{0}”?","Reprendre les exécutions planifiées de « {0} » ?",name)+"\n\n"+ScheduleSummary(s,true);
                if(Confirm(question)) SendSchedule(pane,"PATCH",path,new { enabled=!enabled },enabled ? L.T("任务已暂停","Task paused","Tâche suspendue") : L.T("任务已恢复","Task resumed","Tâche réactivée"));
            }));
            var last=Find("sessions",J.S(s,"lastSessionId"));
            if(last!=null) options.Add(Option("chat",L.T("打开上次会话","Open last session","Ouvrir la dernière session"),delegate { CloseDialog(); Run(()=>OpenSession(last)); }));
            options.Add(Divider());
            options.Add(Option("trash",L.T("删除任务","Delete task","Supprimer la tâche"),delegate {
                if(Confirm(L.F("永久删除计划任务「{0}」？","Permanently delete the scheduled task “{0}”?","Supprimer définitivement la tâche planifiée « {0} » ?",name)))
                    SendSchedule(pane,"DELETE",path,null,L.T("任务已删除","Task deleted","Tâche supprimée"));
            }));
            Menu(entry,265,options.ToArray());
        }
        void SendSchedule(StackPanel pane,string method,string path,object payload,string success) {
            if(!pane.IsEnabled) return;
            pane.IsEnabled=false;
            Run(async delegate {
                try {
                    var saved=await api.Send(method,path,payload);
                    if(Id(saved)!="") Put("schedules",saved);
                    // A failed refresh must not leave a successfully submitted creation form ready to resubmit.
                    try { await RefreshState(); }
                    finally { if(pane.IsLoaded) Schedules(); }
                    Notify(success);
                } catch(ApiException ex) {
                    if(ex.Status==404 && pane.IsLoaded) ScheduleMissing();
                    else if(ex.Status==409) Notify(L.T("任务正在运行。","The task is already running.","La tâche est déjà en cours."));
                    else throw;
                } finally { pane.IsEnabled=true; }
            });
        }

        static ComboBox ScheduleSelect(IEnumerable<string> labels,int selected) {
            var picker=SettingsPanel.SchedulePicker();
            picker.ItemsSource=labels.ToArray(); picker.SelectedIndex=selected;
            picker.ToolTip=picker.SelectedItem;
            picker.SelectionChanged+=delegate { picker.ToolTip=picker.SelectedItem; };
            return picker;
        }
        static StackPanel ScheduleField(string label,FrameworkElement input) {
            var field=new StackPanel(); AutomationProperties.SetName(input,label);
            var caption=U.Text(label,13,"#C7C7C3"); caption.TextWrapping=TextWrapping.Wrap;
            field.Children.Add(U.Space(caption,2,9,2,5)); field.Children.Add(input); return field;
        }
        static Grid ScheduleRow(FrameworkElement first,FrameworkElement second) {
            var row=U.Grid("* 14 *"); U.Add(row,first); U.Add(row,second,2); return row;
        }
        void ScheduleError(Control field,string error) {
            field.Focus(); field.BringIntoView();
            var text=field as TextBox; if(text!=null) text.SelectAll();
            Notify(error);
        }

        // As in the service, the previous run anchors an interval. Use calendar
        // days rather than 24-hour steps for recurrences across a DST boundary.
        static long ScheduleStamp(DateTime local) {
            var zone=TimeZoneInfo.Local;
            var offset=zone.IsAmbiguousTime(local) ? zone.GetAmbiguousTimeOffsets(local).Max() : zone.GetUtcOffset(local);
            return new DateTimeOffset(local,offset).ToUnixTimeMilliseconds();
        }
        static long ScheduleNext(object trigger,object saved,long now) {
            long previous=J.N(saved,"lastRunAt");
            string type=J.S(trigger,"type");
            if(type=="interval") {
                long step=J.N(trigger,"minutes")*60000;
                return previous>0 && previous+step>now ? previous+step : now+step;
            }
            if(type=="once") {
                long at=J.N(trigger,"at"); var old=J.Get(saved,"trigger");
                bool consumed=previous>0 && J.S(old,"type")=="once" && J.N(old,"at")==at;
                return !consumed && at>now ? at : 0;
            }
            var today=DateTimeOffset.FromUnixTimeMilliseconds(now).LocalDateTime.Date;
            var wall=DateTime.SpecifyKind(today,DateTimeKind.Unspecified).Add(TimeSpan.ParseExact(J.S(trigger,"time"),@"hh\:mm",CultureInfo.InvariantCulture));
            for(int i=0;i<=7;i++) {
                DateTime candidate=wall.AddDays(i);
                if(type=="weekly" && !J.A(trigger,"days").Contains((int)candidate.DayOfWeek)) continue;
                long at=ScheduleStamp(candidate); if(at>now) return at;
            }
            return 0;
        }
        sealed class ScheduleTiming {
            readonly object saved;
            readonly ComboBox type,unit;
            readonly TextBox every,time,once;
            readonly CheckBox[] weekdays=new CheckBox[7];
            readonly FrameworkElement intervalField,timeField,onceField,dayField;
            readonly TextBlock preview=Paragraph("");
            readonly string zone;
            readonly long originalAt;
            internal readonly StackPanel Panel=new StackPanel();

            internal ScheduleTiming(object existing,string timeZone) {
                saved=existing; zone=timeZone;
                var trigger=J.Get(existing,"trigger"); string initial=J.S(trigger,"type","daily");
                type=ScheduleSelect(ScheduleTypes.Select(ScheduleType),Array.IndexOf(ScheduleTypes,initial));
                long minutes=J.N(trigger,"minutes",60); bool hours=initial=="interval" && minutes>0 && minutes%60==0;
                every=U.Input((hours ? minutes/60 : minutes).ToString(CultureInfo.InvariantCulture));
                unit=ScheduleSelect(new[]{L.T("分钟","Minutes","Minutes"),L.T("小时","Hours","Heures")},hours ? 1 : 0);
                string intervalLabel=L.T("每隔","Every","Toutes les");
                AutomationProperties.SetName(every,intervalLabel);
                AutomationProperties.SetName(unit,L.T("间隔单位","Interval unit","Unité de l’intervalle"));
                intervalField=ScheduleField(intervalLabel,ScheduleRow(every,unit));
                string hhmm=J.S(trigger,"time","09:00");
                time=U.Input(hhmm.Length==4 ? "0"+hhmm : hhmm);
                timeField=ScheduleField(L.T("运行时间（HH:mm）","Time (HH:mm)","Heure (HH:mm)"),time);
                originalAt=initial=="once" ? J.N(trigger,"at") : 0;
                once=U.Input(initial=="once" ? ScheduleDate(originalAt) : DateTime.Today.AddDays(1).AddHours(9).ToString(ScheduleDateFormat,CultureInfo.InvariantCulture));
                onceField=ScheduleField(L.T("日期和时间（yyyy-MM-dd HH:mm）","Date and time (YYYY-MM-DD HH:mm)","Date et heure (AAAA-MM-JJ HH:mm)"),once);
                var inputs=U.Grid(); U.Add(inputs,intervalField); U.Add(inputs,timeField); U.Add(inputs,onceField);
                Panel.Children.Add(ScheduleRow(ScheduleField(L.T("触发类型","Trigger","Déclencheur"),type),inputs));
                var days=new WrapPanel();
                foreach(int day in ScheduleWeek()) {
                    bool on=initial=="weekly" ? J.A(trigger,"days").Contains(day) : (int)DateTime.Today.DayOfWeek==day;
                    string label=ScheduleDay(day);
                    var check=new CheckBox { Content=U.Text(label,12.5), IsChecked=on, ToolTip=CultureInfo.GetCultureInfo(L.Locale).DateTimeFormat.GetDayName((DayOfWeek)day) }; Motion.Switch(check);
                    AutomationProperties.SetName(check,(string)check.ToolTip); weekdays[day]=check;
                    days.Children.Add(U.Space(check,2,2,12,2)); check.Click+=delegate { Update(); };
                }
                dayField=ScheduleField(L.T("每周运行日（可多选）","Days of the week (select one or more)","Jours de la semaine (plusieurs choix possibles)"),days);
                Panel.Children.Add(dayField); Panel.Children.Add(U.Space(preview,2,6,2,6));
                type.SelectionChanged+=delegate { Update(); }; unit.SelectionChanged+=delegate { Update(); };
                every.TextChanged+=delegate { Update(); }; time.TextChanged+=delegate { Update(); }; once.TextChanged+=delegate { Update(); };
                Update();
            }
            internal Map Read(long now,out Control invalid,out string error) {
                invalid=type; error="";
                if(type.SelectedIndex<0) { error=L.T("请选择触发类型。","Choose a trigger.","Choisissez un déclencheur."); return null; }
                string kind=ScheduleTypes[type.SelectedIndex];
                var result=new Map { {"type",kind} };
                if(kind=="interval") {
                    invalid=every; int amount, factor=unit.SelectedIndex==1 ? 60 : 1;
                    int limit=31*24*60/factor;
                    if(!Int32.TryParse(every.Text.Trim(),NumberStyles.None,CultureInfo.InvariantCulture,out amount) || amount<1 || amount>limit) {
                        error=L.F("间隔必须为 1 到 {0} 之间的整数。","Enter a whole number from 1 to {0}.","Saisissez un nombre entier compris entre 1 et {0}.",limit); return null;
                    }
                    result["minutes"]=amount*factor;
                } else if(kind=="once") {
                    invalid=once; string input=once.Text.Trim(); DateTime date;
                    // Retain the exact instant, including seconds and the DST offset, when editing other fields.
                    if(originalAt>0 && input!="" && input==ScheduleDate(originalAt)) result["at"]=originalAt;
                    else {
                        if(!DateTime.TryParseExact(input,ScheduleDateFormat,CultureInfo.InvariantCulture,DateTimeStyles.None,out date)
                            || TimeZoneInfo.Local.IsInvalidTime(date) || date.Date==DateTime.MaxValue.Date) {
                            error=L.T("请输入有效的本地日期和时间，格式为 yyyy-MM-dd HH:mm。","Enter a valid local date and time in YYYY-MM-DD HH:mm format.","Saisissez une date et une heure locales valides au format AAAA-MM-JJ HH:mm."); return null;
                        }
                        long at=date.Date<DateTime.Today ? 0 : ScheduleStamp(date);
                        if(at<=now) {
                            error=L.T("单次任务的时间必须在将来。","Choose a future date and time for a one-time task.","Choisissez une date et une heure futures pour une tâche ponctuelle."); return null;
                        }
                        result["at"]=at;
                    }
                } else {
                    invalid=time; string text=time.Text.Trim(); DateTime parsed;
                    if(!DateTime.TryParseExact(text,"HH:mm",CultureInfo.InvariantCulture,DateTimeStyles.None,out parsed)) {
                        error=L.T("请输入有效的 24 小时时间（HH:mm）。","Enter a valid 24-hour time (HH:mm).","Saisissez une heure valide au format 24 heures (HH:mm)."); return null;
                    }
                    result["time"]=parsed.ToString("HH:mm",CultureInfo.InvariantCulture);
                    if(kind=="weekly") {
                        var selected=Enumerable.Range(0,7).Where(d=>weekdays[d].IsChecked==true).Cast<object>().ToArray();
                        if(selected.Length==0) {
                            invalid=weekdays[ScheduleWeek().First()]; error=L.T("请至少选择一天。","Choose at least one day.","Choisissez au moins un jour."); return null;
                        }
                        result["days"]=selected;
                    }
                }
                return result;
            }
            void Update() {
                string kind=type.SelectedIndex<0 ? "" : ScheduleTypes[type.SelectedIndex];
                U.Visible(intervalField,kind=="interval"); U.Visible(timeField,kind=="daily" || kind=="weekly");
                U.Visible(dayField,kind=="weekly"); U.Visible(onceField,kind=="once");
                long now=DateTimeOffset.UtcNow.ToUnixTimeMilliseconds(); Control invalid; string error;
                var trigger=Read(now,out invalid,out error);
                preview.Foreground=U.Brush(trigger==null ? "#EEA189" : "#ADADA9");
                if(trigger==null) { preview.Text=error; return; }
                long next=ScheduleNext(trigger,saved,now);
                preview.Text=next==0 ? L.T("此计划没有后续运行时间。","No further runs are scheduled.","Aucune autre exécution n’est prévue.")
                    : L.F("启用后预计下次运行：{0} · {1}","Next run if enabled: {0} · {1}","Prochaine exécution si activée : {0} · {1}",ScheduleDate(next),zone);
            }
        }

        void EditSchedule(string id) {
            var saved=Find("schedules",id);
            if(id!=null && saved==null) { ScheduleMissing(); return; }
            var projects=Projects.ToList();
            if(projects.Count==0) {
                CloseDialog(); Notify(L.T("请先打开任务要使用的工作区。","Open a workspace for the task first.","Ouvrez d’abord un espace de travail pour la tâche."));
                PickFolder(); return;
            }
            bool editing=saved!=null;
            string title=editing ? L.T("编辑计划任务","Edit scheduled task","Modifier la tâche planifiée") : L.T("新建计划任务","New scheduled task","Nouvelle tâche planifiée");
            var pane=Dialog(title,680); SettingsPanel.StyleScheduleForm(pane);
            var name=U.Input(J.S(saved,"name")); name.MaxLength=120;
            name.ToolTip=L.T("留空时使用任务内容的第一行。","Leave blank to use the first line of the prompt.","Si le nom est vide, la première ligne de la consigne sera utilisée.");
            string wsId=editing ? J.S(saved,"workspaceId") : Id(ParentWorkspace);
            int wsIndex=projects.FindIndex(w=>Id(w)==wsId);
            if(wsIndex<0) {
                // Never silently redirect an existing task to a different project.
                if(editing) projects.Insert(0,null);
                wsIndex=0;
            }
            var workspaceBox=ScheduleSelect(projects.Select(w=>w==null ? L.T("请选择工作区","Choose a workspace","Choisissez un espace de travail") : ScheduleWorkspace(w)),wsIndex);
            pane.Children.Add(ScheduleRow(ScheduleField(L.T("任务名称（可选）","Task name (optional)","Nom de la tâche (facultatif)"),name),
                ScheduleField(L.T("工作区","Workspace","Espace de travail"),workspaceBox)));
            var prompt=U.Input(J.S(saved,"prompt")); prompt.TextWrapping=TextWrapping.Wrap; prompt.AcceptsReturn=true;
            prompt.VerticalContentAlignment=VerticalAlignment.Top; prompt.Height=100; prompt.VerticalScrollBarVisibility=ScrollBarVisibility.Auto;
            pane.Children.Add(ScheduleField(L.T("任务内容 · 每次运行都会以此消息新建会话","Prompt · Each run starts a new session with this message","Consigne · Chaque exécution ouvre une nouvelle session avec ce message"),prompt));

            // The first choice follows the service default. Keep a saved, unavailable
            // reference separate from it, so an unrelated edit cannot replace the model.
            var models=Models.ToList(); var oldRef=J.Get(saved,"model"); string oldEffort=J.S(saved,"effort");
            var labels=new List<string> { ScheduleModel(null) };
            labels.AddRange(models.Select(ScheduleModelLabel));
            int modelIndex=oldRef==null ? 0 : models.FindIndex(m=>m.Matches(oldRef))+1;
            if(oldRef!=null && modelIndex==0) { modelIndex=labels.Count; labels.Add(ScheduleModel(oldRef)); }
            var model=ScheduleSelect(labels,modelIndex);
            var effort=SettingsPanel.SchedulePicker(); string[] levels=new[]{""};
            var effortField=ScheduleField(L.T("推理强度","Reasoning effort","Effort de raisonnement"),effort);
            Action<string> fillEfforts=desired=>{
                int index=model.SelectedIndex;
                var choices=new List<string> { "" };
                if(index>0 && index<=models.Count) choices.AddRange(J.A(models[index-1].Info,"efforts").OfType<string>());
                else if(index>models.Count && oldEffort!="") { choices.Add(oldEffort); desired=oldEffort; }
                levels=choices.ToArray(); effort.ItemsSource=levels.Select(ScheduleEffort).ToArray();
                effort.SelectedIndex=Math.Max(0,Array.IndexOf(levels,desired)); U.Visible(effortField,levels.Length>1);
            };
            fillEfforts(oldEffort);
            model.SelectionChanged+=delegate { fillEfforts(effort.SelectedIndex<0 ? "" : levels[effort.SelectedIndex]); };
            var permissions=ScheduleSelect(ScheduleModes.Select(ScheduleMode),Array.IndexOf(ScheduleModes,J.S(saved,"permissionMode","readonly")));
            pane.Children.Add(ScheduleRow(ScheduleField(L.T("模型","Model","Modèle"),model),ScheduleField(L.T("权限","Permissions","Autorisations"),permissions)));
            var notice=Paragraph(""); pane.Children.Add(U.Space(notice,2,6,2,0));
            Action showPermissions=delegate {
                string mode=permissions.SelectedIndex<0 ? "" : ScheduleModes[permissions.SelectedIndex];
                notice.Text=SchedulePermissionNote(mode); notice.Foreground=U.Brush(mode=="full" ? "#EEA189" : "#ADADA9");
            };
            permissions.SelectionChanged+=delegate { showPermissions(); }; showPermissions();
            pane.Children.Add(effortField);
            var timing=new ScheduleTiming(saved,ScheduleZone); pane.Children.Add(timing.Panel);
            string enabledLabel=L.T("启用计划","Enable schedule","Activer la planification");
            var enabled=new CheckBox { IsChecked=J.B(saved,"enabled",true), Content=U.Text(enabledLabel,13), VerticalAlignment=VerticalAlignment.Center }; Motion.Switch(enabled);
            AutomationProperties.SetName(enabled,enabledLabel);
            var actions=U.Grid("* a a"); U.Add(actions,enabled);
            U.Add(actions,U.Space(U.Button(L.T("取消","Cancel","Annuler"),Schedules),8,0,8),1);
            var save=U.Button(editing ? L.T("保存更改","Save changes","Enregistrer") : L.T("创建任务","Create task","Créer la tâche"),null);
            save.Background=U.Brush("#985335"); save.Height=34;
            U.Add(actions,save,2); pane.Children.Add(U.Space(actions,2,8,2,2));

            Action submit=delegate {
                if(!pane.IsEnabled || !pane.IsLoaded) return;
                if(editing && Find("schedules",id)==null) { ScheduleMissing(); return; }
                string project=workspaceBox.SelectedIndex<0 ? "" : Id(projects[workspaceBox.SelectedIndex]);
                if(project=="" || !Projects.Any(w=>Id(w)==project)) {
                    ScheduleError(workspaceBox,L.T("请选择有效的工作区。","Choose an available workspace.","Choisissez un espace de travail disponible.")); return;
                }
                string message=prompt.Text.Trim();
                if(message=="") { ScheduleError(prompt,L.T("请填写任务内容。","Enter a prompt for the task.","Saisissez la consigne de la tâche.")); return; }
                if(permissions.SelectedIndex<0) { ScheduleError(permissions,L.T("请选择权限。","Choose a permission mode.","Choisissez un mode d’autorisation.")); return; }
                Control invalid; string error;
                var trigger=timing.Read(DateTimeOffset.UtcNow.ToUnixTimeMilliseconds(),out invalid,out error);
                if(trigger==null) { ScheduleError(invalid,error); return; }
                string taskName=name.Text.Trim();
                if(taskName=="") {
                    int end=message.IndexOfAny(new[]{'\r','\n'});
                    int length=Math.Min(60,end<0 ? message.Length : end);
                    if(length>0 && Char.IsHighSurrogate(message[length-1])) length--;
                    taskName=message.Substring(0,length).TrimEnd();
                }
                int index=model.SelectedIndex;
                object reference=index<=0 ? null : index>models.Count ? oldRef : models[index-1].Ref;
                var spec=new Map {
                    {"name",taskName}, {"workspaceId",project}, {"prompt",message}, {"model",reference},
                    {"effort",effort.SelectedIndex>0 ? levels[effort.SelectedIndex] : null},
                    {"permissionMode",ScheduleModes[permissions.SelectedIndex]}, {"enabled",enabled.IsChecked==true}, {"trigger",trigger}
                };
                string question=editing ? L.F("保存对「{0}」的更改？","Save changes to “{0}”?","Enregistrer les modifications de « {0} » ?",taskName)
                    : L.F("创建计划任务「{0}」？","Create the scheduled task “{0}”?","Créer la tâche planifiée « {0} » ?",taskName);
                if(!Confirm(question+"\n\n"+ScheduleSummary(spec))) return;
                // A short countdown may have expired while the confirmation was open.
                if(J.S(trigger,"type")=="once" && timing.Read(DateTimeOffset.UtcNow.ToUnixTimeMilliseconds(),out invalid,out error)==null) {
                    ScheduleError(invalid,error); return;
                }
                SendSchedule(pane,editing ? "PATCH" : "POST",editing ? SchedulePath+"/"+J.Q(id) : SchedulePath,spec,
                    editing ? L.T("更改已保存","Changes saved","Modifications enregistrées") : L.T("计划任务已创建","Scheduled task created","Tâche planifiée créée"));
            };
            save.Click+=delegate { submit(); };
            pane.PreviewKeyDown+=(s,e)=>{ if(e.Key==Key.Enter && Keyboard.Modifiers==ModifierKeys.Control) { e.Handled=true; if(!e.IsRepeat) submit(); } };
            name.Focus();
        }
    }
}
