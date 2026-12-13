using System;
using System.Collections.Generic;
using System.Linq;
using System.Text.RegularExpressions;
using System.Threading.Tasks;
using System.Windows;
using System.Windows.Automation;
using System.Windows.Controls;
using System.Windows.Controls.Primitives;
using System.Windows.Input;
using System.Windows.Markup;
using Map = System.Collections.Generic.Dictionary<string, object>;

namespace SuperCodex {
    internal sealed partial class SettingsPanel : Grid {
        const string Ink = "#E8E8E6", Muted = "#A4A4A1", Accent = "#D98B6D", Line = "#3D3D3D";
        const string Surface = "#252525", Good = "#91C7A5", Bad = "#F1A499", Dim = "#898987";
        const string Bootstrap = "/api/bootstrap", SettingsPath = "/api/settings";
        enum Section { General, Models, Accounts, Cli, Mcp }
        static readonly string[] Icons = { "settings", "box", "link", "terminal", "code" };
        // Resolve captions when building the page, never when initializing the type.
        static string SectionTitle(Section target, bool brief = false) {
            switch (target) {
                case Section.General: return brief ? L.T("通用设置", "General", "Général") : L.T("通用设置", "General settings", "Paramètres généraux");
                case Section.Models: return L.T("模型服务", "Providers", "Fournisseurs");
                case Section.Accounts: return brief ? L.T("官方账号", "Accounts", "Comptes") : L.T("官方账号", "Official accounts", "Comptes officiels");
                case Section.Cli: return brief ? L.T("本机 CLI", "Local CLI", "CLI locale") : L.T("本机 CLI", "Local CLI clients", "Clients CLI locaux");
                case Section.Mcp: return brief ? L.T("MCP 服务", "MCP", "MCP") : L.T("MCP 服务", "MCP servers", "Serveurs MCP");
                default: throw new ArgumentOutOfRangeException("target");
            }
        }
        readonly Api api;
        readonly Action close, changed;
        readonly Action<string> notify;
        readonly Border rail = new Border(), footer = new Border(), message = new Border();
        readonly Reveal messageSlot;
        // One mark under the section that is open; it travels when another is chosen.
        readonly Border tabMark = new Border { CornerRadius = new CornerRadius(8), Background = U.Brush("#36312F"), Width = 0, Height = 0,
            HorizontalAlignment = HorizontalAlignment.Left, VerticalAlignment = VerticalAlignment.Top, IsHitTestVisible = false };
        readonly System.Windows.Media.TranslateTransform tabAt = new System.Windows.Media.TranslateTransform();
        Rect tabRect;
        int tabMoved;
        bool tabPlaced;
        // The page on screen: a move to another page is animated, the same page drawn again is not.
        string pageSaid;
        int pageDepth, runs;
        bool arriving;
        static readonly object List = new object();
        readonly StackPanel body = new StackPanel { MaxWidth = 850 };
        readonly ScrollViewer scroll;
        readonly Grid main = new Grid();
        readonly ColumnDefinition side = new ColumnDefinition();
        readonly RowDefinition top = new RowDefinition();
        readonly List<Button> tabs = new List<Button>();
        object state;
        object Prefs { get { return J.Get(state, "settings"); } }
        object[] Providers { get { return J.A(state, "providers"); } }
        Section section;
        Action back, submit;
        Border dialog;
        FrameworkElement dialogCard;
        TextBlock progressText;
        bool compact, dirty, tracking, busy, committing, disposed;
        int version;
        // Each page owns its asynchronous work. Advancing version also retires any polls.
        Action leaving;

        internal SettingsPanel(Api api, object state, Action close, Action changed, Action<string> notify) {
            this.api = api; this.state = state; this.close = close; this.changed = changed; this.notify = notify;
            Background = U.Brush("#191919"); UseLayoutRounding = true; ClipToBounds = true;
            Focusable = true;
            KeyboardNavigation.SetTabNavigation(this, KeyboardNavigationMode.Cycle);
            Loaded += delegate { if (!IsKeyboardFocusWithin) Focus(); };
            Resources.MergedDictionaries.Add((ResourceDictionary)XamlReader.Parse(U.ThemeMarkup(FormStyles)));
            ColumnDefinitions.Add(side); ColumnDefinitions.Add(new ColumnDefinition());
            RowDefinitions.Add(top); RowDefinitions.Add(new RowDefinition());
            Children.Add(rail); Children.Add(main); SetColumn(main, 1); SetRow(main, 1);
            main.RowDefinitions.Add(new RowDefinition());
            main.RowDefinitions.Add(new RowDefinition { Height = GridLength.Auto });
            main.RowDefinitions.Add(new RowDefinition { Height = GridLength.Auto });
            scroll = Scroll(body); main.Children.Add(scroll);
            messageSlot = new Reveal(message, false); tabMark.RenderTransform = tabAt;
            SetRow(messageSlot, 1); main.Children.Add(messageSlot); SetRow(footer, 2); main.Children.Add(footer);
            rail.Background = U.Brush("#1E1E1E"); rail.BorderBrush = U.Brush("#30302F");
            footer.BorderBrush = U.Brush(Line); footer.BorderThickness = new Thickness(0, 1, 0, 0);
            LayoutFor(1024);
            SizeChanged += delegate { LayoutFor(ActualWidth); };
            AddHandler(TextBoxBase.TextChangedEvent, new TextChangedEventHandler(Edited));
            AddHandler(PasswordBox.PasswordChangedEvent, new RoutedEventHandler(Edited));
            AddHandler(Selector.SelectionChangedEvent, new SelectionChangedEventHandler(Edited));
            AddHandler(ButtonBase.ClickEvent, new RoutedEventHandler(delegate(object s, RoutedEventArgs e) {
                if (e.OriginalSource is CheckBox) Edited(s, e);
            }));
            PreviewKeyDown += delegate(object s, KeyEventArgs e) {
                if (e.Key == Key.Escape) {
                    var select = Keyboard.FocusedElement as ComboBox;
                    if (select != null && select.IsDropDownOpen) return;
                    e.Handled = true;
                    if (dialog != null) Dismiss(); else Leave(back ?? Exit);
                } else if (e.Key == Key.S && Keyboard.Modifiers == ModifierKeys.Control && submit != null && !busy && dialog == null) {
                    e.Handled = true; submit();
                }
            };
            Unloaded += delegate { if (!disposed) Retire(); };
            Go(Section.Models);
        }

        internal void OpenMcp() { Go(Section.Mcp); }
        internal void OpenGeneral() { Go(Section.General); }
        internal bool CanRefresh { get { return !dirty && !committing && !busy && dialog == null; } }
        internal string PageKey { get { return section.ToString(); } }
        internal void OpenPage(string page) {
            Section target;
            if (!Enum.TryParse(page, true, out target) || !Enum.IsDefined(typeof(Section), target)) target = Section.Models;
            Go(target);
        }
        internal bool CanCloseWindow() {
            if (committing) { Note(L.T("正在保存，请稍后再退出。", "Please wait for saving to finish before quitting.", "Attendez la fin de l’enregistrement avant de quitter."), Accent); return false; }
            if (!dirty) return true;
            string warning = L.T("设置中还有未保存的更改。要放弃更改并退出吗？",
                "You have unsaved settings. Discard your changes and quit?",
                "Certains paramètres n’ont pas été enregistrés. Abandonner les modifications et quitter ?");
            var owner = Window.GetWindow(this);
            var result = owner == null
                ? MessageBox.Show(warning, "Super Codex", MessageBoxButton.YesNo, MessageBoxImage.Warning, MessageBoxResult.No)
                : MessageBox.Show(owner, warning, "Super Codex", MessageBoxButton.YesNo, MessageBoxImage.Warning, MessageBoxResult.No);
            return result == MessageBoxResult.Yes;
        }

