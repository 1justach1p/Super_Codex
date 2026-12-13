using System;
using System.Windows;
using System.Windows.Controls;
using System.Windows.Automation;

namespace SuperCodex {
    internal sealed partial class MainWindow {
        string ribbonKey;
        void RenderRibbon() {
            var goal=J.Get(thread,"goal");
            string key=J.Json(new object[]{ThreadId,L.Locale,U.InterfaceSize,J.S(thread,"status"),Plan,Fast,J.Get(thread,"queued"),goal});
            if(key==ribbonKey) return;
            ribbonKey=key;
            // The strip opens and closes in height; what it showed stays until it has closed.
            if(goal==null && !Busy && !Plan && !Fast && J.A(thread,"queued").Length==0) { ribbonSlot.Set(false,true,delegate { ribbon.Children.Clear(); }); return; }
            ribbon.Children.Clear();
            if (goal!=null) {
                var g=U.Grid("a * a"); var status=J.S(goal,"status");
                var dot=U.Icon("meter",14,status=="active"?"#D98B6D":"#A3A29F"); if(status=="active" && Busy) Motion.Breathe(dot,.45,1,1600);
                U.Add(g,U.Space(dot,0,0,7));
                U.Add(g,U.Label(GoalStatus(status)+"   ·   "+J.S(goal,"objective"),13.1,"#D2D1CD"),1);
                var hint=TokenLabel(J.N(goal,"tokensUsed")); if(J.N(goal,"tokenBudget")>0) hint+=" / "+TokenLabel(J.N(goal,"tokenBudget"));
                U.Add(g,U.Row(U.Text(hint+" tokens",12,"#A4A4A1"),U.Space(U.Icon("down",13),6)),2);
                var button=U.Button(null,OpenGoal,J.S(goal,"objective")); button.HorizontalContentAlignment=HorizontalAlignment.Stretch; button.Content=g;
                button.Background=U.Brush("#252525"); ribbon.Children.Add(U.Space(button,0,2,0,7));
            }
            if (Busy || Plan || Fast) {
                var flags=new WrapPanel { Margin=new Thickness(6,2,0,8) };
                if (Busy) {
                    bool waiting=J.S(thread,"status")=="waiting";
                    if (!waiting) flags.Children.Add(Motion.QuietDots());
                    var doing=U.Text(waiting?L.T("等待确认","Waiting for approval","En attente d’autorisation"):L.T("正在处理…","Working…","En cours…"),13,waiting?"#E1A364":"#C9C6BF");
                    if(!waiting) Motion.Shimmer(doing,true);
                    flags.Children.Add(U.Space(doing,7,0,12));
                }
                if (Plan) flags.Children.Add(U.Space(U.Text(L.T("计划模式  ·  Shift + Tab 退出","Plan mode  ·  Shift+Tab to exit","Mode plan  ·  Maj+Tab pour quitter"),12.5,"#9BB9E9"),0,0,8));
                if (Fast) flags.Children.Add(U.Text(L.T("快速模式","Fast mode","Mode rapide"),12.5,"#DAB280"));
                ribbon.Children.Add(flags);
            }
            var queued=J.A(thread,"queued");
            if(queued.Length>0) {
                var pending=new StackPanel();
                foreach(var q in queued) {
                    var row=U.Grid("* a a"); string path=ThreadUrl+"/queued/"+J.Q(Id(q));
                    U.Add(row,U.Label(L.T("排队中   ","Queued   ","En attente   ")+J.S(q,"text"),13,"#ADADAA"));
                    U.Add(row,U.Button(L.T("立即发送","Send now","Envoyer maintenant"),()=>Run(()=>api.Send("POST",path+"/send",new{}))),1);
                    U.Add(row,U.Tool("close",L.T("移除","Remove","Retirer"),()=>Run(()=>api.Send("DELETE",path))),2);
                    pending.Children.Add(row);
                }
                var scroll=U.Scroll(pending); scroll.MaxHeight=96; ribbon.Children.Add(scroll);
            }
            ribbonSlot.Set(true);
        }
        static string GoalStatus(string status) {
            switch(status) {
                case "complete": return L.T("目标已完成","Goal complete","Objectif atteint");
                case "paused": return L.T("已暂停","Paused","En pause");
                case "blocked": return L.T("受阻","Blocked","Bloqué");
                case "budgetLimited": return L.T("已达到预算","Budget reached","Budget atteint");
                case "usageLimited": return L.T("达到用量上限","Usage limit reached","Quota atteint");
                default: return L.T("持续目标","Goal","Objectif");
            }
        }
        void OpenGoal() {
            object goal=J.Get(thread,"goal"); if(goal==null) return;
            string status=J.S(goal,"status"),objective=J.S(goal,"objective"),url=ThreadUrl,id=ThreadId;
            var pane=Dialog(GoalStatus(status),430); pane.Children.Add(Paragraph(objective));
            pane.Children.Add(Paragraph(L.F("{0} 秒 · {1} tokens","{0} s · {1} tokens","{0} s · {1} jetons",J.N(goal,"timeUsedSeconds"),TokenLabel(J.N(goal,"tokensUsed")))));
            Action<string> issue=command=>{
                CloseDialog(); if(id==ThreadId) Run(()=>api.Send("POST",url+"/messages",new { text="/goal "+command }));
            };
            var row=new WrapPanel();
            if(status=="active") row.Children.Add(U.Button(L.T("暂停","Pause","Suspendre"),()=>issue("pause")));
            if(status=="paused" || status=="blocked" || status=="usageLimited") row.Children.Add(U.Button(L.T("继续","Resume","Reprendre"),()=>issue("resume")));
            row.Children.Add(U.Button(L.T("编辑目标","Edit goal","Modifier l’objectif"),()=>Prompt(L.T("编辑目标","Edit goal","Modifier l’objectif"),objective,text=>Run(()=>api.Send("POST",url+"/goal",new { objective=text })))));
            row.Children.Add(U.Button(L.T("清除目标","Clear goal","Effacer l’objectif"),delegate { if(Confirm(L.T("清除当前目标？","Clear this goal?","Effacer cet objectif ?"))) issue("clear"); }));
            pane.Children.Add(row);
        }
    }
}
