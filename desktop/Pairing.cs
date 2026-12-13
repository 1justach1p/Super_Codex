using System;
using System.IO;
using System.Linq;
using System.Threading.Tasks;
using System.Windows;
using System.Windows.Controls;
using System.Windows.Input;

namespace SuperCodex {
    internal sealed partial class MainWindow {
        // The service can be launched with --require-auth even on loopback. Pair
        // through the ordinary endpoint; the device cookie stays in this Api only.
        Task<object> PairDesktop() {
            var result=new TaskCompletionSource<object>();
            var pane=new StackPanel { Width=364,VerticalAlignment=VerticalAlignment.Center,HorizontalAlignment=HorizontalAlignment.Center };
            pane.Children.Add(U.Mark(34));
            var title=U.Text(L.T("连接本地服务","Connect to the local service","Connexion au service local"),23,"#EEEDEA",true);
            title.TextWrapping=TextWrapping.Wrap; pane.Children.Add(U.Space(title,0,24,0,10));
            pane.Children.Add(Paragraph(L.T("该服务要求配对。请输入服务启动时显示的六位配对码。",
                "Pairing is required. Enter the six-digit code shown when the service started.",
                "Un jumelage est requis. Saisissez le code à six chiffres affiché au démarrage du service.")));
            var code=U.Input(); code.MaxLength=6; code.FontSize=20; code.HorizontalContentAlignment=HorizontalAlignment.Center;
            System.Windows.Automation.AutomationProperties.SetName(code,L.T("配对码","Pairing code","Code de jumelage"));
            var button=U.Button(L.T("连接","Connect","Se connecter"),null); button.Background=U.Brush("#985335"); button.Height=36;
            var warning=Paragraph(""); warning.Foreground=U.Brush("#EEA189");
            pane.Children.Add(code); pane.Children.Add(U.Space(button,0,12)); pane.Children.Add(warning);
            pane.Children.Add(Paragraph(L.F("若由本窗口启动服务，请查看 {0}","If this window started the service, check {0}",
                "Si le service a été lancé depuis cette fenêtre, consultez {0}",Path.Combine(home,"logs","server.log"))));
            button.Click+=async delegate {
                if(!button.IsEnabled || result.Task.IsCompleted) return;
                string value=code.Text.Trim();
                if(value.Length!=6 || value.Any(c=>c<'0' || c>'9')) {
                    warning.Text=L.T("请输入六位数字配对码。","Enter a six-digit pairing code.","Saisissez un code de jumelage à six chiffres.");
                    Motion.Shake(code); code.Focus(); code.SelectAll(); return;
                }
                button.IsEnabled=false; warning.Text="";
                try {
                    await api.Send("POST","/api/auth/pair",new { code=value,name="Super Codex · Windows" });
                    code.Clear(); result.TrySetResult(await api.Get("/api/bootstrap"));
                } catch(Exception ex) {
                    var error=ex as ApiException;
                    if(error!=null && error.Code=="BAD_CODE") warning.Text=L.T("配对码无效或已过期。","The pairing code is invalid or has expired.","Le code de jumelage est incorrect ou a expiré.");
                    else if(error!=null && error.Code=="RATE_LIMITED") warning.Text=L.T("尝试次数过多，请几分钟后重试。","Too many attempts. Try again in a few minutes.","Trop de tentatives. Réessayez dans quelques minutes.");
                    else warning.Text=ex.Message;
                    Motion.Shake(code); button.IsEnabled=true; code.Focus(); code.SelectAll();
                }
            };
            code.KeyDown+=(s,e)=>{ if(e.Key==Key.Enter && button.IsEnabled) { e.Handled=true; button.RaiseEvent(new RoutedEventArgs(Button.ClickEvent)); } };
            loading.Child=pane; Motion.In(pane,Motion.Rise); code.Focus(); return result.Task;
        }
        void Remote() {
            var pane=Dialog(L.T("远程访问","Remote access","Accès à distance"),515);
            var note=Paragraph(L.T("正在读取本地服务状态…","Checking local service status…","Vérification de l’état du service local…")); pane.Children.Add(note);
            Run(async delegate {
                object info=await api.Get("/api/remote");
                if(!pane.IsLoaded) return;
                bool enabled=J.B(info,"enabled"), pinned=J.B(info,"pinned"); int shown=pane.Children.Count;
                note.Text=enabled ? L.T("局域网访问已开启。只向可信设备提供配对码。","Local network access is on. Only share the pairing code with trusted devices.","L’accès au réseau local est activé. Ne communiquez le code de jumelage qu’aux appareils de confiance.")
                    : L.T("局域网访问已关闭。","Local network access is off.","L’accès au réseau local est désactivé.");
                if(pinned) note.Text+="\n"+L.T("当前监听地址由启动参数指定。","Startup options set the listening address.","L’adresse d’écoute est définie par les options de démarrage.");
                if(enabled) {
                    foreach(string url in J.A(info,"urls").OfType<string>()) pane.Children.Add(Listing("laptop",url,L.T("复制地址","Copy address","Copier l’adresse"),()=>Copy(url)));
                    if(J.S(info,"pairingCode")!="") {
                        var code=U.Text(J.S(info,"pairingCode"),26,"#E7AD91",true);
                        pane.Children.Add(U.Space(code,6,8,6,5));
                        pane.Children.Add(Paragraph(L.T("配对码只能使用一次。过期后请重新打开本页获取新码。","This pairing code is for one use only. Reopen this page for a new code when it expires.","Ce code de jumelage est à usage unique. Une fois le code expiré, rouvrez cette page pour en obtenir un autre.")));
                    }
                    pane.Children.Add(Paragraph(L.F("移动端使用独立网页界面，首次使用前请先运行 {0}。","Mobile devices use a separate web interface. Run {0} before using it for the first time.","Les appareils mobiles utilisent une interface web distincte. Exécutez {0} avant la première utilisation.","npm run build:web")));
                }
                if(!pinned && J.B(state,"local")) {
                    pane.Children.Add(Listing("settings",enabled ? L.T("关闭局域网访问","Turn off local network access","Désactiver l’accès au réseau local") : L.T("开启局域网访问","Turn on local network access","Activer l’accès au réseau local"),"",delegate {
                        if(!enabled && !Confirm(L.T("允许同一局域网内的设备发起配对？配对后的设备可以查看会话及操作项目，请只在可信网络中开启。",
                            "Allow devices on the same local network to request pairing? Paired devices can view sessions and modify projects. Only enable this on a trusted network.",
                            "Autoriser les appareils du même réseau local à demander un jumelage ? Les appareils jumelés peuvent consulter les sessions et modifier les projets. N’activez cette option que sur un réseau de confiance."))) return;
                        Run(async delegate {
                            await api.Send("PATCH","/api/settings",new { lan=new { enabled=!enabled } });
                            if(pane.IsLoaded) { CloseDialog(); Notify(L.T("监听设置已更新","Listening settings updated","Paramètres d’écoute mis à jour")); }
                        });
                    }));
                }
                foreach(var d in J.A(info,"devices")) {
                    if(J.B(d,"current")) continue;
                    string device=NameOf(d,L.T("已配对设备","Paired device","Appareil jumelé"));
                    pane.Children.Add(Listing("laptop",device,L.T("撤销","Revoke","Révoquer"),delegate {
                        if(!Confirm(L.F("确定撤销「{0}」的访问权限？","Revoke access for “{0}”?","Révoquer l’accès de « {0} » ?",device))) return;
                        Run(async delegate { await api.Send("DELETE","/api/remote/devices/"+J.Q(Id(d))); if(pane.IsLoaded) Remote(); });
                    }));
                }
                Cascade(pane,shown,true);
            });
        }
    }
}