        void Edited(object sender, RoutedEventArgs e) {
            var field = e.OriginalSource as FrameworkElement;
            if (tracking && field != null && field.Tag as string != "filter" && body.IsAncestorOf(field)) MarkDirty();
        }
        void MarkDirty() { if (tracking) dirty = true; }
        void Retire() { disposed = true; version++; Cleanup(); }
        void Exit() { Retire(); close(); }
        void Cleanup() { var action = leaving; leaving = null; if (action != null) action(); }
        bool Current(int page) { return !disposed && page == version; }
        void Leave(Action action) {
            if (committing || disposed) return;
            if (dirty) Confirm(L.T("放弃未保存的更改？", "Discard unsaved changes?", "Abandonner les modifications ?"),
                L.T("离开后，本页尚未保存的内容将会丢失。", "If you leave this page, you’ll lose your unsaved changes.", "Si vous quittez cette page, les modifications non enregistrées seront perdues."),
                L.T("放弃更改", "Discard", "Abandonner"), action);
            else action();
        }
        void Go(Section target) {
            if (Prefs == null && target != Section.Mcp) {
                Begin(target, SectionTitle(target), "", null, Btn(L.T("重试", "Retry", "Réessayer"), Refresh, "refresh"));
                Refresh(); return;
            }
            switch (target) {
                case Section.Models: ShowModels(); break;
                case Section.Accounts: ShowAccounts(); break;
                case Section.Cli: ShowCli(); break;
                case Section.Mcp: ShowMcp(); break;
                case Section.General: General(); break;
            }
        }
        void LayoutFor(double width) {
            bool small = width < 720;
            side.Width = new GridLength(small ? 0 : width < 940 ? 176 : 220);
            top.Height = small ? GridLength.Auto : new GridLength(0);
            double pad = width < 530 ? 14 : width < 950 ? 24 : 42;
            body.Margin = new Thickness(pad, small ? 18 : 34, pad, 36);
            if (tabs.Count > 0 && compact == small) return;
            compact = small; tabs.Clear();
            SetColumn(rail, small ? 1 : 0); SetRow(rail, small ? 0 : 1);
            rail.BorderThickness = small ? new Thickness(0, 0, 0, 1) : new Thickness(0, 0, 1, 0);
            var nav = new StackPanel { Margin = small ? new Thickness(8, 5, 8, 5) : new Thickness(10, 18, 10, 20) };
            string backTip = L.T("返回主窗口", "Back to main window", "Retour à la fenêtre principale");
            var home = Btn(!small && L.Locale == "zh-CN" ? backTip : L.T("返回", "Back", "Retour"), () => Leave(Exit), "back", false, backTip);
            home.HorizontalAlignment = HorizontalAlignment.Left;
            if (!small) {
                nav.Children.Add(home);
                nav.Children.Add(Space(Text(L.T("设置", "Settings", "Paramètres"), 21, Ink, true), 10, 23, 0, 17));
            }
            Panel links = small ? (Panel)new WrapPanel() : nav;
            if (small) { links.Children.Add(home); nav.Children.Add(links); }
            for (int i = 0; i < Icons.Length; i++) {
                Section target = (Section)i;
                if (!small && target == Section.Models) nav.Children.Add(Space(Rule(), 9, 13, 9, 13));
                var b = U.Button(null, () => Leave(() => Go(target)), SectionTitle(target));
                b.Height = Double.NaN; b.MinHeight = small ? 31 : 39; b.Padding = new Thickness(small ? 7 : 10, 5, small ? 7 : 10, 5);
                b.HorizontalContentAlignment = HorizontalAlignment.Left;
                b.Margin = new Thickness(0, 1, small ? 2 : 0, 1);
                b.SizeChanged += delegate { PlaceTab(Environment.TickCount - tabMoved < Motion.Slow); };
                tabs.Add(b); links.Children.Add(b);
            }
            var stage = new Grid(); var held = tabMark.Parent as Panel;
            if (held != null) held.Children.Remove(tabMark);
            stage.Children.Add(tabMark); stage.Children.Add(nav); tabPlaced = false;
            rail.Child = small ? (UIElement)stage : Scroll(stage);
            SelectTab();
        }
        // Put the mark under the open section, travelling there from the last one.
        void PlaceTab(bool glide) {
            var stage = tabMark.Parent as UIElement; int at = (int)section;
            if (stage == null || at >= tabs.Count) return;
            var tab = tabs[at];
            if (!tab.IsLoaded || tab.ActualWidth < 1 || !tab.IsDescendantOf(stage)) return;
            var corner = tab.TranslatePoint(new Point(), stage);
            var to = new Rect(corner.X, corner.Y, tab.ActualWidth, tab.ActualHeight);
            if (tabPlaced && to == tabRect) return;
            int ms = glide && tabPlaced ? Motion.Slow : 0; tabPlaced = true; tabRect = to;
            Motion.To(tabAt, System.Windows.Media.TranslateTransform.XProperty, to.X, ms, Motion.Out);
            Motion.To(tabAt, System.Windows.Media.TranslateTransform.YProperty, to.Y, ms, Motion.Out);
            Motion.To(tabMark, WidthProperty, to.Width, ms, Motion.Out); Motion.To(tabMark, HeightProperty, to.Height, ms, Motion.Out);
        }
        void SelectTab() {
            tabMoved = Environment.TickCount;
            Dispatcher.BeginInvoke(System.Windows.Threading.DispatcherPriority.Loaded, new Action(delegate { PlaceTab(true); }));
            for (int i = 0; i < tabs.Count; i++) {
                bool on = (int)section == i;
                var b = tabs[i]; b.Background = U.Brush("#00000000");
                Section target = (Section)i;
                string label = target == Section.General && compact ? L.T("通用 · 外观", "General · Appearance", "Général · Apparence") : SectionTitle(target, true);
                var text = Text(label, compact ? 13 : 14, on ? "#EDAD91" : "#CBCBC8", on);
                FrameworkElement caption = text;
                if (target == Section.General && !compact)
                    caption = Stack(text, Space(Text(L.T("外观", "Appearance", "Apparence"), 12, Muted), 0, 2));
                b.Content = compact ? caption : WithIcon(U.Icon(Icons[i], 17, on ? Accent : Muted), caption, 9);
            }
        }
        void Begin(Section target, string title, string description, Action returnTo = null, params FrameworkElement[] actions) {
            // Another section comes from the side of the list it is on; a page under the
            // section's own comes from the right and goes back to the left.
            string said = (int)target + "\n" + title; int depth = returnTo == null ? 0 : 1;
            arriving = said != pageSaid;
            Look enter = !arriving || pageSaid == null || !IsLoaded ? null
                : target != section ? new Look { Y = target > section ? 10 : -10 }
                : depth == 0 && pageDepth > 0 ? Motion.Shallower : Motion.Deeper;
            pageSaid = said; pageDepth = depth;
            version++; runs++; Cleanup(); Dismiss(); section = target; SelectTab();
            busy = committing = tracking = dirty = false; submit = null; back = returnTo;
            body.IsEnabled = footer.IsEnabled = rail.IsEnabled = true;
            body.Children.Clear(); footer.Child = message.Child = null; progressText = null;
            Show(footer, false); messageSlot.Set(false, false);
            if (arriving) scroll.ScrollToTop();
            if (IsLoaded && !IsKeyboardFocusWithin) Focus();
            if (returnTo != null) {
                var b = Btn(SectionTitle(target), () => Leave(returnTo), "back");
                b.HorizontalAlignment = HorizontalAlignment.Left; body.Children.Add(Space(b, -7, 0, 0, 10));
            }
            var titleBlock = Text(title, 24, Ink, true);
            body.Children.Add(actions.Length == 0 ? (FrameworkElement)titleBlock : Split(titleBlock, Actions(actions), L.Locale == "zh-CN" ? 520 : 640));
            if (description.Length != 0) body.Children.Add(Space(Text(description, 13, Muted), 0, 6, 0, 3));
            if (enter != null) Motion.In(body, enter);
            if (arriving) {
                int page = version, from = body.Children.Count;
                Dispatcher.BeginInvoke(System.Windows.Threading.DispatcherPriority.Loaded, new Action(delegate { if (Current(page)) Land(body, from); }));
            }
        }
        // What a page that has just opened shows comes in one piece after another.
        void Land(Panel host, int from = 0) {
            if (arriving) Motion.Stagger(Parts(host, from), Motion.Item, 24, 12);
        }
        static IEnumerable<FrameworkElement> Parts(Panel host, int from) {
            for (int i = from; i < host.Children.Count; i++) {
                var part = host.Children[i] as FrameworkElement; var list = part as Panel;
                if (part == null) continue;
                if (list != null && list.Tag == List) foreach (var row in Parts(list, 0)) yield return row;
                else yield return part;
            }
        }
        // A line that stands for what is still being fetched.
        static FrameworkElement Waiting(string text) { return WithIcon(Motion.Spinner(14, Muted), Text(text, 13, Muted), 9); }
        void Footer(string label, Action save, Action cancel) {
            var buttons = Actions(Btn(L.T("取消", "Cancel", "Annuler"), () => Leave(cancel)),
                Btn(label, save, null, true, L.F("{0}（Ctrl+S）", "{0} (Ctrl+S)", "{0} (Ctrl+S)", label)));
            buttons.HorizontalAlignment = HorizontalAlignment.Right;
            var frame = new Grid { MaxWidth = 850, Margin = new Thickness(16, 10, 16, 10) };
            frame.Children.Add(buttons); footer.Child = frame; Show(footer, true);
            if (arriving && IsLoaded) Motion.In(frame, Motion.Item, 60);
            submit = save; tracking = true;
        }
        // The strip above the footer: it opens for a message and closes when dismissed;
        // while it is open one message takes the place of another.
        void Note(string text, string color = Muted, Action retry = null, bool working = false) {
            runs++;
            // Progress that only counts up keeps its line (and its spinner mid-turn).
            if (working && progressText != null && messageSlot.IsOpen) { progressText.Text = text; return; }
            var dismiss = IconButton("close", L.T("关闭提示", "Dismiss message", "Fermer le message"), () => messageSlot.Set(false));
            var words = Text(text, 13, color); progressText = working ? words : null;
            FrameworkElement label = words;
            if (working) label = WithIcon(Motion.Spinner(14, color), label, 9);
            var line = Split(label, retry == null ? (FrameworkElement)dismiss : Actions(Btn(L.T("重试", "Retry", "Réessayer"), retry), dismiss), 0);
            bool open = messageSlot.IsOpen;
            message.Background = U.Brush("#2C2C2B"); message.Child = Space(line, 18, 5, 14, 5);
            messageSlot.Set(true);
            if (open) Motion.In(line, Motion.Swap);
        }
        void Dismiss() {
            if (dialog == null) return;
            // The dialog is over at once; what is left on screen is only its way out.
            var gone = dialog; var card = dialogCard; dialog = null; dialogCard = null; main.IsEnabled = rail.IsEnabled = true;
            gone.IsHitTestVisible = false; KeyboardNavigation.SetTabNavigation(gone, KeyboardNavigationMode.None);
            if (card != null) Motion.Leave(card, Motion.ModalOut, null);
            Motion.Leave(gone, Motion.FadeOut, delegate { Children.Remove(gone); });
            if (IsLoaded) Focus();
        }
        void Present(Border layer, FrameworkElement card) {
            dialog = layer; dialogCard = card;
            KeyboardNavigation.SetTabNavigation(layer, KeyboardNavigationMode.Cycle);
            SetRowSpan(layer, 2); SetColumnSpan(layer, 2); Children.Add(layer);
            main.IsEnabled = rail.IsEnabled = false;
            Motion.In(layer, Motion.Fade); Motion.In(card, Motion.Modal);
        }
        void Confirm(string title, string detail, string yes, Action action) {
            if (dialog != null) return;
            var cancel = Btn(L.T("取消", "Cancel", "Annuler"), Dismiss);
            var accept = Btn(yes, delegate { Dismiss(); action(); }, null, true);
            var buttons = Actions(cancel, accept); buttons.HorizontalAlignment = HorizontalAlignment.Right;
            var card = Box(Stack(Text(title, 17, Ink, true), Space(Text(detail, 13, Muted), 0, 10, 0, 20), buttons), Surface, 14, 20, Line);
            card.MaxWidth = L.Locale == "zh-CN" ? 410 : 460; card.VerticalAlignment = VerticalAlignment.Center;
            var content = Scroll(card); content.VerticalAlignment = VerticalAlignment.Center;
            Present(new Border { Child = content, Padding = new Thickness(18), Background = U.Brush("#AA101010") }, card);
            cancel.Focus();
        }

        // Never pass an exception, upstream response or user-supplied URL through to the UI.
        sealed class Problem : Exception { internal Problem(string text) : base(text) {} }
        static string Explain(Exception e, string fallback) {
            if (e is Problem) return e.Message;
            var response = e as ApiException;
            int status = response == null ? 0 : response.Status;
            string s = e.Message ?? "";
            if (s.Contains("own addresses")) return L.T("地址已更换。请重新输入密钥和受保护的请求头，再试一次。",
                "The address changed. Re-enter the key and protected headers, then try again.",
                "L’adresse a changé. Saisissez à nouveau la clé et les en-têtes protégés, puis réessayez.");
            if (status == 401 || status == 403 || s.Contains("401") || s.Contains("403")) return L.T("认证失败，请检查密钥、账号状态和访问权限。",
                "Authentication failed. Check your key, account status and permissions.",
                "Échec de l’authentification. Vérifiez votre clé, l’état du compte et vos droits d’accès.");
            if (status == 429 || s.Contains("429")) return L.T("请求过于频繁或额度不足，请稍后重试。",
                "Too many requests or insufficient quota. Try again later.", "Trop de requêtes ou quota insuffisant. Réessayez plus tard.");
            if (status == 404 || s.Contains("404")) return L.T("未找到服务或模型，请检查接口地址和模型 ID。",
                "Service or model not found. Check the endpoint URL and model ID.",
                "Service ou modèle introuvable. Vérifiez l’URL de l’API et l’identifiant du modèle.");
            if (s.Contains("hidden") || s.Contains("placeholder")) return L.T("隐藏的配置无法还原，请重新输入相关值。",
                "Couldn’t restore the hidden settings. Re-enter the masked values.",
                "Impossible de restaurer les paramètres masqués. Saisissez à nouveau les valeurs.");
            if (e is TimeoutException || e is TaskCanceledException || s.Contains("timeout") || s.Contains("timed out")) return L.T("操作超时，请检查网络或代理设置。",
                "The operation timed out. Check your network or proxy settings.", "Délai dépassé. Vérifiez les paramètres du réseau ou du proxy.");
            return fallback ?? L.T("请求失败，请检查本地服务或配置后重试。",
                "Request failed. Check the local service or configuration and try again.",
                "Échec de la requête. Vérifiez le service local ou la configuration, puis réessayez.");
        }
        async void Run(string progress, Func<Task> work, bool write = false, string failure = null) {
            if (busy || disposed) return;
            int page = version; busy = true; committing = write;
            body.IsEnabled = footer.IsEnabled = false; rail.IsEnabled = !write;
            if (IsLoaded && !IsKeyboardFocusWithin) Focus();
            // Work that is over almost as soon as it began does not announce itself.
            int run = ++runs;
            Motion.After(150, delegate { if (run == runs && busy && Current(page)) { Note(progress, Accent, null, true); runs = run; } });
            try {
                await work();
                if (Current(page)) { if (runs == run) runs++; messageSlot.Set(false); }
            } catch (Exception e) {
                if (Current(page)) Note(Explain(e, failure), Bad);
            } finally {
                if (Current(page)) { busy = committing = false; body.IsEnabled = rail.IsEnabled = footer.IsEnabled = true; }
            }
        }
        void Refresh() {
            Run(L.T("正在刷新…", "Refreshing…", "Actualisation…"), async delegate {
                int page = version; var next = await api.Get(Bootstrap);
                if (!Current(page)) return;
                if (J.Get(next, "settings") == null) throw new Problem(L.T("未能读取本地服务设置，请重试。",
                    "Couldn’t load the local service settings. Try again.", "Impossible de lire les paramètres du service local. Réessayez."));
                state = next; Go(section); changed();
            });
        }
        // A committed write must not be submitted again if the following read fails.
        async Task Saved(string text, Action done = null, bool bootstrap = true) {
            int page = version; dirty = false;
            try {
                if (bootstrap) {
                    try { var next = await api.Get(Bootstrap); if (Current(page)) state = next; }
                    catch {
                        if (Current(page)) {
                            Begin(section, SectionTitle(section), "");
                            Note(L.T("更改已保存，但未能刷新列表。", "Changes saved, but the list couldn’t be refreshed.",
                                "Modifications enregistrées, mais la liste n’a pas pu être actualisée."), Bad, Refresh);
                        }
                        return;
                    }
                }
                if (!Current(page)) return;
                if (done != null) done(); else Go(section);
            } finally {
                // The host can rebuild a clean General page as soon as it sees the new preferences.
                changed();
            }
            if (!String.IsNullOrEmpty(text)) notify(text);
        }
        void Write(string method, string path, object data, string text, Action done = null) {
            Run(L.T("正在保存…", "Saving…", "Enregistrement…"), async delegate {
                await api.Send(method, path, data); await Saved(text, done);
            }, true);
        }

        static T Space<T>(T item, double l, double t = 0, double r = 0, double b = 0) where T : FrameworkElement {
            item.Margin = new Thickness(l, t, r, b); return item;
        }
        static void Show(UIElement el, bool visible) { el.Visibility = visible ? Visibility.Visible : Visibility.Collapsed; }
        static ScrollViewer Scroll(UIElement content) {
            var view = new ScrollViewer { Content = content, HorizontalContentAlignment = HorizontalAlignment.Stretch,
                VerticalScrollBarVisibility = ScrollBarVisibility.Auto,
                HorizontalScrollBarVisibility = ScrollBarVisibility.Disabled, Focusable = false, PanningMode = PanningMode.VerticalOnly };
            Glide.Attach(view); return view;
        }
        static StackPanel Stack(params UIElement[] children) {
            var p = new StackPanel(); foreach (var el in children) if (el != null) p.Children.Add(el); return p;
        }
        static StackPanel Horizontal(params UIElement[] children) {
            var p = Stack(children); p.Orientation = Orientation.Horizontal; p.VerticalAlignment = VerticalAlignment.Center; return p;
        }
        // Dock the icon so the caption is measured against the remaining width and can wrap.
        static DockPanel WithIcon(FrameworkElement icon, FrameworkElement caption, double gap = 6) {
            var row = new DockPanel { VerticalAlignment = VerticalAlignment.Center };
            DockPanel.SetDock(icon, Dock.Left); row.Children.Add(Space(icon, 0, 0, gap)); row.Children.Add(caption);
            return row;
        }
        static TextBlock Text(string text, double size = 14, string color = Ink, bool bold = false) {
            var t = U.Text(text, size, color, bold); t.TextWrapping = TextWrapping.Wrap; return t;
        }
        static Border Box(UIElement child, string bg, double corner, double padding, string edge = null) {
            return new Border { Child = child, Background = U.Brush(bg), CornerRadius = new CornerRadius(corner), Padding = new Thickness(padding),
                BorderBrush = edge == null ? null : U.Brush(edge), BorderThickness = new Thickness(edge == null ? 0 : 1) };
        }
        static Border Card(params UIElement[] items) { return Space(Box(Stack(items), Surface, 12, 16), 0, 0, 0, 10); }
        static Border Rule() { return new Border { Height = 1, Background = U.Brush(Line), Margin = new Thickness(0, 12, 0, 12) }; }
        static TextBlock Heading(string text) { return Space(Text(text, 14, Ink, true), 1, 20, 0, 10); }
        static Button Btn(string label, Action action, string icon = null, bool primary = false, string tip = null) {
            var b = U.Button(label, action, tip); b.Height = Double.NaN; b.MinHeight = 33;
            b.Padding = new Thickness(primary ? 14 : 10, 5, primary ? 14 : 10, 5);
            string color = primary ? "#251812" : Ink;
            if (primary) { b.Background = U.Brush(Accent); b.FontWeight = FontWeights.SemiBold; b.Foreground = U.Brush(color); }
            var caption = Text(label, 13, color, primary); caption.TextAlignment = TextAlignment.Center;
            b.Content = icon == null ? (FrameworkElement)caption : WithIcon(U.Icon(icon, 15, color), caption);
            return b;
        }
        static Button IconButton(string icon, string tip, Action click, string color = Muted) {
            var b = U.Button(null, click, tip); b.Width = 32; b.Height = 32; b.Padding = new Thickness(0); b.Content = U.Icon(icon, 16, color); return b;
        }
        static WrapPanel Actions(params FrameworkElement[] items) {
            var p = new WrapPanel { VerticalAlignment = VerticalAlignment.Center };
            foreach (var item in items) if (item != null) { Space(item, 2, 1, 2, 1); p.Children.Add(item); }
            return p;
        }
        // Reposition, rather than recreate, controls when resizing. Preserve drafts and focus.
        static Grid Split(FrameworkElement left, FrameworkElement right, double breakpoint = 470, bool equal = false) {
            var g = new Grid(); var last = new ColumnDefinition { Width = equal ? new GridLength(1, GridUnitType.Star) : GridLength.Auto };
            g.ColumnDefinitions.Add(new ColumnDefinition()); g.ColumnDefinitions.Add(last);
            g.RowDefinitions.Add(new RowDefinition { Height = GridLength.Auto }); g.RowDefinitions.Add(new RowDefinition { Height = GridLength.Auto });
            var cell = new Border { Child = right, Padding = new Thickness(10, 0, 0, 0) };
            g.Children.Add(left); g.Children.Add(cell); SetColumn(cell, 1);
            bool narrow = false;
            g.SizeChanged += delegate {
                bool value = g.ActualWidth < breakpoint;
                if (value == narrow) return;
                narrow = value;
                last.Width = narrow ? new GridLength(0) : equal ? new GridLength(1, GridUnitType.Star) : GridLength.Auto;
                SetColumn(cell, narrow ? 0 : 1); SetRow(cell, narrow ? 1 : 0);
                cell.Padding = narrow ? new Thickness(0, 8, 0, 0) : new Thickness(10, 0, 0, 0);
            };
            return g;
        }
        static Grid Pair(FrameworkElement left, FrameworkElement right) { return Split(left, right, 500, true); }
        static StackPanel Labelled(string label, string hint = null) {
            var p = Stack(Text(label, 14, Ink, true), String.IsNullOrEmpty(hint) ? null : Space(Text(hint, 12, Muted), 0, 4));
            p.VerticalAlignment = VerticalAlignment.Center; return p;
        }
        static StackPanel Field(string label, FrameworkElement control, string hint = null) {
            AutomationProperties.SetName(control, label);
            return Stack(Space(Text(label, 13, "#D6D6D3"), 0, 0, 0, 6), control, String.IsNullOrEmpty(hint) ? null : Space(Text(hint, 12, Muted), 0, 5));
        }
        static StackPanel Fold(string title, FrameworkElement content, bool open = false) {
            var turn = new System.Windows.Media.RotateTransform(open ? 90 : 0); var slot = new Reveal(content, open);
            var arrow = U.Icon("right", 15); arrow.RenderTransformOrigin = new Point(.5, .5); arrow.RenderTransform = turn;
            var button = U.Button(title, delegate {
                open = !open; slot.Set(open);
                Motion.To(turn, System.Windows.Media.RotateTransform.AngleProperty, open ? 90 : 0, Motion.Med, Motion.Out);
            });
            button.Content = WithIcon(arrow, Text(title, 13, Ink, true));
            button.Height = Double.NaN; button.MinHeight = 30;
            button.HorizontalContentAlignment = HorizontalAlignment.Left; button.Padding = new Thickness(0);
            return Stack(button, slot);
        }
        static CheckBox Toggle(string text, bool on) {
            var c = new CheckBox { Content = Text(text, 13), IsChecked = on, VerticalAlignment = VerticalAlignment.Center };
            AutomationProperties.SetName(c, text); Motion.Switch(c); return c;
        }
        static bool On(CheckBox c) { return c.IsChecked == true; }
        static PasswordBox Secret(string label) {
            var p = new PasswordBox { FontSize = U.LabelSize(14), PasswordChar = '●', Padding = new Thickness(8, 5, 8, 5), MinHeight = 34,
                Background = U.Brush("#202020"), Foreground = U.Brush(Ink), BorderBrush = U.Brush("#434342"), BorderThickness = new Thickness(1),
                CaretBrush = U.Brush(Ink), VerticalContentAlignment = VerticalAlignment.Center };
            AutomationProperties.SetName(p, label); return p;
        }
        static Grid Prompt(Control input, string hint) {
            var p = new Grid(); p.Children.Add(input); var t = U.Text(hint, 13, Dim);
            if (input.ToolTip == null) input.ToolTip = hint;
            AutomationProperties.SetHelpText(input, hint);
            t.IsHitTestVisible = false; t.TextTrimming = TextTrimming.CharacterEllipsis; p.Children.Add(Space(t, 10, 0, 6));
            var plain = input as TextBox; var password = input as PasswordBox;
            Action update = delegate {
                if (input.IsKeyboardFocusWithin) Show(t, false);
                else if (plain != null) Show(t, plain.Text.Length == 0);
                else using (var secret = password.SecurePassword) Show(t, secret.Length == 0);
            };
            input.IsKeyboardFocusWithinChanged += delegate { update(); };
            if (plain != null) plain.TextChanged += delegate { update(); }; else password.PasswordChanged += delegate { update(); };
            update(); return p;
        }
        static Grid Search(string hint, Action<string> filter) {
            var box = U.Input(); box.Tag = "filter"; AutomationProperties.SetName(box, hint);
            box.Padding = new Thickness(33, 6, 32, 6); box.MinHeight = 38;
            var grid = Prompt(box, hint); ((FrameworkElement)grid.Children[1]).Margin = new Thickness(35, 0, 30, 0);
            var icon = U.Icon("search", 16, Muted); icon.HorizontalAlignment = HorizontalAlignment.Left;
            grid.Children.Add(Space(icon, 10));
            var clear = IconButton("close", L.T("清空搜索", "Clear search", "Effacer la recherche"), () => { box.Clear(); box.Focus(); });
            clear.HorizontalAlignment = HorizontalAlignment.Right; grid.Children.Add(clear); Show(clear, false);
            box.TextChanged += delegate { Show(clear, box.Text.Length != 0); filter(box.Text.Trim()); };
            return grid;
        }
        sealed class Choice {
            internal readonly string Key, Label;
            internal Choice(string key, string label) { Key = key; Label = label; }
            public override string ToString() { return Label; }
        }
        static ComboBox Select(string value, params string[] pairs) {
            var choices = new List<Choice>();
            for (int i = 0; i < pairs.Length; i += 2) choices.Add(new Choice(pairs[i], pairs[i+1]));
            return Select(value, choices);
        }
        static ComboBox Select(string value, List<Choice> choices) {
            var c = new ComboBox { FontSize = U.LabelSize(13), MinHeight = 34, MaxDropDownHeight = 320, IsTextSearchEnabled = true };
            c.PreviewMouseWheel += delegate(object sender, MouseWheelEventArgs e) {
                if (c.IsDropDownOpen) return;
                e.Handled = true;
                var parent = c.Parent as UIElement;
                if (parent != null) parent.RaiseEvent(new MouseWheelEventArgs(e.MouseDevice, e.Timestamp, e.Delta) { RoutedEvent = Mouse.MouseWheelEvent });
            };
            Fill(c, value, choices); return c;
        }
        static void Fill(ComboBox c, string value, List<Choice> choices) {
            c.ItemsSource = choices;
            c.SelectedIndex = choices.Count == 0 ? -1 : Math.Max(0, choices.FindIndex(x => x.Key == value));
        }
        static string Value(ComboBox c) { var item = c.SelectedItem as Choice; return item == null ? "" : item.Key; }
        static Map Copy(object o) {
            var src = o as IDictionary<string, object>; return src == null ? new Map() : new Map(src);
        }
        static string[] Strings(object o, string key) { return J.A(o, key).OfType<string>().ToArray(); }
        static string Id(object obj) { return J.S(obj, "id"); }
        static bool Match(string haystack, string query) {
            return query.Split(new[] { ' ', '\t' }, StringSplitOptions.RemoveEmptyEntries).All(term => haystack.IndexOf(term, StringComparison.OrdinalIgnoreCase) >= 0);
        }
        static int Number(TextBox input, string name, int min, int max) {
            int value;
            if (!Int32.TryParse(input.Text.Trim(), out value) || value < min || value > max)
                throw new Problem(L.F("{0}应为 {1} 至 {2} 之间的整数。", "{0} must be an integer between {1} and {2}.",
                    "{0} : saisissez un nombre entier entre {1} et {2}.", name, min, max));
            return value;
        }
        static bool Native(string type) { return type == "openai-chat" || type == "openai-responses" || type == "anthropic" || type == "gemini"; }
        static bool Usable(object p) { return J.B(p, "enabled", true) && !J.B(p, "dormant"); }
        static string RefKey(object reference) {
            return reference == null ? "" : J.S(reference, "providerId") + "\n" + J.S(reference, "modelId");
        }
        static object ModelRef(string value) {
            int sep = value.IndexOf('\n');
            return sep < 0 ? null : (object)new { providerId = value.Substring(0, sep), modelId = value.Substring(sep + 1) };
        }
        ComboBox ChooseModel(bool utility) {
            var setting = J.Get(Prefs, utility ? "utilityModel" : "defaultModel"); var current = RefKey(setting);
            var choices = new List<Choice> { new Choice("", utility
                ? L.T("跟随对话模型", "Use the chat model", "Modèle de la conversation")
                : L.T("自动选择可用模型", "Auto-select a model", "Sélection automatique")) };
            string[] runtimes = Strings(Prefs, "externalRuntimes");
            foreach (var p in Providers.Where(Usable)) {
                var type = J.S(p, "type");
                if (utility && (!Native(type) || (J.S(p, "runner") == "cli" && runtimes.Contains(type == "anthropic" ? "claude-code" : "codex")))) continue;
                foreach (var m in J.A(p, "models").Where(x => !J.B(x, "hidden")))
                    choices.Add(new Choice(Id(p) + "\n" + Id(m), J.S(p, "name") + "   /   " + Id(m)));
            }
            if (!choices.Any(x => x.Key == current)) choices.Add(new Choice(current,
                L.F("当前不可用 · {0}", "Unavailable · {0}", "Indisponible · {0}", J.S(setting, "modelId"))));
            return Select(current, choices);
        }

        static string ProxyUrl(PasswordBox input, string stored) {
            string raw = input.Password.Trim();
            if (raw.Length == 0 && !String.IsNullOrWhiteSpace(stored)) return stored;
            Uri u;
            if (!Regex.IsMatch(raw, @"^(?:https?|socks5?)://\S+$", RegexOptions.IgnoreCase) || !Uri.TryCreate(raw, UriKind.Absolute, out u) || u.Host.Length == 0)
                throw new Problem(L.T("请填入完整的 HTTP、HTTPS 或 SOCKS 代理地址。", "Enter a full HTTP, HTTPS or SOCKS proxy URL.",
                    "Saisissez l’URL complète d’un proxy HTTP, HTTPS ou SOCKS."));
            return raw;
        }
        void General() {
            Begin(Section.General, SectionTitle(Section.General), L.T("设置保存在本机服务中。对话默认值仅用于新对话，不影响正在进行的任务。",
                "Settings are saved by the local service. Chat defaults apply to new chats only, not to tasks in progress.",
                "Le service local enregistre les paramètres. Les valeurs par défaut ne s’appliquent qu’aux nouvelles conversations, sans modifier les tâches en cours."));
            var s = Prefs;
            string system = L.T("跟随系统", "System default", "Selon le système");
            var locale = Select(J.S(s, "locale"), "auto", system,
                "zh-CN", L.T("简体中文", "Simplified Chinese (简体中文)", "Chinois simplifié (简体中文)"),
                "en", L.T("英语 (English)", "English", "Anglais (English)"), "fr", L.T("法语 (Français)", "French (Français)", "Français"));
            var theme = Select(J.S(s, "theme", "dark"), "dark", L.T("深色", "Dark", "Sombre"), "light", L.T("浅色", "Light", "Clair"), "system", system);
            string sizeLabel = L.T("界面字号", "Interface font size", "Taille de police de l’interface");
            string codeLabel = L.T("代码字号", "Code font size", "Taille de police du code");
            var size = U.Input(J.N(s, "fontSize", 13).ToString()); var code = U.Input(J.N(s, "codeFontSize", 13).ToString());
            var uiFont = U.Input(J.S(s, "fontFamily")); var proseFont = U.Input(J.S(s, "proseFontFamily")); var codeFont = U.Input(J.S(s, "codeFontFamily"));
            // A native picker may keep its backing TextBox outside the visual tree.
            foreach (var value in new[] { uiFont, proseFont, codeFont }) value.TextChanged += delegate { MarkDirty(); };
            body.Children.Add(Heading(L.T("语言与外观", "Language and appearance", "Langue et apparence")));
            body.Children.Add(Card(Pair(Field(L.T("语言", "Language", "Langue"), locale), Field(L.T("主题", "Theme", "Thème"), theme)),
                Space(Pair(Field(Details(sizeLabel, "12–20"), size), Field(Details(codeLabel, "10–20"), code)), 0, 14), Rule(),
                Field(L.T("界面字体", "Interface font", "Police de l’interface"), FontControl(uiFont, false)),
                Space(Pair(Field(L.T("对话字体", "Chat font", "Police des conversations"), FontControl(proseFont, false, true)),
                    Field(L.T("代码字体", "Code font", "Police du code"), FontControl(codeFont, true))), 0, 12)));

            var model = ChooseModel(false); var utility = ChooseModel(true);
            var levels = new List<Choice> {
                new Choice("", L.T("跟随模型", "Model default", "Selon le modèle")), new Choice("none", L.T("关闭", "Off", "Désactivé")),
                new Choice("minimal", L.T("最低", "Minimal", "Minimal")), new Choice("low", L.T("低", "Low", "Faible")),
                new Choice("medium", L.T("中", "Medium", "Moyen")), new Choice("high", L.T("高", "High", "Élevé")),
                new Choice("xhigh", L.T("极高", "Very high", "Très élevé")), new Choice("max", L.T("最大", "Maximum", "Maximal"))
            };
            foreach (var v in Providers.SelectMany(p => J.A(p, "models")).SelectMany(m => Strings(m, "efforts")).Concat(new[] { J.S(s, "defaultEffort") }).Distinct())
                if (!levels.Any(l => l.Key == v)) levels.Add(new Choice(v, v));
            var effort = Select(J.S(s, "defaultEffort"), levels);
            var permission = Select(J.S(s, "defaultPermissionMode", "auto"), "readonly", L.T("只读", "Read-only", "Lecture seule"),
                "ask", L.T("每次询问", "Always ask", "Toujours demander"), "auto", L.T("自动", "Automatic", "Automatique"), "full", L.T("完全访问", "Full access", "Accès complet"));
            var send = Select(J.S(s, "sendKey"), "enter", L.T("Enter", "Enter", "Entrée"), "mod+enter", L.T("Ctrl + Enter", "Ctrl + Enter", "Ctrl + Entrée"));
            string automatic = L.T("自动选择", "Automatic", "Automatique");
            var shell = Select(J.S(s, "shell"), "auto", automatic, "powershell", "PowerShell", "cmd", "cmd.exe", "bash", "Git Bash");
            var instructions = U.Input(J.S(s, "customInstructions"));
            instructions.MinHeight = 96; instructions.MaxHeight = 240; instructions.TextWrapping = TextWrapping.Wrap;
            instructions.AcceptsReturn = true; instructions.VerticalContentAlignment = VerticalAlignment.Top;
            instructions.VerticalScrollBarVisibility = ScrollBarVisibility.Auto;
            var reasoning = Toggle(L.T("显示推理过程", "Show reasoning", "Afficher le raisonnement"), J.B(s, "showReasoning", true));
            var compactContext = Toggle(L.T("自动压缩对话上下文", "Automatically compact chat context", "Compacter automatiquement le contexte"), J.B(s, "autoCompact", true));
            var checkpoints = Toggle(L.T("为每轮对话创建文件快照", "Take a file snapshot each turn", "Créer un instantané des fichiers à chaque tour"), J.B(s, "checkpoints", true));
            var notifications = Toggle(L.T("任务完成时通知", "Notify me when tasks finish", "Me prévenir à la fin des tâches"), J.B(s, "notifications", true));
            body.Children.Add(Heading(L.T("对话", "Chat", "Conversations")));
            body.Children.Add(Card(Pair(Field(L.T("默认模型", "Default model", "Modèle par défaut"), model),
                    Field(L.T("辅助模型", "Utility model", "Modèle auxiliaire"), utility,
                        L.T("用于生成标题与提交信息。", "Generates titles and commit messages.", "Génère les titres et les messages de commit."))), Rule(),
                Pair(Field(L.T("默认权限", "Default permissions", "Autorisations par défaut"), permission), Field(L.T("推理强度", "Reasoning effort", "Effort de raisonnement"), effort)),
                Space(Pair(Field(L.T("发送快捷键", "Send shortcut", "Raccourci d’envoi"), send), Field(L.T("终端", "Shell", "Interpréteur de commandes"), shell)), 0, 14), Rule(),
                Pair(compactContext, reasoning), Space(Pair(checkpoints, notifications), 0, 12), Rule(),
                Field(L.T("自定义指令", "Custom instructions", "Instructions personnalisées"), instructions,
                    L.T("附加到每次请求的系统提示中。请勿填入密钥。", "Appended to the system prompt for every request. Don’t include secrets.",
                        "Ces instructions sont ajoutées au message système à chaque requête. N’y incluez aucune clé secrète."))));
            var proxy = J.Get(s, "proxy"); string prev = J.S(proxy, "url");
            var activeRoute = Text("", 12, Muted);
            ReadRoute(version, activeRoute);
            var mode = Select(J.S(proxy, "mode"), "env", L.T("系统与环境变量", "System and environment variables", "Système et variables d’environnement"),
                "none", L.T("直连", "Direct connection", "Connexion directe"), "custom", L.T("自定义代理", "Custom proxy", "Proxy personnalisé"));
            var address = Secret(L.T("自定义代理地址", "Custom proxy URL", "URL du proxy personnalisé"));
            var custom = Space(Field(L.T("代理地址", "Proxy URL", "URL du proxy"),
                Prompt(address, prev == "" ? "http://host:port" : L.T("已保存，留空不变", "Saved. Leave blank to keep it.", "Laissez vide pour conserver l’adresse enregistrée.")),
                L.T("支持 HTTP、HTTPS 与 SOCKS。地址按密文显示。", "Supports HTTP, HTTPS and SOCKS. The address is masked.",
                    "HTTP, HTTPS et SOCKS sont pris en charge. L’adresse est masquée.")), 0, 14);
            mode.SelectionChanged += delegate { Show(custom, Value(mode) == "custom"); }; Show(custom, Value(mode) == "custom");
            var trees = J.Get(s, "worktrees"); var root = U.Input(J.S(trees, "root")); var keep = U.Input(J.N(trees, "keep", 15).ToString());
            string keepLabel = L.T("保留数量", "Worktrees to keep", "Nombre d’arbres à conserver");
            var cleanup = Toggle(L.T("自动清理较早的工作树", "Automatically remove older worktrees", "Supprimer automatiquement les anciens arbres de travail"), J.B(trees, "autoDelete", true));
            body.Children.Add(Heading(L.T("网络与工作树", "Network and worktrees", "Réseau et arbres de travail")));
            body.Children.Add(Card(Field(L.T("全局代理", "Global proxy", "Proxy global"), mode), Space(activeRoute, 0, 6), custom, Rule(),
                Field(L.T("工作树目录", "Worktree directory", "Dossier des arbres de travail"),
                    Prompt(root, L.T("留空使用默认目录", "Leave blank for the default directory", "Laissez vide pour utiliser le dossier par défaut"))),
                Space(Pair(Field(Details(keepLabel, "1–100"), keep), cleanup), 0, 14)));
            var voice = J.Get(s, "voice"); string source = J.S(voice, "providerId");
            var sources = new List<Choice> { new Choice("", automatic) };
            foreach (var p in Providers.Where(x => Usable(x) && J.S(x, "type").StartsWith("openai-"))) sources.Add(new Choice(Id(p), J.S(p, "name")));
            if (!sources.Any(x => x.Key == source)) sources.Add(new Choice(source, L.T("当前服务不可用", "Current provider unavailable", "Fournisseur actuel indisponible")));
            var transcriber = Select(source, sources); var voiceModel = U.Input(J.S(voice, "model"));
            body.Children.Add(Heading(L.T("语音转写", "Speech to text", "Transcription vocale")));
            body.Children.Add(Card(Pair(Field(L.T("语音转写服务", "Transcription provider", "Service de transcription"), transcriber),
                Field(L.T("转写模型", "Transcription model", "Modèle de transcription"), Prompt(voiceModel, L.T("可选，留空自动选择", "Blank for automatic selection", "Laissez vide pour le mode auto"))))));
            body.Children.Add(Space(Text(Details("Super Codex", J.S(state, "version"), J.S(state, "hostname")), 12, Muted), 1, 13));
            Action save = delegate {
                Run(L.T("正在保存设置…", "Saving settings…", "Enregistrement des paramètres…"), async delegate {
                    var patch = new Map();
                    Action<string,object> set = (k, v) => { if (J.Json(J.Get(s, k)) != J.Json(v)) patch[k] = v; };
                    if (Value(model) != RefKey(J.Get(s, "defaultModel"))) patch["defaultModel"] = ModelRef(Value(model));
                    if (Value(utility) != RefKey(J.Get(s, "utilityModel"))) patch["utilityModel"] = ModelRef(Value(utility));
                    set("defaultEffort", Value(effort) == "" ? null : Value(effort)); set("defaultPermissionMode", Value(permission));
                    set("sendKey", Value(send)); set("shell", Value(shell)); set("customInstructions", instructions.Text);
                    set("showReasoning", On(reasoning)); set("autoCompact", On(compactContext)); set("checkpoints", On(checkpoints)); set("notifications", On(notifications));
                    set("theme", Value(theme)); set("locale", Value(locale)); set("fontSize", Number(size, sizeLabel, 12, 20)); set("codeFontSize", Number(code, codeLabel, 10, 20));
                    set("fontFamily", uiFont.Text.Trim()); set("codeFontFamily", codeFont.Text.Trim()); set("proseFontFamily", proseFont.Text.Trim());
                    set("worktrees", new { root = root.Text.Trim(), keep = Number(keep, keepLabel, 1, 100), autoDelete = On(cleanup) });
                    set("voice", new { providerId = Value(transcriber) == "" ? null : Value(transcriber), model = voiceModel.Text.Trim() });
                    if (Value(mode) == "custom" && (prev.Length == 0 || address.Password.Length > 0))
                        patch["proxy"] = new { mode = "custom", url = ProxyUrl(address, prev) };
                    else if (Value(mode) != J.S(proxy, "mode")) patch["proxy"] = new { mode = Value(mode) };
                    if (patch.Count != 0) await api.Send("PATCH", SettingsPath, patch);
                    await Saved(L.T("设置已保存", "Settings saved", "Paramètres enregistrés"));
                }, true);
            };
            Footer(L.T("保存设置", "Save settings", "Enregistrer les paramètres"), delegate {
                if (Value(permission) == "full" && J.S(s, "defaultPermissionMode") != "full")
                    Confirm(L.T("使用完全访问权限？", "Allow full access?", "Autoriser l’accès complet ?"),
                        L.T("新对话将允许模型直接执行命令并修改文件。只在可信环境中使用。",
                            "In new chats, the model can run commands and change files directly. Only allow this in trusted environments.",
                            "Dans les nouvelles conversations, le modèle pourra exécuter des commandes et modifier des fichiers directement. Réservez cet accès aux environnements de confiance."),
                        L.T("确认保存", "Confirm and save", "Confirmer et enregistrer"), save);
                else save();
            }, General);
        }

        async void ReadRoute(int page, TextBlock label) {
            try {
                var route = await api.Get("/api/proxy"); if (!Current(page)) return;
                string source = J.S(route, "source");
                string kind = source == "custom" ? L.T("自定义代理", "Custom proxy", "Proxy personnalisé")
                    : source == "system" ? L.T("系统代理", "System proxy", "Proxy système")
                    : source == "env" ? L.T("环境变量", "Environment variables", "Variables d’environnement")
                    : L.T("直连", "Direct connection", "Connexion directe");
                label.Text = L.F("当前生效：{0}", "Active connection: {0}", "Connexion active : {0}", kind);
            } catch {
                if (Current(page)) label.Text = L.T("暂时无法读取当前网络路径。", "Can’t determine the active network route right now.",
                    "Impossible de déterminer la connexion réseau active pour le moment.");
            }
        }

        // Implicit styles stay local to the panel, including the native drop-down popup.
        const string FormStyles = @"
<ResourceDictionary xmlns='http://schemas.microsoft.com/winfx/2006/xaml/presentation' xmlns:x='http://schemas.microsoft.com/winfx/2006/xaml'>
 <Style TargetType='PasswordBox'>
  <Setter Property='Template'><Setter.Value><ControlTemplate TargetType='PasswordBox'>
   <Grid>
    <Border x:Name='line' Background='{TemplateBinding Background}' BorderBrush='{TemplateBinding BorderBrush}' BorderThickness='1' CornerRadius='7'>
     <ScrollViewer x:Name='PART_ContentHost' Focusable='False'/>
    </Border>
    <Border x:Name='focus' CornerRadius='7' BorderBrush='#8D8D8A' BorderThickness='1' Opacity='0' IsHitTestVisible='False'/>
   </Grid>
   <ControlTemplate.Triggers><Trigger Property='IsKeyboardFocusWithin' Value='True'>
    <Trigger.EnterActions><BeginStoryboard><Storyboard><DoubleAnimation Storyboard.TargetName='focus' Storyboard.TargetProperty='Opacity' To='1' Duration='0:0:0.19'/></Storyboard></BeginStoryboard></Trigger.EnterActions>
    <Trigger.ExitActions><BeginStoryboard><Storyboard><DoubleAnimation Storyboard.TargetName='focus' Storyboard.TargetProperty='Opacity' To='0' Duration='0:0:0.19'/></Storyboard></BeginStoryboard></Trigger.ExitActions>
   </Trigger></ControlTemplate.Triggers>
  </ControlTemplate></Setter.Value></Setter>
 </Style>
 <Style TargetType='CheckBox'>
  <Setter Property='Cursor' Value='Hand'/><Setter Property='MinHeight' Value='25'/>
  <Setter Property='Template'><Setter.Value><ControlTemplate TargetType='CheckBox'>
   <Grid Background='Transparent'>
    <Border x:Name='track' Background='#494948' Width='30' Height='18' CornerRadius='9' HorizontalAlignment='Left' VerticalAlignment='Center'>
     <Grid>
      <Border x:Name='fill' Background='#D98B6D' CornerRadius='9' Opacity='0'/>
      <Border x:Name='dot' CornerRadius='6' Width='12' Height='12' HorizontalAlignment='Left' Margin='3,0' Background='#F2F2F0'/>
     </Grid>
    </Border>
    <ContentPresenter VerticalAlignment='Center' Margin='39,0,0,0'/>
   </Grid>
   <ControlTemplate.Triggers>
    <Trigger Property='IsChecked' Value='True'><Setter TargetName='fill' Property='Opacity' Value='1'/><Setter TargetName='dot' Property='HorizontalAlignment' Value='Right'/></Trigger>
    <Trigger Property='IsMouseOver' Value='True'><Setter TargetName='track' Property='Opacity' Value='.83'/></Trigger>
    <Trigger Property='IsEnabled' Value='False'><Setter Property='Opacity' Value='.48'/></Trigger>
   </ControlTemplate.Triggers>
  </ControlTemplate></Setter.Value></Setter>
 </Style>
 <Style TargetType='ComboBoxItem'>
  <Setter Property='Foreground' Value='#E8E8E6'/><Setter Property='Cursor' Value='Hand'/>
  <Setter Property='Template'><Setter.Value><ControlTemplate TargetType='ComboBoxItem'>
   <Border x:Name='item' CornerRadius='5' Background='Transparent' Padding='10,7'>
     <TextBlock Text='{Binding Content, RelativeSource={RelativeSource TemplatedParent}}' TextWrapping='Wrap'/>
   </Border>
   <ControlTemplate.Triggers>
    <Trigger Property='IsSelected' Value='True'><Setter TargetName='item' Property='Background' Value='#483730'/><Setter Property='Foreground' Value='#EEAB8F'/></Trigger>
    <Trigger Property='IsHighlighted' Value='True'><Setter TargetName='item' Property='Background' Value='#414140'/></Trigger>
   </ControlTemplate.Triggers>
  </ControlTemplate></Setter.Value></Setter>
 </Style>
 <Style TargetType='ComboBox'>
  <Setter Property='Foreground' Value='#E8E8E6'/><Setter Property='ScrollViewer.CanContentScroll' Value='True'/>
  <Setter Property='ItemsPanel'><Setter.Value><ItemsPanelTemplate><VirtualizingStackPanel/></ItemsPanelTemplate></Setter.Value></Setter>
  <Setter Property='Template'><Setter.Value><ControlTemplate TargetType='ComboBox'>
   <Grid x:Name='root'>
    <ToggleButton Focusable='False' Cursor='Hand' ClickMode='Press' IsChecked='{Binding IsDropDownOpen, RelativeSource={RelativeSource TemplatedParent}, Mode=TwoWay}'>
     <ToggleButton.Template><ControlTemplate TargetType='ToggleButton'>
      <Border x:Name='outline' CornerRadius='7' Background='#202020' BorderThickness='1' BorderBrush='#434342'>
       <Path Stroke='#B4B4B1' StrokeThickness='1.5' Margin='0,0,12,0' HorizontalAlignment='Right' VerticalAlignment='Center' Data='M0,0 L4,4 8,0'/>
      </Border>
      <ControlTemplate.Triggers><Trigger Property='IsMouseOver' Value='True'><Setter TargetName='outline' Property='BorderBrush' Value='#686866'/></Trigger></ControlTemplate.Triggers>
     </ControlTemplate></ToggleButton.Template>
    </ToggleButton>
    <TextBlock IsHitTestVisible='False' Text='{Binding SelectedItem, RelativeSource={RelativeSource TemplatedParent}}' TextTrimming='CharacterEllipsis' VerticalAlignment='Center' Margin='10,0,30,0'/>
    <Popup x:Name='PART_Popup' Placement='Bottom' AllowsTransparency='True' PopupAnimation='Fade' IsOpen='{TemplateBinding IsDropDownOpen}' Focusable='False'>
     <Border Background='#2B2B2B' BorderBrush='#494948' BorderThickness='1' CornerRadius='8' Margin='0,3' Padding='4' Width='{Binding ActualWidth, ElementName=root}' MaxHeight='{TemplateBinding MaxDropDownHeight}'>
      <ScrollViewer VerticalScrollBarVisibility='Auto' HorizontalScrollBarVisibility='Disabled' CanContentScroll='True'><ItemsPresenter/></ScrollViewer>
     </Border>
    </Popup>
   </Grid>
   <ControlTemplate.Triggers><Trigger Property='IsEnabled' Value='False'><Setter Property='Opacity' Value='.55'/></Trigger></ControlTemplate.Triggers>
  </ControlTemplate></Setter.Value></Setter>
 </Style>
</ResourceDictionary>";
    }
}
