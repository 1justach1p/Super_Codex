using System;
using System.Collections.Generic;
using System.Text;
using System.Windows;
using System.Windows.Automation;
using System.Windows.Controls;
using System.Windows.Controls.Primitives;
using System.Windows.Documents;
using System.Windows.Input;
using System.Windows.Media;
using System.Windows.Threading;

namespace SuperCodex {
    internal sealed class Transcript : Grid {
        internal event Action<string, object> Approve;
        internal event Action<string> StopItem;
        internal event Action<string> OpenFile;
        internal event Action<object> OpenAttachment;
        internal event Action<string> RestoreItem;
        internal event Action<string> ForkItem;
        internal event Action<string> Quote;

        bool showReasoning=true;
        internal bool ShowReasoning {
            get { return showReasoning; }
            set {
                if (showReasoning==value) return;
                showReasoning=value;
                foreach(var row in rows) if(row.Host!=null && row.Type=="reasoning") U.Visible(row.Host,value);
                ScheduleFind();
            }
        }

        const string Ink = "#E8E8E6", Gray = "#A4A4A1", Accent = "#D98B6D";
        const string Green = "#86CA99", Red = "#ED9387", Line = "#383837";
        const int PageSize = 36, OutputLimit = 48000;

        // Keep unsubmitted answers with their request, not with the disposable visual tree.
        sealed class AnswerDraft {
            internal readonly List<string> Picked = new List<string>();
            internal string Text = "";
        }

        // Keep the server snapshot immutable: the window may also apply deltas to its cache.
        // Only mounted, expanded rows need a sink. A full item supersedes even unflushed deltas.
        sealed class Row {
            internal object Item;
            internal string Id, Type, Body;
            internal StringBuilder Extra;
            internal int Sent;
            internal Border Host;
            internal bool? Open;
            internal Markdown Document;
            internal FrameworkElement Streaming;
            internal Border Request;
            internal object RequestData;
            internal string RequestId;
            internal Dictionary<string, AnswerDraft> Answers;
            internal List<Hit> Matches;
            internal string SearchBody;
            internal bool FullOutput;
            internal HashSet<int> ExpandedDiffs;
            internal Action<string> Sink;
            internal string Text { get { return Extra == null ? Body : Body + Extra.ToString(); } }
            internal int Length { get { return Body.Length + (Extra == null ? 0 : Extra.Length); } }
            internal string Tail(int count) {
                if (Length <= count) return Text;
                if (Extra != null && Extra.Length >= count) return Extra.ToString(Extra.Length - count, count);
                return Body.Substring(Length - count) + (Extra == null ? "" : Extra.ToString());
            }
            internal void Unmount() {
                // Retain the verified match count, not detached editors or text pointers.
                if (Matches != null) foreach (Hit h in Matches) { h.Target = null; h.From = h.To = null; h.Reveal = null; }
                Host = null; Sink = null; Document = null; Streaming = null; Request = null; RequestData = null;
            }
            internal void Set(object item) {
                Item = item; Id = J.S(item, "id"); Type = J.S(item, "type");
                Body = Type == "compaction" ? CompactText(item) : J.S(item, Type == "tool" ? "output" : "text");
                Matches = null; SearchBody = null; Extra = null; Sent = 0; Sink = null;
                object approval = J.Get(item, "approval");
                string requestId = J.S(approval, "state") == "pending" ? J.S(approval, "id") : null;
                if (RequestId != requestId) { RequestId = requestId; Answers = null; Request = null; RequestData = null; }
            }
        }

        readonly ScrollViewer scroll = new ScrollViewer {
            HorizontalScrollBarVisibility = ScrollBarVisibility.Disabled,
            VerticalScrollBarVisibility = ScrollBarVisibility.Auto,
            PanningMode = PanningMode.VerticalOnly, Focusable = false
        };
        readonly StackPanel list = new StackPanel();
        readonly Button earlier, later, bottom;
        readonly List<Row> rows = new List<Row>();
        readonly Dictionary<string, Row> index = new Dictionary<string, Row>();
        readonly HashSet<Row> pending = new HashSet<Row>();
        readonly Dictionary<string, Row> plans = new Dictionary<string, Row>();
        readonly DispatcherTimer frame = new DispatcherTimer(DispatcherPriority.Background) { Interval = TimeSpan.FromMilliseconds(33) };
        string thread;
        int first, end; // Mounted range [first, end); a search may be far from the live tail.
        bool following = true;
        int unfolding;

        internal Transcript() {
            ClipToBounds = true;
            RowDefinitions.Add(new RowDefinition { Height = GridLength.Auto });
            RowDefinitions.Add(new RowDefinition());
            column = new StackPanel { MaxWidth = 840, Margin = new Thickness(26, 16, 22, 22) };
            SizeChanged += delegate(object sender, SizeChangedEventArgs e) {
                if (!e.WidthChanged) return;
                findBar.Width = Math.Max(0, Math.Min(465, ActualWidth - 26));
                if (!held) Fit(ActualWidth);
            };
            earlier = U.Button("", LoadEarlier);
            earlier.HorizontalAlignment = HorizontalAlignment.Center;
            earlier.Margin = new Thickness(0, 0, 0, 14);
            later = U.Button("", LoadLater);
            later.HorizontalAlignment = HorizontalAlignment.Center;
            later.Margin = new Thickness(0, 14, 0, 28);
            column.Children.Add(earlier); column.Children.Add(list); column.Children.Add(later);
            scroll.Content = column; SetRow(scroll, 1); Children.Add(scroll);
            bottom = U.Button(null, delegate { following = true; bottom.Visibility = Visibility.Collapsed; if (end < rows.Count) Follow(); else Glide.ToEnd(scroll); });
            bottom.Height = bottom.Width = 34; bottom.Padding = new Thickness(0);
            bottom.BorderThickness = new Thickness(1);
            bottom.HorizontalAlignment = HorizontalAlignment.Center; bottom.VerticalAlignment = VerticalAlignment.Bottom;
            bottom.Margin = new Thickness(0, 0, 0, 10); bottom.Visibility = Visibility.Collapsed;
            SetRow(bottom, 1); Children.Add(bottom);
            UpdateChrome();
            InitSelection();
            InitFind();
            scroll.ScrollChanged += OnScroll;
            scroll.PreviewMouseWheel += Wheel;
            frame.Tick += Flush;
            Loaded += delegate { if (following) Follow(); ScheduleFind(); };
        }

        readonly StackPanel column;
        bool held;
        static double Gap(double width) { return width < 590 ? 16 : width < 850 ? 28 : 44; }
        static double Measure(double width) { double gap = Gap(width); return Math.Max(0, Math.Min(840, width - gap - (gap - 6))); }
        void Fit(double width) {
            double gap = Gap(width);
            column.Margin = new Thickness(gap, 16, gap - 6, 22);
        }
        // While the space around the conversation moves from one width to another, its text
        // is wrapped once, at the narrower of the two, and carried along centred: before
        // the move when it is about to lose room, after it when it gains some. Wide windows
        // never wrap again at all (the column has a greatest width).
        internal void Hold(double from, double to) {
            if (Measure(from) == Measure(to)) { Release(); return; }
            double narrow = Math.Min(from, to);
            held = true; Fit(narrow);
            column.Width = Measure(narrow); column.HorizontalAlignment = HorizontalAlignment.Center;
        }
        internal void Release() {
            if (!held) return;
            held = false; column.Width = Double.NaN; column.HorizontalAlignment = HorizontalAlignment.Stretch;
            Fit(ActualWidth);
        }

        void UpdateChrome() {
            Background = U.Brush("#191919");
            earlier.Foreground = later.Foreground = U.Brush(Gray);
            later.ToolTip = L.T("加载较新的消息", "Load newer messages", "Charger les messages suivants");
            AutomationProperties.SetName(later, (string)later.ToolTip);
            earlier.ToolTip = L.T("加载更早的消息", "Load earlier messages", "Charger les messages précédents");
            AutomationProperties.SetName(earlier, (string)earlier.ToolTip);
            PageLabels();
            bottom.Background = U.Brush("#303030"); bottom.BorderBrush = U.Brush("#484846");
            bottom.Content = U.Icon("down", 18, Ink);
            bottom.ToolTip = L.T("回到最新消息", "Jump to latest message", "Aller au dernier message");
            AutomationProperties.SetName(bottom, (string)bottom.ToolTip);
        }

        internal void RefreshAppearance() {
            if (!Dispatcher.CheckAccess()) { Dispatcher.BeginInvoke(new Action(RefreshAppearance)); return; }
            HideSelection();
            UpdateChrome();
            Border anchor = null;
            double y = 0;
            // Do not round-trip through ShowItems: the snapshot excludes appended text.
            // Render consumes Body + Extra (including the part pending in the frame timer)
            // and advances Sent to exactly that point before reconnecting the sink.
            for (int i = first; i < end; i++) {
                Row row = rows[i];
                if (!following && anchor == null && row.Host.IsVisible) {
                    y = row.Host.TranslatePoint(new Point(), scroll).Y;
                    if (y + row.Host.ActualHeight > 0) anchor = row.Host;
                }
                row.Request = null; row.RequestData = null;
                Render(row);
            }
            if (following) Follow();
            else if (anchor != null) KeepPosition(anchor, y);
            RefreshFind();
        }

        // Selection actions live in the transcript, not in a popup or in each paragraph.
        // Never look at an editable answer, the search field, or another view's selection.
        readonly Border selectionBar = new Border {
            HorizontalAlignment = HorizontalAlignment.Left, VerticalAlignment = VerticalAlignment.Top,
            Visibility = Visibility.Collapsed, CornerRadius = new CornerRadius(9), Padding = new Thickness(3),
            BorderThickness = new Thickness(1)
        };

        void InitSelection() {
            SetRow(selectionBar, 1); Children.Add(selectionBar);
            list.AddHandler(Mouse.MouseUpEvent, new MouseButtonEventHandler(delegate(object sender, MouseButtonEventArgs e) {
                if (e.ChangedButton == MouseButton.Left) ShowSelection();
            }), true);
            list.AddHandler(Keyboard.KeyUpEvent, new KeyEventHandler(delegate(object sender, KeyEventArgs e) {
                if (e.Key != Key.Escape && e.Key != Key.F && e.Key != Key.Q) ShowSelection();
            }), true);
            list.PreviewKeyDown += delegate(object sender, KeyEventArgs e) {
                if (e.Key != Key.Q || Keyboard.Modifiers != (ModifierKeys.Control | ModifierKeys.Shift) || Quote == null) return;
                string passage = SelectionText();
                if (passage.Length != 0) { e.Handled = true; QuoteSelection(passage); }
            };
            list.LostKeyboardFocus += delegate { HideSelection(); };
            PreviewMouseDown += delegate { if (!selectionBar.IsMouseOver) HideSelection(); };
            SizeChanged += delegate { HideSelection(); };
            Unloaded += delegate { HideSelection(); };
        }

        string SelectionText() {
            var box = Keyboard.FocusedElement as TextBoxBase;
            if (box == null || !box.IsReadOnly || !box.IsVisible || !list.IsAncestorOf(box)) return "";
            var plain = box as TextBox;
            var rich = box as RichTextBox;
            string text = plain != null ? plain.SelectedText : rich != null ? Markdown.SelectedText(rich) : "";
            return String.IsNullOrWhiteSpace(text) ? "" : text;
        }

        void QuoteSelection(string passage) {
            HideSelection();
            if (Quote != null && passage.Length != 0) Quote(passage);
        }

        void HideSelection() {
            selectionBar.Visibility = Visibility.Collapsed;
            selectionBar.Child = null;
        }

        void ShowSelection() {
            HideSelection();
            // A streaming Markdown tail may be replaced before the click. Quote the
            // passage the user actually selected, not a later (possibly empty) range.
            string passage = SelectionText();
            if (passage.Length == 0) return;
            var box = (TextBoxBase)Keyboard.FocusedElement;
            var plain = box as TextBox;
            Rect start = plain != null ? plain.GetRectFromCharacterIndex(plain.SelectionStart)
                : ((RichTextBox)box).Selection.Start.GetCharacterRect(LogicalDirection.Forward);
            Point at = start.IsEmpty ? new Point() : box.TranslatePoint(start.TopLeft, scroll);
            if (start.IsEmpty || start.Y < 0 || start.Y > box.ActualHeight || at.Y < 0 || at.Y > scroll.ActualHeight) {
                if (!box.IsMouseOver) return;
                at = Mouse.GetPosition(scroll);
                start = new Rect(at, new Size(0, box.FontSize));
            }
            var actions = Horizontal();
            if (Quote != null) {
                string label = L.T("引用", "Quote", "Citer");
                var quote = U.Button(label, () => QuoteSelection(passage),
                    L.T("引用选中的文字（Ctrl+Shift+Q）", "Quote selected text (Ctrl+Shift+Q)", "Citer le texte sélectionné (Ctrl+Maj+Q)"));
                quote.Foreground = U.Brush(Ink); quote.Height = 27; quote.Focusable = false;
                actions.Children.Add(quote);
            }
            var copy = Markdown.Copy(() => passage, L.T("复制选中的文字", "Copy selected text", "Copier le texte sélectionné"));
            copy.Focusable = false; actions.Children.Add(copy);
            selectionBar.Background = U.Brush("#303030"); selectionBar.BorderBrush = U.Brush("#555350");
            selectionBar.Child = actions; selectionBar.Margin = new Thickness(0);
            selectionBar.Visibility = Visibility.Visible;
            selectionBar.Measure(new Size(Double.PositiveInfinity, Double.PositiveInfinity));
            Size size = selectionBar.DesiredSize;
            double x = Math.Max(4, Math.Min(at.X - 4, scroll.ActualWidth - size.Width - 14));
            double y = at.Y >= size.Height + 8 ? at.Y - size.Height - 5 : at.Y + start.Height + 5;
            selectionBar.Margin = new Thickness(x, Math.Max(0, Math.Min(y, scroll.ActualHeight - size.Height)), 0, 0);
        }

        // Find is scoped to the current thread. Index the model for folded/unmounted
        // rows, then resolve the selected occurrence against the actual rendered runs.
        const int HitLimit = 2000;
        readonly Border findBar = new Border { Visibility = Visibility.Collapsed };
        readonly DispatcherTimer findTimer = new DispatcherTimer(DispatcherPriority.Background) { Interval = TimeSpan.FromMilliseconds(140) };
        readonly List<Hit> hits = new List<Hit>();
        readonly FindMarks marks = new FindMarks();
        TextBox findInput;
        TextBlock findCount;
        Button previous, next;
        IInputElement returnFocus;
        string query = "";
        int current;

        void InitFind() {
            SetRow(marks, 1); marks.Owner = this; Children.Insert(1, marks);
            Children.Add(findBar);
            findTimer.Tick += delegate { Search(false); };
            Unloaded += delegate { findTimer.Stop(); };
            PreviewKeyDown += delegate(object sender, KeyEventArgs e) {
                if (e.Key == Key.Escape) e.Handled = CloseFind();
                else if (findBar.IsVisible && (e.Key == Key.F3 || e.Key == Key.Enter && findInput.IsKeyboardFocused)) {
                    Step((Keyboard.Modifiers & ModifierKeys.Shift) == 0 ? 1 : -1); e.Handled = true;
                }
            };
        }

        void BuildFindBar(string text) {
            string title = L.T("在对话中查找", "Find in conversation", "Rechercher dans la conversation");
            var bar = U.Grid("a * a a a a");
            U.Add(bar, U.Space(U.Icon("search", 15, Gray), 9, 0, 2));
            findInput = U.Input(text); findInput.BorderThickness = new Thickness(0); findInput.Background = Brushes.Transparent;
            AutomationProperties.SetName(findInput, title);
            U.Add(bar, findInput, 1);
            var hint = Label(title); hint.IsHitTestVisible = false; hint.Margin = new Thickness(10, 0, 0, 0);
            U.Add(bar, hint, 1); U.Visible(hint, text.Length == 0);
            findCount = Label("", 12); U.Add(bar, U.Space(findCount, 4, 0, 6), 2);
            previous = U.Tool("up", L.T("上一个（Shift+Enter）", "Previous (Shift+Enter)", "Précédent (Maj+Entrée)"), () => Step(-1), 15);
            next = U.Tool("down", L.T("下一个（Enter）", "Next (Enter)", "Suivant (Entrée)"), () => Step(1), 15);
            U.Add(bar, previous, 3); U.Add(bar, next, 4);
            U.Add(bar, U.Tool("close", L.T("关闭查找（Esc）", "Close find (Esc)", "Fermer la recherche (Échap)"), delegate { CloseFind(); }, 14), 5);
            findInput.TextChanged += delegate {
                U.Visible(hint, findInput.Text.Length == 0);
                findTimer.Stop(); ScheduleFind();
            };
            findBar.Child = U.Box(bar, "#252524", 10, "#484846");
            findBar.Margin = new Thickness(12, 6, 14, 2);
            findBar.HorizontalAlignment = HorizontalAlignment.Right;
            findBar.Width = Math.Max(0, Math.Min(465, ActualWidth - 26));
            findBar.Visibility = Visibility.Visible;
            UpdateCount();
        }

        internal void FindInThread() {
            if (!Dispatcher.CheckAccess()) { Dispatcher.BeginInvoke(new Action(FindInThread)); return; }
            string selected = SelectionText().Trim();
            HideSelection();
            if (!findBar.IsKeyboardFocusWithin) returnFocus = Keyboard.FocusedElement;
            if (findBar.Visibility != Visibility.Visible) BuildFindBar(findInput == null ? "" : findInput.Text);
            if (selected.Length > 0 && selected.Length < 120 && !selected.Contains("\n") && !selected.Contains("\r")) findInput.Text = selected;
            var input = findInput;
            if (!input.Focus()) Dispatcher.BeginInvoke(DispatcherPriority.Input, new Action(delegate {
                if (input == findInput && input.IsVisible) input.Focus();
            }));
            input.SelectAll();
            Search(true);
        }

        internal bool CloseFind() {
            if (findBar.Visibility != Visibility.Visible) {
                if (!selectionBar.IsVisible) return false;
                HideSelection(); return true;
            }
            HideSelection();
            bool restore = findBar.IsKeyboardFocusWithin;
            findTimer.Stop(); findBar.Visibility = Visibility.Collapsed;
            ClearHits(); query = "";
            foreach (Row row in rows) {
                row.SearchBody = null;
                if (!row.FullOutput) continue;
                row.FullOutput = false;
                if (row.Host != null) Render(row);
            }
            if (end == rows.Count && scroll.ScrollableHeight - scroll.VerticalOffset < 1.5) following = true;
            // Do not scroll a previously selected message back into view after a long jump.
            var focus = returnFocus as UIElement;
            if (restore && focus != null && focus.IsVisible && !list.IsAncestorOf(focus)) focus.Focus();
            returnFocus = null;
            return true;
        }

        void RefreshFind() {
            if (findBar.Visibility != Visibility.Visible) return;
            bool focused = findBar.IsKeyboardFocusWithin;
            int start = findInput.SelectionStart, length = findInput.SelectionLength;
            foreach (Row row in rows) {
                row.Matches = null;
                if (row.Type == "tool") row.SearchBody = null; // localized input prefixes
            }
            BuildFindBar(findInput.Text);
            if (focused) { findInput.Focus(); findInput.Select(start, length); }
            Search(focused);
        }

        void ScheduleFind() {
            // Throttle, rather than restart on each token: a continuous stream must
            // not starve search, and must not drag the reader back to the same match.
            if (findBar.Visibility == Visibility.Visible && !findTimer.IsEnabled &&
                (query.Length != 0 || !String.IsNullOrWhiteSpace(findInput.Text))) findTimer.Start();
        }

        void ClearHits() {
            foreach (Row row in rows) row.Matches = null;
            hits.Clear(); current = 0; marks.InvalidateVisual();
        }

        void UpdateCount() {
            bool any = hits.Count > 0;
            previous.IsEnabled = next.IsEnabled = any;
            findCount.Foreground = U.Brush(any ? Gray : Red);
            findCount.Text = query.Length == 0 ? "" : !any ? L.T("无结果", "No results", "Aucun résultat") :
                L.F("{0} / {1}", "{0} of {1}", "{0} sur {1}", current + 1, hits.Count == HitLimit ? HitLimit + "+" : hits.Count.ToString());
        }

        void Search(bool jump) {
            findTimer.Stop();
            if (findBar.Visibility != Visibility.Visible) return;
            string value = findInput.Text.Trim();
            if (value != query) { ClearHits(); query = value; jump = true; }
            Hit old = hits.Count > 0 ? hits[current] : null;
            CollectHits(old);
            if (hits.Count != 0 && (jump || old == null || hits[current].Row != old.Row)) Jump();
            else if (hits.Count == 0 && end == rows.Count && scroll.ScrollableHeight - scroll.VerticalOffset < 1.5) following = true;
        }

        void CollectHits(Hit keep) {
            hits.Clear();
            if (query.Length != 0) foreach (Row row in rows) {
                if (row.Type == "reasoning" && !showReasoning) continue;
                Row latest;
                if (row.Type == "todo" && plans.TryGetValue(J.S(row.Item, "turnId"), out latest) && latest != row) continue;
                if (row.Matches == null) IndexRow(row);
                foreach (Hit hit in row.Matches) {
                    hits.Add(hit);
                    if (hits.Count == HitLimit) break;
                }
                if (hits.Count == HitLimit) break;
            }
            int index = keep == null ? -1 : hits.FindIndex(h => h.Row == keep.Row && h.Number == keep.Number);
            current = index >= 0 ? index : Math.Max(0, Math.Min(current, hits.Count - 1));
            UpdateCount(); marks.InvalidateVisual();
        }

        void Step(int delta) {
            if (findBar.IsKeyboardFocusWithin && !findInput.IsKeyboardFocused) findInput.Focus();
            bool changed = query != findInput.Text.Trim();
            if (findTimer.IsEnabled || changed) Search(false);
            if (hits.Count == 0 || changed) return;
            current = (current + delta + hits.Count) % hits.Count;
            Jump();
        }

        void Jump() {
            following = false;
            Hit hit = hits[current];
            // Reveal the enclosing row first, then an optional lazy diff or clipped log.
            for (int pass = 0; pass < 2 && hit.Target == null; pass++) {
                Row row = hit.Row;
                if (hit.Reveal != null) hit.Reveal();
                else {
                    row.Open = true;
                    if (row.Host == null) ShowPage(rows.IndexOf(row));
                    else Render(row);
                }
                row.Matches = null;
                CollectHits(hit);
                if (hits.Count == 0) return;
                hit = hits[current];
            }
            UpdateCount(); marks.InvalidateVisual();
            Dispatcher.BeginInvoke(DispatcherPriority.Loaded, new Action(delegate {
                if (hits.Count == 0 || hits[current] != hit || hit.Target == null || !hit.Target.IsVisible) return;
                Rect rect = hit.StartRect(true);
                if (rect.IsEmpty) {
                    // A large TextBox can have unformatted, off-viewport lines.
                    var text = hit.Target as TextBox;
                    if (text != null && hit.Offset < text.Text.Length) {
                        int line = text.GetLineIndexFromCharacterIndex(hit.Offset);
                        if (line >= 0) text.ScrollToLine(line);
                    }
                    hit.Target.BringIntoView();
                    return;
                }
                var box = hit.Target as TextBoxBase;
                if (box != null) {
                    if (rect.Top < 0 || rect.Bottom > box.ActualHeight) {
                        double offset = Math.Max(0, Math.Min(box.VerticalOffset + rect.Top - box.ActualHeight / 3, box.ExtentHeight - box.ViewportHeight));
                        rect.Y += box.VerticalOffset - offset;
                        box.ScrollToVerticalOffset(offset);
                    }
                    if (rect.Left < 0 || rect.Right > box.ActualWidth) box.ScrollToHorizontalOffset(Math.Max(0, box.HorizontalOffset + rect.Left - 20));
                }
                double y = hit.Target.TranslatePoint(rect.TopLeft, scroll).Y;
                if (y < 32 || y + rect.Height > scroll.ViewportHeight - 48)
                    scroll.ScrollToVerticalOffset(scroll.VerticalOffset + y - scroll.ViewportHeight / 3);
                marks.InvalidateVisual();
            }));
        }

        sealed class Hit {
            internal Row Row;
            internal int Number, Offset, Length;
            internal FrameworkElement Target;
            internal TextPointer From, To;
            internal Action Reveal;

            internal Rect StartRect(bool ensureLayout = false) {
                if (From != null) return ensureLayout || From.HasValidLayout ? From.GetCharacterRect(LogicalDirection.Forward) : Rect.Empty;
                var box = Target as TextBox;
                return box == null || Offset >= box.Text.Length ? Rect.Empty : box.GetRectFromCharacterIndex(Offset);
            }
            internal Rect EndRect() {
                if (To != null) return To.HasValidLayout ? To.GetCharacterRect(LogicalDirection.Backward) : Rect.Empty;
                var box = Target as TextBox;
                return box == null || Offset + Length > box.Text.Length ? Rect.Empty : box.GetRectFromCharacterIndex(Offset + Length - 1, true);
            }
        }

        // Paint above the text, rather than applying formatting to a FlowDocument or
        // taking the user's selection. Only measure visible matches, including inner logs.
        sealed class FindMarks : FrameworkElement {
            internal Transcript Owner;
            internal FindMarks() { IsHitTestVisible = false; ClipToBounds = true; }
            protected override void OnRender(DrawingContext dc) {
                if (Owner.hits.Count == 0) return;
                var ordinary = U.Brush("#50EAB35E"); var selected = U.Brush("#72D98B6D");
                var outline = new Pen(U.Brush(Accent), 1);
                for (int i = 0; i < Owner.hits.Count; i++) {
                    Hit hit = Owner.hits[i];
                    var target = hit.Target;
                    if (target == null || !target.IsVisible || !target.IsArrangeValid || !Owner.list.IsAncestorOf(target)) continue;
                    Point p = target.TranslatePoint(new Point(), this);
                    if (p.Y > ActualHeight || p.Y + target.ActualHeight < 0) continue;
                    Rect a = hit.StartRect();
                    if (a.IsEmpty || a.Top >= target.ActualHeight || a.Top + p.Y > ActualHeight) continue;
                    Rect b = hit.EndRect();
                    if (b.IsEmpty || b.Bottom <= 0 || b.Bottom + p.Y < 0) continue;
                    var brush = i == Owner.current ? selected : ordinary;
                    var pen = i == Owner.current ? outline : null;
                    dc.PushClip(new RectangleGeometry(new Rect(p, target.RenderSize)));
                    if (b.Top < a.Bottom - 1) {
                        dc.DrawRoundedRectangle(brush, pen, new Rect(p.X + Math.Min(a.X, b.Right), p.Y + a.Top,
                            Math.Max(2, Math.Abs(b.Right - a.X)), a.Height), 2, 2);
                    } else {
                        dc.DrawRectangle(brush, pen, new Rect(p.X + a.X, p.Y + a.Top, Math.Max(0, target.ActualWidth - a.X), a.Height));
                        if (b.Top > a.Bottom) dc.DrawRectangle(brush, pen, new Rect(p.X, p.Y + a.Bottom, target.ActualWidth, b.Top - a.Bottom));
                        dc.DrawRectangle(brush, pen, new Rect(p.X, p.Y + b.Top, Math.Max(0, b.Right), b.Height));
                    }
                    dc.Pop();
                }
            }
        }

        void MatchText(Row row, string value, FrameworkElement target = null, List<Run> runs = null, Action reveal = null) {
            int run = 0, baseOffset = 0;
            for (int from = 0; row.Matches.Count < HitLimit; ) {
                int pos = value.IndexOf(query, from, StringComparison.OrdinalIgnoreCase);
                if (pos < 0) break;
                var hit = new Hit { Row = row, Number = row.Matches.Count, Offset = pos, Length = query.Length, Target = target, Reveal = reveal };
                from = pos + query.Length;
                if (runs != null) {
                    // A Markdown span, hyperlink or syntax color is not a word boundary.
                    while (pos >= baseOffset + runs[run].Text.Length) baseOffset += runs[run++].Text.Length;
                    hit.From = runs[run].ContentStart.GetPositionAtOffset(pos - baseOffset);
                    while (from > baseOffset + runs[run].Text.Length) baseOffset += runs[run++].Text.Length;
                    hit.To = runs[run].ContentStart.GetPositionAtOffset(from - baseOffset);
                }
                row.Matches.Add(hit);
            }
        }

        static void ReadRuns(InlineCollection inlines, List<Run> runs, StringBuilder value) {
            foreach (Inline inline in inlines) {
                var run = inline as Run;
                if (run != null && run.Text.Length > 0 && (run.Tag as string) != "line-number") {
                    runs.Add(run); value.Append(run.Text);
                } else if (inline is Span) ReadRuns(((Span)inline).Inlines, runs, value);
            }
        }

        void MatchInlines(Row row, FrameworkElement view, InlineCollection inlines) {
            var runs = new List<Run>(); var value = new StringBuilder();
            ReadRuns(inlines, runs, value);
            MatchText(row, value.ToString(), view, runs);
        }

        void MatchBlocks(Row row, RichTextBox view, BlockCollection blocks) {
            foreach (Block block in blocks) {
                if (row.Matches.Count == HitLimit) return;
                if (block is Paragraph) MatchInlines(row, view, ((Paragraph)block).Inlines);
                else if (block is Table) foreach (TableRowGroup group in ((Table)block).RowGroups)
                    foreach (TableRow tr in group.Rows) foreach (TableCell cell in tr.Cells) MatchBlocks(row, view, cell.Blocks);
            }
        }

        void MatchView(Row row, UIElement view) {
            if (view == null || view.Visibility != Visibility.Visible || row.Matches.Count == HitLimit) return;
            var plain = view as TextBox;
            var rich = view as RichTextBox;
            var label = view as TextBlock;
            var border = view as Border;
            if (plain != null && plain.IsReadOnly) {
                if ((plain.Tag as string) == "folded" && row.Open != true) MatchText(row, row.Text);
                else if ((plain.Tag as string) == "output" && !row.FullOutput && row.Length > OutputLimit)
                    MatchText(row, row.Text, null, null, delegate { row.FullOutput = true; Render(row); });
                else MatchText(row, plain.Text, plain);
            } else if (rich != null) MatchBlocks(row, rich, rich.Document.Blocks);
            else if (label != null && (label.Tag as string) == "content") MatchInlines(row, label, label.Inlines);
            else if (border != null) {
                var lazy = border.Tag as DeferredDiff;
                if (lazy != null) MatchText(row, lazy.Text, null, null, lazy.Show);
                else MatchView(row, border.Child);
            } else if (view is Panel) foreach (UIElement child in ((Panel)view).Children) MatchView(row, child);
            else if (view is Button) MatchView(row, ((Button)view).Content as UIElement);
        }

        void IndexRow(Row row) {
            row.Matches = new List<Hit>();
            bool activity = row.Type == "tool" || row.Type == "reasoning" || row.Type == "compaction";
            if (row.Host != null && (!activity || row.Sink != null)) { MatchView(row, row.Host); return; }
            // No WPF tree for this part of the history. Keep the same reading order as
            // MatchView, without mounting hidden documents or indexing button captions.
            object item = row.Item;
            switch (row.Type) {
                case "reasoning": case "assistant": case "compaction":
                    if (row.SearchBody == null) row.SearchBody = Markdown.SearchText(row.Text);
                    MatchText(row, row.SearchBody); break;
                case "tool":
                    object approval = J.Get(item, "approval");
                    bool ask = J.S(item, "status") == "pending" && J.S(approval, "state") == "pending";
                    if (row.SearchBody == null) row.SearchBody = Preview(item, ask);
                    string input = row.SearchBody;
                    if (input.Length == 0 && ask && J.S(item, "kind") != "question") input = J.S(item, "title");
                    MatchText(row, input);
                    foreach (object diff in J.A(item, "diffs")) MatchText(row, J.S(diff, "diff"));
                    MatchText(row, row.Text);
                    string error = J.S(item, "error");
                    if (error.Length > 0 && !row.Tail(OutputLimit).Contains(error)) MatchText(row, error);
                    if (ask) {
                        MatchText(row, J.S(approval, "reason"));
                        foreach (object q in J.A(approval, "questions")) {
                            MatchText(row, J.S(q, "question"));
                            foreach (object option in J.A(q, "options")) {
                                MatchText(row, J.S(option, "label")); MatchText(row, J.S(option, "description"));
                            }
                        }
                    }
                    break;
                case "todo":
                    MatchText(row, J.S(item, "explanation"));
                    foreach (object task in J.A(item, "todos")) MatchText(row, J.S(task, "text")); break;
                case "user":
                    foreach (object file in J.A(item, "attachments")) MatchText(row, J.S(file, "name", J.S(file, "path")));
                    MatchText(row, row.Text); break;
                case "turn_end": MatchText(row, TurnError(item)); break;
                default: MatchText(row, row.Text); break;
            }
        }

        void Follow() {
            following = true; bottom.Visibility = Visibility.Collapsed;
            if (end < rows.Count) { ShowPage(rows.Count - 1); ScheduleFind(); }
            scroll.ScrollToEnd();
        }

        void OnScroll(object sender, ScrollChangedEventArgs e) {
            if (e.VerticalChange != 0 || e.HorizontalChange != 0) HideSelection();
            if (findBar.Visibility == Visibility.Visible) marks.InvalidateVisual();
            if (e.OriginalSource != scroll) return;
            double gap = scroll.ScrollableHeight - scroll.VerticalOffset;
            if (end < rows.Count) following = false;
            else if (gap < 1.5) { if (hits.Count == 0 && unfolding == 0) following = true; }
            else if (e.ExtentHeightChange == 0 && e.ViewportHeightChange == 0 && e.VerticalChange != 0) following = false;
            if (following && gap >= 1.5) {
                var doc = Keyboard.FocusedElement as RichTextBox;
                var text = Keyboard.FocusedElement as TextBox;
                if (Mouse.LeftButton == MouseButtonState.Pressed && scroll.IsMouseOver ||
                    doc != null && scroll.IsAncestorOf(doc) && doc.Selection != null && !doc.Selection.IsEmpty ||
                    text != null && scroll.IsAncestorOf(text) && text.SelectionLength > 0) following = false;
                else scroll.ScrollToEnd();
            }
            U.Visible(bottom, end < rows.Count || !following && gap > 60);
        }

        // A document/text box has its own scroll host. At either limit hand the wheel back
        // to the transcript, instead of swallowing it over every selectable paragraph.
        void Wheel(object sender, MouseWheelEventArgs e) {
            DependencyObject hit = e.OriginalSource as DependencyObject;
            while (hit != null && hit != scroll) {
                var inner = hit as ScrollViewer;
                if (inner != null && (e.Delta > 0 ? inner.VerticalOffset > 0 : inner.ScrollableHeight > inner.VerticalOffset)) return;
                var editor = hit as TextBoxBase;
                if (editor != null && (e.Delta > 0 ? editor.VerticalOffset > 0 : editor.ExtentHeight > editor.VerticalOffset + editor.ViewportHeight)) return;
                var content = hit as FrameworkContentElement;
                hit = content != null ? content.Parent : hit is Visual ? VisualTreeHelper.GetParent(hit) : null;
            }
            if (e.Delta > 0 && scroll.ScrollableHeight > 0) following = false;
            Glide.By(scroll, -e.Delta * .8);
            e.Handled = true;
        }

        internal void ShowItems(string threadId, object[] items) {
            if (!Dispatcher.CheckAccess()) { Dispatcher.BeginInvoke(new Action(() => ShowItems(threadId, items))); return; }
            if (thread != threadId) {
                returnFocus = null; HideSelection(); CloseFind();
                findBar.Child = null; findInput = null;
            }
            bool same = thread == threadId && rows.Count > 0;
            bool browsing = same && end < rows.Count;
            int visible = same ? Math.Max(PageSize, end - first) : PageSize;
            string startId = same && !following && first < rows.Count ? rows[first].Id : null;
            thread = threadId; frame.Stop(); pending.Clear();
            var old = same ? new Dictionary<string, Row>(index) : null;
            if (!same) { list.Children.Clear(); following = true; bottom.Visibility = Visibility.Collapsed; }
            rows.Clear(); index.Clear(); plans.Clear();
            int anchor = -1;
            if (items != null) foreach (object item in items) {
                string id = J.S(item, "id");
                if (id.Length == 0 || J.S(item, "threadId", threadId) != threadId || index.ContainsKey(id)) continue;
                Row row;
                if (old == null || !old.TryGetValue(id, out row)) row = new Row();
                if (id == startId) anchor = rows.Count;
                Replace(row, item);
                rows.Add(row); index.Add(id, row); TrackPlan(row);
            }
            first = anchor >= 0 ? anchor : Math.Max(0, rows.Count - visible);
            end = browsing && anchor >= 0 ? Math.Min(rows.Count, first + visible) : rows.Count;
            if (same) {
                // A disconnected visual must not keep an editor, output sink or timer alive.
                foreach (Row row in old.Values) if (row.Host != null && !index.ContainsKey(row.Id)) {
                    list.Children.Remove(row.Host); row.Unmount();
                }
                for (int i = 0; i < rows.Count; i++) if ((i < first || i >= end) && rows[i].Host != null) {
                    list.Children.Remove(rows[i].Host); rows[i].Unmount();
                }
            }
            // Reconcile by id, including a snapshot after item_del. Reuse unchanged controls,
            // their selection and any open tool instead of rebuilding the conversation.
            for (int i = first; i < end; i++) {
                Row row = rows[i]; int at = i - first;
                if (row.Host == null) Mount(row);
                if (at < list.Children.Count && list.Children[at] == row.Host) continue;
                if (row.Host.Parent == list) list.Children.Remove(row.Host);
                list.Children.Insert(at, row.Host);
            }
            while (list.Children.Count > end - first) list.Children.RemoveAt(list.Children.Count - 1);
            PageLabels();
            ScheduleFind();
            if (following) Follow();
            if (!same && rows.Count > 0) Motion.In(column, Motion.View);
        }

        // Reconnecting deserializes a new set of dictionaries, even for unchanged rows.
        // Compare only mounted records; do not serialize a long history just to diff it.
        static bool SameData(object a, object b) {
            if (Object.Equals(a, b)) return true;
            var left = a as IDictionary<string, object>;
            var right = b as IDictionary<string, object>;
            if (left != null && right != null) {
                if (left.Count != right.Count) return false;
                foreach (var pair in left) {
                    object other;
                    if (!right.TryGetValue(pair.Key, out other) || !SameData(pair.Value, other)) return false;
                }
                return true;
            }
            object[] x = a as object[], y = b as object[];
            if (x == null || y == null || x.Length != y.Length) return false;
            for (int i = 0; i < x.Length; i++) if (!SameData(x[i], y[i])) return false;
            return true;
        }

        void Replace(Row row, object item) {
            if (row.Host == null) { row.Set(item); return; }
            if (row.Extra == null && SameData(row.Item, item)) return;
            pending.Remove(row);
            if (row.Document != null && J.S(item, "type") == "assistant" &&
                J.S(row.Item, "phase") == J.S(item, "phase")) {
                // A final snapshot often just flushes a few more tokens and clears
                // streaming. Keep the existing text selection and all completed blocks.
                string text = J.S(item, "text");
                int shown = row.Body.Length + row.Sent;
                if (text.Length >= shown && text.StartsWith(row.Body, StringComparison.Ordinal) &&
                    (row.Sent == 0 || String.CompareOrdinal(text, row.Body.Length, row.Extra.ToString(0, row.Sent), 0, row.Sent) == 0)) {
                    bool streaming = J.B(item, "streaming");
                    row.Set(item); row.Sink = row.Document.Append;
                    if (text.Length > shown) row.Document.Append(text.Substring(shown));
                    if (!streaming) row.Document.Finish();
                    row.Streaming.Visibility = streaming ? Visibility.Visible : Visibility.Collapsed;
                    return;
                }
            }
            row.Set(item); Render(row);
        }

        void PageLabels() {
            earlier.Visibility = first == 0 ? Visibility.Collapsed : Visibility.Visible;
            earlier.Content = L.F("加载更早的消息  ·  剩余 {0} 条", "Load earlier messages  ·  {0} left", "Charger les messages précédents  ·  Reste : {0}", first);
            U.Visible(later, end < rows.Count);
            later.Content = L.F("加载较新的消息  ·  剩余 {0} 条", "Load newer messages  ·  {0} left", "Charger les messages suivants  ·  Reste : {0}", rows.Count - end);
            U.Visible(bottom, end < rows.Count || !following && scroll.ScrollableHeight - scroll.VerticalOffset > 60);
        }

        void LoadEarlier() {
            if (first == 0) return;
            following = false;
            var anchor = rows[first].Host;
            double y = anchor.TranslatePoint(new Point(), scroll).Y;
            int start = Math.Max(0, first - PageSize);
            while (first > start) {
                Row row = rows[--first]; Mount(row); list.Children.Insert(0, row.Host);
            }
            PageLabels(); KeepPosition(anchor, y); ScheduleFind();
        }

        void LoadLater() {
            int until = Math.Min(end + PageSize, rows.Count);
            while (end < until) {
                Row row = rows[end++]; Mount(row); list.Children.Add(row.Host);
            }
            PageLabels(); ScheduleFind();
        }

        // A hit in a long import should not create thousands of controls. Deltas still
        // accumulate on every Row while its view is away, just as for earlier history.
        void ShowPage(int at) {
            for (int i = first; i < end; i++) rows[i].Unmount();
            list.Children.Clear();
            first = Math.Max(0, Math.Min(at - PageSize / 2, rows.Count - PageSize));
            end = Math.Min(first + PageSize, rows.Count);
            for (int i = first; i < end; i++) { Mount(rows[i]); list.Children.Add(rows[i].Host); }
            PageLabels();
        }

        void KeepPosition(Border anchor, double y) {
            Dispatcher.BeginInvoke(DispatcherPriority.Loaded, new Action(delegate {
                if (!following && anchor.Parent == list)
                    scroll.ScrollToVerticalOffset(scroll.VerticalOffset + anchor.TranslatePoint(new Point(), scroll).Y - y);
            }));
        }

        internal void Update(object item) {
            if (!Dispatcher.CheckAccess()) { Dispatcher.BeginInvoke(new Action(() => Update(item))); return; }
            string id = J.S(item, "id");
            if (id.Length == 0 || J.S(item, "threadId", thread) != thread) return;
            ScheduleFind();
            Row row;
            if (index.TryGetValue(id, out row)) {
                Replace(row, item);
                return;
            }
            bool atTail = end == rows.Count;
            row = new Row(); row.Set(item); rows.Add(row); index.Add(id, row); TrackPlan(row);
            if (!atTail) { PageLabels(); return; }
            end++; Mount(row); list.Children.Add(row.Host);
            // Whatever joins the end of a live conversation arrives; paging, a stream being
            // updated and a reconnect never replay it.
            if (following && row.Host.Visibility == Visibility.Visible) Motion.In(row.Host, row.Type == "user" ? Motion.Sent : Motion.Item);
            // A long live session must not quietly undo the history window.
            if (following && list.Children.Count > PageSize * 3) {
                for (int i = 0; i < PageSize; i++) {
                    Row head = rows[first];
                    if (J.S(J.Get(head.Item, "approval"), "state") == "pending") break;
                    list.Children.RemoveAt(0); head.Unmount(); first++;
                }
                PageLabels();
            }
        }

        internal void Append(string itemId, string field, string delta) {
            if (String.IsNullOrEmpty(itemId) || String.IsNullOrEmpty(delta)) return;
            if (!Dispatcher.CheckAccess()) { Dispatcher.BeginInvoke(new Action(() => Append(itemId, field, delta))); return; }
            Row row;
            if (!index.TryGetValue(itemId, out row) || field != (row.Type == "tool" ? "output" : "text")) return;
            if (row.Extra == null) row.Extra = new StringBuilder();
            row.Extra.Append(delta); row.Matches = null;
            if (row.Type != "tool") row.SearchBody = null;
            ScheduleFind();
            if (row.Sink == null) return;
            pending.Add(row);
            if (!frame.IsEnabled) frame.Start();
        }

        void Flush(object sender, EventArgs args) {
            frame.Stop();
            foreach (Row row in pending) {
                if (row.Sink == null || row.Extra == null || row.Sent == row.Extra.Length) continue;
                int start = row.Sent; row.Sent = row.Extra.Length;
                row.Sink(row.Extra.ToString(start, row.Sent - start));
                row.Matches = null; ScheduleFind();
            }
            pending.Clear();
        }

        // Some engines update one plan, others emit a new item for every check mark.
        // Preserve the ids for future snapshots, but only show the latest plan per turn.
        void TrackPlan(Row row) {
            if (row.Type != "todo") return;
            string turn = J.S(row.Item, "turnId");
            if (turn.Length == 0) return;
            Row last;
            if (plans.TryGetValue(turn, out last) && last.Host != null) last.Host.Visibility = Visibility.Collapsed;
            plans[turn] = row;
            if (row.Host != null) row.Host.Visibility = Visibility.Visible;
        }

        void Mount(Row row) {
            row.Host = new Border { Tag = row.Id };
            Render(row);
        }

        void Render(Row row) {
            row.Sink = null; row.Sent = row.Extra == null ? 0 : row.Extra.Length;
            row.Matches = null; row.Document = null; row.Streaming = null;
            object item = row.Item;
            row.Host.Margin = new Thickness(0, 6, 0, 6);
            FrameworkElement content;
            switch (row.Type) {
                case "user":
                    row.Host.Margin = new Thickness(0, 10, 0, 4);
                    content = User(row); break;
                case "assistant":
                    row.Host.Margin = new Thickness(0, 10, 0, 4);
                    content = Assistant(row); break;
                case "tool": case "reasoning": case "compaction":
                    row.Host.Margin = new Thickness(0);
                    content = Activity(row); break;
                case "todo":
                    Row latest;
                    if (plans.TryGetValue(J.S(item, "turnId"), out latest) && latest != row) row.Host.Visibility = Visibility.Collapsed;
                    content = Plan(item); break;
                case "turn_end":
                    row.Host.Margin = new Thickness(0, 0, 0, 18);
                    content = End(item); break;
                case "notice":
                    string level = J.S(item, "level");
                    content = Notice(row.Text, level == "error" ? Red : level == "warn" ? Accent : Gray, J.S(item, "code")); break;
                default: content = Plain(row.Text, Gray); break;
            }
            row.Host.Child = content;
            if (row.Type=="reasoning") U.Visible(row.Host,showReasoning);
        }

        static StackPanel Horizontal() {
            return new StackPanel { Orientation = Orientation.Horizontal, VerticalAlignment = VerticalAlignment.Center };
        }

        static TextBlock Label(string value, double size = 13, string color = Gray, bool strong = false) {
            var t = U.Text(value, size, color, strong); t.TextTrimming = TextTrimming.CharacterEllipsis; return t;
        }

        static Border Card(UIElement child, string bg = "#222222", string edge = Line) {
            return new Border { Background = U.Brush(bg), BorderBrush = U.Brush(edge), BorderThickness = new Thickness(1),
                Padding = new Thickness(14, 11, 14, 11), CornerRadius = new CornerRadius(12), Child = child };
        }

        static string Time(object item) {
            long ts = J.N(item, "ts");
            if (ts <= 0 || ts >= 253402300799999L) return "";
            return DateTimeOffset.FromUnixTimeMilliseconds(ts).LocalDateTime.ToString("HH:mm");
        }

        static string Duration(object item) {
            long ms = J.N(item, "durationMs", -1);
            if (ms < 0) return "";
            if (ms < 1000) return L.T("< 1 秒", "< 1 s", "< 1 s");
            long seconds = ms / 1000;
            if (seconds < 60) return L.F("{0} 秒", "{0} s", "{0} s", seconds);
            if (seconds < 3600) return L.F("{0} 分 {1} 秒", "{0} min {1} s", "{0} min {1} s", seconds / 60, seconds % 60);
            return L.F("{0} 小时 {1} 分", "{0} h {1} min", "{0} h {1} min", seconds / 3600, seconds / 60 % 60);
        }

        void FileClicked(string path) {
            if (!String.IsNullOrWhiteSpace(path) && OpenFile != null) OpenFile(path);
        }

        Button FileButton(string path, string name, object attachment=null) {
            var button = U.Button(null, delegate {
                if (attachment!=null && OpenAttachment!=null) OpenAttachment(attachment);
                else FileClicked(path);
            }, path);
            button.IsEnabled = !String.IsNullOrWhiteSpace(path);
            button.HorizontalContentAlignment = HorizontalAlignment.Stretch;
            var line = new DockPanel();
            var icon = U.Icon("file", 14, Gray); icon.Margin = new Thickness(0, 0, 7, 0); line.Children.Add(icon);
            var caption = Label(name, 13, Ink);
            if (attachment != null) caption.Tag = "content";
            line.Children.Add(caption); button.Content = line;
            return button;
        }

        FrameworkElement User(Row row) {
            object item = row.Item;
            var grid = new Grid();
            grid.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(1, GridUnitType.Star) });
            grid.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(4, GridUnitType.Star) });
            var panel = new StackPanel { HorizontalAlignment = HorizontalAlignment.Right };
            SetColumn(panel, 1); grid.Children.Add(panel);
            var attachments = J.A(item, "attachments");
            if (attachments.Length != 0) {
                var files = new WrapPanel { HorizontalAlignment = HorizontalAlignment.Right };
                foreach (object file in attachments) {
                    string path = J.S(file, "path");
                    var b = FileButton(path, J.S(file, "name", path), file); b.Background = U.Brush("#292929");
                    b.MaxWidth = 220; b.Margin = new Thickness(4, 0, 0, 6); files.Children.Add(b);
                }
                panel.Children.Add(files);
            }
            if (row.Length > 0) {
                string value = row.Text;
                int at = Math.Min(1400, value.Length), lines = 0;
                for (int i = 0; i < at; i++) if (value[i] == '\n' && ++lines >= 10) at = i;
                if (at < value.Length && at > 0 && Char.IsHighSurrogate(value[at - 1])) at--;
                bool cut = at < value.Length;
                string shortText = cut ? value.Substring(0, at).TrimEnd() + "…" : value;
                var message = Plain(row.Open == true ? value : shortText);
                var inside = new StackPanel(); inside.Children.Add(message);
                if (cut) {
                    message.Tag = "folded";
                    string less = L.T("收起", "Collapse", "Réduire"), more = L.T("展开全文", "Show full message", "Afficher tout le message");
                    var toggle = U.Button(row.Open == true ? less : more, null);
                    toggle.HorizontalAlignment = HorizontalAlignment.Right; toggle.Foreground = U.Brush("#DAB6A5"); toggle.Height = 24;
                    toggle.Click += delegate {
                        row.Open = row.Open != true; message.Text = row.Open.Value ? value : shortText;
                        toggle.Content = row.Open.Value ? less : more;
                        AutomationProperties.SetName(toggle, (string)toggle.Content);
                        row.Matches = null; ScheduleFind();
                    };
                    inside.Children.Add(toggle);
                }
                panel.Children.Add(new Border { CornerRadius = new CornerRadius(14, 14, 5, 14), Padding = new Thickness(14, 10, 14, 11),
                    HorizontalAlignment = HorizontalAlignment.Right, Child = inside, Background = U.Brush("#30302F") });
            }
            var foot = Horizontal(); foot.HorizontalAlignment = HorizontalAlignment.Right;
            bool steered = J.B(item, "steered");
            if (steered) foot.Children.Add(Label(L.T("执行中补充", "Added mid-turn", "Ajouté en cours de tour"), 12));
            var actions = Horizontal(); actions.Children.Add(Label((steered ? "  ·  " : "") + Time(item), 12));
            actions.Children.Add(Branch(row));
            actions.Children.Add(U.Tool("history", L.T("查看这一轮之前的文件检查点", "View the file checkpoint before this turn", "Voir le point de contrôle des fichiers avant ce tour"),
                delegate { if (RestoreItem != null) RestoreItem(row.Id); }, 14));
            if (row.Length > 0) actions.Children.Add(Markdown.Copy(() => row.Text, L.T("复制消息", "Copy message", "Copier le message")));
            foot.Children.Add(actions); foot.Margin = new Thickness(0, 2, -3, 0);
            MessageActions(panel, actions);
            panel.Children.Add(foot); return grid;
        }

        Button Branch(Row row) {
            return U.Tool("branch", L.T("从这一轮创建分支", "Branch from this turn", "Créer une branche à partir de ce tour"),
                delegate { if (ForkItem != null) ForkItem(row.Id); }, 14);
        }

        static void MessageActions(StackPanel panel, StackPanel actions) {
            panel.Background = Brushes.Transparent;
            foreach (UIElement child in actions.Children) {
                var button = child as Button;
                if (button != null) { button.Width = 27; button.Height = 24; }
            }
            Markdown.OnHover(panel, actions);
        }

        FrameworkElement Assistant(Row row) {
            bool streaming = J.B(row.Item, "streaming");
            var panel = new StackPanel();
            row.Document = new Markdown(row.Text, FileClicked, streaming);
            panel.Children.Add(row.Document); row.Sink = row.Document.Append;
            var foot = Horizontal(); foot.Margin = new Thickness(-4, 2, 0, 0);
            var writing = Label(L.T("正在生成…", "Generating…", "Génération…"), 12.5, Accent);
            writing.Margin = new Thickness(5, 0, 7, 0); Motion.Shimmer(writing, true); row.Streaming = writing;
            U.Visible(row.Streaming, streaming); foot.Children.Add(row.Streaming);
            var actions = Horizontal();
            actions.Children.Add(Markdown.Copy(() => row.Text, L.T("复制回答（Markdown）", "Copy response as Markdown", "Copier la réponse en Markdown")));
            actions.Children.Add(Branch(row)); foot.Children.Add(actions);
            MessageActions(panel, actions);
            panel.Children.Add(foot); return panel;
        }

        static FrameworkElement Notice(string message, string color, string code = "") {
            var note = Plain(message, color == Gray ? "#B8B8B5" : color);
            if (code.Length > 0) note.ToolTip = code;
            return new Border { BorderBrush = U.Brush(color == Gray ? "#484846" : color), BorderThickness = new Thickness(2, 0, 0, 0),
                Margin = new Thickness(0, 3, 0, 3), Padding = new Thickness(10, 3, 4, 3), Child = note };
        }

        static string TurnError(object item) {
            string error = J.S(item, "error");
            if (error == "NO_MODEL") return L.T("尚未配置模型。请在设置中添加可用的模型后重试。",
                "No model is configured. Add a model in Settings and try again.",
                "Aucun modèle configuré. Ajoutez un modèle dans les paramètres, puis réessayez.");
            if (error == "RUNTIME_OFF") return L.T("当前运行环境已停用，请切换模型或在设置中启用对应的运行环境。",
                "This runtime is disabled. Switch models or enable the runtime in Settings.",
                "Cet environnement d’exécution est désactivé. Changez de modèle ou activez-le dans les paramètres.");
            return error.Length == 0 && J.S(item, "status") == "failed" ? L.T("本轮执行失败，请重试。", "This turn failed. Try again.", "Ce tour a échoué. Réessayez.") : error;
        }

        static FrameworkElement End(object item) {
            var panel = new StackPanel(); string status = J.S(item, "status"), error = TurnError(item);
            bool stopped = status == "interrupted" || status == "cancelled";
            if (error.Length > 0) panel.Children.Add(Notice(error, stopped ? Accent : Red));
            string time = Duration(item);
            string summary = stopped ? L.T("已中断", "Interrupted", "Interrompu") : status == "failed" ? L.T("执行失败", "Failed", "Échec") : L.T("已完成", "Completed", "Terminé");
            string title = time.Length == 0 ? summary : summary + "  ·  " + time;
            string model = J.S(item, "model");
            string tint = stopped ? Accent : status == "failed" ? Red : Gray;
            var label = Label(title + (model.Length == 0 ? "" : "  ·  " + model), 12.5, tint);
            object usage = J.Get(item, "usage");
            string tip = (Time(item) + "  " + J.S(item, "providerName") + "  " + model).Trim();
            if (usage != null) tip += "\n" + L.F("输入 {0}  ·  输出 {1} tokens", "Input: {0}  ·  Output: {1} tokens", "Entrée : {0}  ·  Sortie : {1} jetons",
                J.N(usage, "inputTokens").ToString("N0"), J.N(usage, "outputTokens").ToString("N0"));
            if (tip.Length != 0) label.ToolTip = tip;
            var foot = new DockPanel { Margin = new Thickness(0, 2, 0, 4) };
            foot.Children.Add(U.Space(U.Icon(stopped || status == "failed" ? "stop" : "check", 13, tint), 0, 0, 6));
            foot.Children.Add(label);
            foot.Children.Add(new Border { Height = 1, Margin = new Thickness(12, 0, 0, 0), Background = U.Brush(Line) });
            panel.Children.Add(foot); return panel;
        }

        static FrameworkElement Plan(object item) {
            var list = new StackPanel(); var tasks = J.A(item, "todos");
            int done = 0; var title = Label("", 13, Ink, true); title.Margin = new Thickness(0, 0, 0, 6);
            list.Children.Add(title);
            string explanation = J.S(item, "explanation");
            if (explanation.Length > 0) list.Children.Add(U.Space(Plain(explanation, Gray), -2, 0, 0, 6));
            foreach (object task in tasks) {
                string state = J.S(task, "status"); bool complete = state == "completed", current = state == "in_progress";
                if (complete) done++;
                var line = new DockPanel { Margin = new Thickness(0, 3, 0, 3) };
                FrameworkElement mark = complete ? U.Icon("check", 15, Green) : Label(current ? "●" : "○", 13, current ? Accent : Gray);
                mark.VerticalAlignment = VerticalAlignment.Top; mark.Margin = new Thickness(0, 2, 8, 0); mark.Width = 15; line.Children.Add(mark);
                var text = ProseBlock(J.S(task, "text"), complete ? Gray : Ink, current);
                if (complete) text.TextDecorations = TextDecorations.Strikethrough;
                line.Children.Add(text); list.Children.Add(line);
            }
            title.Text = L.F("计划   {0} / {1}", "Plan   {0} / {1}", "Plan   {0} / {1}", done, tasks.Length);
            return Card(list);
        }

        static string ToolName(object item) {
            switch (J.S(item, "kind")) {
                case "shell": return J.B(item, "background") ? L.T("终端", "Terminal", "Terminal") : L.T("运行命令", "Run command", "Exécuter une commande");
                case "read": return L.T("读取", "Read", "Lecture"); case "list": return L.T("列出目录", "List directory", "Lister le répertoire");
                case "edit": return L.T("编辑", "Edit", "Modification"); case "write": return L.T("写入", "Write", "Écriture");
                case "patch": return L.T("应用补丁", "Apply patch", "Appliquer un correctif"); case "delete": return L.T("删除", "Delete", "Suppression");
                case "search": return L.T("搜索", "Search", "Recherche"); case "glob": return L.T("查找文件", "Find files", "Chercher des fichiers");
                case "fetch": return L.T("获取网页", "Fetch page", "Charger une page web"); case "web_search": return L.T("搜索网页", "Search the web", "Rechercher sur le Web");
                case "task": return L.T("子任务", "Subtask", "Sous-tâche"); case "todo": return L.T("更新计划", "Update plan", "Mettre à jour le plan");
                case "question": return L.T("提问", "Question", "Question"); case "think": return L.T("思考", "Reasoning", "Réflexion");
                case "image": return L.T("图像", "Image", "Image"); case "goal": return L.T("目标", "Goal", "Objectif");
                case "mcp": return J.S(item, "source", "MCP");
                default: return L.T("工具", "Tool", "Outil");
            }
        }

        static string ToolIcon(string kind) {
            switch (kind) {
                case "shell": return "terminal";
                case "read": case "list": case "image": return "file";
                case "write": case "patch": case "edit": return "edit";
                case "search": case "glob": case "web_search": return "search";
                case "todo": return "check";
                default: return "code";
            }
        }

        static StackPanel Stats(long added, long removed) {
            var stats = Horizontal(); stats.Margin = new Thickness(6, 0, 5, 0);
            stats.Children.Add(Label("+" + added, 12, Green));
            stats.Children.Add(Label("  −" + removed, 12, Red)); return stats;
        }

        static string SingleLine(string value) {
            if (value.Length > 250) value = value.Substring(0, 249) + "…";
            return value.Replace('\n', ' ').Replace('\r', ' ').Trim();
        }

        static string CompactText(object item) {
            string summary = J.S(item, "summary"), note = J.S(item, "note");
            return summary.Length == 0 ? note : note.Length == 0 ? summary : summary + "\n\n" + note;
        }

        FrameworkElement Activity(Row row) {
            object item = row.Item, approval = J.Get(item, "approval");
            string status = J.S(item, "status"), kind = J.S(item, "kind");
            bool tool = row.Type == "tool", compact = row.Type == "compaction";
            bool ask = status == "pending" && J.S(approval, "state") == "pending";
            bool failed = status == "failed", running = status == "running";
            bool answer = kind == "question" && status == "completed" && row.Length != 0;
            string name = tool ? ToolName(item) : !compact ? L.T("思考", "Reasoning", "Réflexion") :
                J.B(item, "auto") ? L.T("自动压缩上下文", "Auto-compact context", "Compression automatique du contexte") :
                L.T("压缩上下文", "Compact context", "Compression du contexte");
            string title = SingleLine(J.S(item, "title", J.S(item, "name")));
            string note = J.S(item, "note");
            string badge = "", tint = Gray;
            if (ask) { badge = kind == "question" ? L.T("等待回答", "Awaiting answer", "En attente de réponse") : L.T("等待审批", "Awaiting approval", "En attente d’autorisation"); tint = Accent; }
            else if (running || J.B(item, "streaming")) {
                badge = tool ? L.T("运行中", "Running", "En cours") : compact ?
                    L.T("压缩中…", "Compacting…", "Compression…") : L.T("思考中…", "Thinking…", "Réflexion…");
                tint = Accent;
            }
            else if (failed) { badge = J.Get(item, "exitCode") == null ? L.T("失败", "Failed", "Échec") :
                L.F("失败 · 退出码 {0}", "Failed · Exit code {0}", "Échec · Code de sortie {0}", J.S(item, "exitCode")); tint = Red; }
            else if (J.S(approval, "decidedBy") == "timeout") badge = L.T("已超时跳过", "Skipped after timeout", "Ignoré après expiration du délai");
            else if (status == "cancelled") badge = L.T("已取消", "Canceled", "Annulé");
            else if (J.S(approval, "state") == "expired") badge = L.T("已过期", "Expired", "Expiré");
            else if (status == "declined" || J.S(approval, "state") == "denied") badge = kind == "question" ? L.T("已跳过", "Skipped", "Ignoré") : L.T("已拒绝", "Denied", "Refusé");
            else if (status == "pending" && J.S(approval, "state") != "approved") { badge = L.T("等待中", "Waiting", "En attente"); tint = Accent; }
            else if (answer) badge = L.T("已回答", "Answered", "Réponse envoyée");
            else if (J.S(approval, "state") == "approved") badge = L.T("已批准", "Approved", "Autorisé");
            else if (compact && note.IndexOf("failed", StringComparison.OrdinalIgnoreCase) >= 0) { badge = L.T("压缩失败", "Compaction failed", "Échec de la compression"); tint = Red; }
            else if (compact && note.IndexOf("interrupted", StringComparison.OrdinalIgnoreCase) >= 0) { badge = L.T("已中断", "Interrupted", "Interrompu"); tint = Accent; }
            else if (compact) badge = L.T("已压缩", "Compacted", "Compressé");
            else badge = Duration(item);

            var shell = new StackPanel();
            var top = new DockPanel(); shell.Children.Add(top);
            if (running && tool) {
                var stop = U.Button(null, null, L.T("停止此工具，保留当前对话", "Stop this tool without ending the conversation", "Arrêter cet outil sans terminer la conversation"));
                stop.Content = U.Icon("stop", 14, Red); stop.Width = 28; stop.Height = 27; stop.Padding = new Thickness(0);
                stop.Click += delegate {
                    if (row.Host == null || row.Host.Parent != list || row.Item != item) return;
                    SendAction(stop, null, delegate {
                        if (StopItem == null) throw new InvalidOperationException(L.T("停止操作不可用", "This tool cannot be stopped", "Impossible d’arrêter cet outil"));
                        StopItem(row.Id);
                    });
                };
                DockPanel.SetDock(stop, Dock.Right); top.Children.Add(stop);
            }
            var button = U.Button(null, null, name + (title.Length > 0 ? " · " + title : ""));
            button.Height = Double.NaN; button.MinHeight = 29; button.Padding = new Thickness(5, 0, 4, 0); button.Margin = new Thickness(-5, 0, -3, 0);
            button.HorizontalContentAlignment = HorizontalAlignment.Stretch; top.Children.Add(button);
            var head = new DockPanel(); button.Content = head;
            var icon = U.Icon(tool ? ToolIcon(kind) : compact ? "refresh" : "code", 14, tint);
            icon.Margin = new Thickness(0, 0, 7, 0); head.Children.Add(icon);
            var label = Label(name, 13.5, failed ? Red : "#C1C1BE", true); label.MaxWidth = 240; head.Children.Add(label);
            // What is still going on has a highlight passing over its name.
            if (!ask && (running || J.B(item, "streaming"))) Motion.Shimmer(label, true);
            var turn = new RotateTransform();
            var chevron = new Border { Margin = new Thickness(6, 0, 0, 0), RenderTransformOrigin = new Point(.5, .5), RenderTransform = turn };
            Markdown.OnHover(button, chevron);
            DockPanel.SetDock(chevron, Dock.Right); head.Children.Add(chevron);
            if (badge.Length > 0) {
                var state = Label(badge, 12.5, tint); state.Margin = new Thickness(6, 0, 0, 0);
                string by = J.S(approval, "decidedBy");
                if (by.Length > 0 && by != "timeout") state.ToolTip = by;
                DockPanel.SetDock(state, Dock.Right); head.Children.Add(state);
            }
            long added = 0, removed = 0;
            foreach (object diff in J.A(item, "diffs")) { added += J.N(diff, "added"); removed += J.N(diff, "removed"); }
            if (added != 0 || removed != 0) {
                var stats = Stats(added, removed); DockPanel.SetDock(stats, Dock.Right); head.Children.Add(stats);
            }
            var summary = Label(title, 13, Gray); summary.Margin = new Thickness(9, 0, 0, 0);
            if (kind == "shell") { summary.FontFamily = U.CodeFont; summary.FontSize = U.CodeSize; }
            head.Children.Add(summary);
            var body = new Border { BorderThickness = new Thickness(1, 0, 0, 0), BorderBrush = U.Brush(Line),
                Padding = new Thickness(14, 0, 0, 0), Margin = new Thickness(7, 5, 0, 9) };
            bool has = tool || row.Length != 0 || J.B(item, "streaming");
            bool expanded = ask || (row.Open ?? (failed || answer || compact && tint == Red));
            // The body opens and closes in height under a chevron that turns; what it held
            // is let go once it has closed.
            var fold = new Reveal(body, false); shell.Children.Add(fold);
            if (!has || ask) { button.Cursor = Cursors.Arrow; button.Focusable = false; }
            else chevron.Child = U.Icon("right", 13, Gray);
            Action<bool> show = delegate(bool moving) {
                if (moving) Motion.To(turn, RotateTransform.AngleProperty, expanded ? 90 : 0, Motion.Med, Motion.Out); else turn.Angle = expanded ? 90 : 0;
                row.Sink = null; row.Sent = row.Extra == null ? 0 : row.Extra.Length;
                if (!expanded || !has) { fold.Set(false, moving, delegate { body.Child = null; }); return; }
                if (tool) body.Child = ToolBody(row, ask, answer);
                else {
                    var document = new Markdown(row.Text, FileClicked, J.B(item, "streaming"), true);
                    row.Sink = document.Append; body.Child = document;
                }
                fold.Set(true, moving);
                if (moving) Motion.In(body, Motion.Body);
            };
            if (has && !ask) button.Click += delegate {
                expanded = !expanded; row.Open = expanded;
                // A row opened by hand grows downwards where it is, its heading staying under
                // the pointer. A viewer sent to its end stays glued there as the content grows
                // (the request is kept, not the offset), so it is given the offset it has; and
                // the first sliver of new height must not be taken for "still at the end".
                if (expanded && scroll.ScrollableHeight > 0) {
                    following = false; scroll.ScrollToVerticalOffset(scroll.VerticalOffset);
                    unfolding++; Motion.After(Motion.Slow + 60, delegate { unfolding--; });
                }
                show(true); row.Matches = null; ScheduleFind();
            };
            show(false);
            if (ask) {
                if (row.Request == null || !SameData(approval, row.RequestData)) {
                    row.Request = RequestCard(row, approval); row.RequestData = approval;
                    Motion.In(row.Request, Motion.Approval);
                }
                var old = row.Request.Parent as Panel;
                if (old != null) old.Children.Remove(row.Request);
                shell.Children.Add(row.Request);
            } else { row.Request = null; row.RequestData = null; }
            return shell;
        }

        static string ToolFile(object item) {
            string kind = J.S(item, "kind");
            if (kind != "read" && kind != "edit" && kind != "write" && kind != "delete") return "";
            object input = J.Get(item, "input");
            return J.S(input, "file_path", J.S(input, "path", J.S(input, "filePath", J.S(input, "notebook_path"))));
        }

        static string Preview(object item, bool ask) {
            object input = J.Get(item, "input"); if (input == null) return "";
            string kind = J.S(item, "kind");
            if (input is string) return (string)input;
            if (kind == "shell" && J.Get(input, "command") is string && !ask) return J.S(input, "command");
            if (!ask && J.A(item, "diffs").Length > 0) return "";
            if (kind == "write" && (!ask || ToolFile(item).Length != 0) && J.Get(input, "content") is string) return J.S(input, "content");
            if (kind == "patch" && J.Get(input, "input") is string) return J.S(input, "input");
            if (kind == "question") return "";
            if (kind == "shell" && ask && J.Get(input, "command") is string) {
                string command = J.S(input, "command"), cwd = J.S(input, "cwd", J.S(input, "workdir"));
                return cwd.Length == 0 ? command : L.F("工作目录：{0}\n{1}", "Working directory: {0}\n{1}", "Répertoire de travail : {0}\n{1}", cwd, command);
            }
            try { string raw = J.Json(input); return raw == "{}" ? "" : raw; }
            catch (Exception) { return L.T("无法显示工具参数。", "Could not display tool arguments.", "Impossible d’afficher les paramètres de l’outil."); }
        }

        sealed class DeferredDiff {
            internal string Text;
            internal Action Show;
        }

        FrameworkElement ToolBody(Row row, bool ask, bool answer) {
            var panel = new StackPanel(); object item = row.Item;
            string kind = J.S(item, "kind"), error = J.S(item, "error"), status = J.S(item, "status");
            string file = ToolFile(item);
            if (file.Length > 0 && (ask || J.A(item, "diffs").Length == 0)) {
                var open = FileButton(file, file); open.Margin = new Thickness(-7, 0, 0, 3); panel.Children.Add(open);
            }
            string preview = Preview(item, ask);
            if (preview.Length > 0) {
                var input = Markdown.Code(preview, kind == "shell" ? "shell" : kind == "patch" ? "patch" : L.T("输入", "Input", "Entrée"), kind == "patch");
                input.Margin = new Thickness(0, 0, 0, 7); panel.Children.Add(input);
            } else if (ask && kind != "question" && J.S(item, "title").Length > 0) panel.Children.Add(Plain(J.S(item, "title")));
            int files = 0;
            foreach (object diff in J.A(item, "diffs")) {
                string path = J.S(diff, "path"), before = J.S(diff, "movedFrom");
                string change = J.S(diff, "kind");
                string display = before.Length == 0 ? path : before + " → " + path;
                if (change == "add") display = L.F("新增  ·  {0}", "Added  ·  {0}", "Ajout  ·  {0}", display);
                if (change == "delete") display = L.F("删除  ·  {0}", "Deleted  ·  {0}", "Suppression  ·  {0}", display);
                var head = new DockPanel { Margin = new Thickness(-7, 0, 0, 2) };
                var stats = Stats(J.N(diff, "added"), J.N(diff, "removed"));
                DockPanel.SetDock(stats, Dock.Right); head.Children.Add(stats);
                head.Children.Add(FileButton(path, display)); panel.Children.Add(head);
                string raw = J.S(diff, "diff");
                if (raw.Length == 0) continue;
                var slot = new Border { Margin = new Thickness(0, 0, 0, 7) };
                panel.Children.Add(slot);
                int number = ++files;
                if (number <= 4 || row.ExpandedDiffs != null && row.ExpandedDiffs.Contains(number))
                    slot.Child = Markdown.Code(raw, "diff", true);
                else {
                    Action show = delegate {
                        if (row.ExpandedDiffs == null) row.ExpandedDiffs = new HashSet<int>();
                        row.ExpandedDiffs.Add(number);
                        slot.Tag = null; slot.Child = Markdown.Code(raw, "diff", true);
                        row.Matches = null; ScheduleFind();
                    };
                    slot.Tag = new DeferredDiff { Text = raw, Show = show };
                    var load = U.Button(L.T("展开此文件的更改", "Show changes to this file", "Afficher les modifications de ce fichier"), show);
                    load.HorizontalAlignment = HorizontalAlignment.Left; load.Foreground = U.Brush(Gray); slot.Child = load;
                }
            }
            var output = Plain(row.FullOutput ? row.Text : row.Tail(OutputLimit), status == "failed" ? Red : answer ? Ink : "#CBCBC8", !answer);
            output.Tag = "output"; output.MaxHeight = 330; output.VerticalScrollBarVisibility = ScrollBarVisibility.Auto;
            var headOut = new DockPanel();
            var copy = Markdown.Copy(() => row.Text, L.T("复制完整输出", "Copy full output", "Copier toute la sortie")); DockPanel.SetDock(copy, Dock.Right); headOut.Children.Add(copy);
            var info = Label("", 12, Gray); headOut.Children.Add(info);
            var result = new StackPanel(); result.Children.Add(headOut); result.Children.Add(output);
            var frameOut = Card(result, "#202020", "#313130"); frameOut.Padding = new Thickness(10, 2, 8, 9);
            Markdown.OnHover(frameOut, copy);
            frameOut.Margin = new Thickness(0, 2, 0, 4); panel.Children.Add(frameOut);
            var empty = Label(status == "running" ? L.T("正在等待输出…", "Waiting for output…", "En attente de sortie…") :
                J.B(item, "outputTruncated") ? L.T("输出已截断", "Output truncated", "Sortie tronquée") :
                L.T("无输出", "No output", "Aucune sortie"), 12.5);
            panel.Children.Add(empty);
            int displayed = Math.Min(OutputLimit, row.Length);
            Action refresh = delegate {
                empty.Visibility = row.Length == 0 && !ask && J.A(item, "diffs").Length == 0 && error.Length == 0 ? Visibility.Visible : Visibility.Collapsed;
                frameOut.Visibility = row.Length == 0 ? Visibility.Collapsed : Visibility.Visible;
                info.Text = (answer ? L.T("回答", "Answer", "Réponse") : L.T("输出", "Output", "Sortie"))
                    + (!row.FullOutput && row.Length > OutputLimit ? "  ·  " + L.T("仅显示末尾", "Showing end only", "Fin uniquement") : "")
                    + (J.B(item, "outputTruncated") ? "  ·  " + L.T("服务端已截断", "Truncated by server", "Tronquée par le serveur") : "");
            };
            refresh();
            row.Sink = delegate(string delta) {
                bool end = output.VerticalOffset + 2 >= output.ExtentHeight - output.ViewportHeight;
                if (!row.FullOutput && displayed + delta.Length > OutputLimit + 4000) {
                    output.Text = row.Tail(OutputLimit); displayed = OutputLimit;
                } else { output.AppendText(delta); displayed += delta.Length; }
                refresh(); if (end && output.SelectionLength == 0) output.ScrollToEnd();
            };

            if (error.Length > 0 && !row.Tail(OutputLimit).Contains(error)) panel.Children.Add(Notice(error, Red));
            return panel;
        }

        // Actions request a change, not a local success. Server item events are authoritative.
        // Re-enable after a short grace period if the host reports an error or goes offline.
        static void SendAction(FrameworkElement controls, TextBlock feedback, Action send) {
            if (!controls.IsEnabled) return;
            object tip = controls.ToolTip;
            controls.IsEnabled = false;
            if (feedback != null) { feedback.Visibility = Visibility.Visible; feedback.Text = L.T("正在提交…", "Submitting…", "Envoi…"); }
            else controls.ToolTip = L.T("正在停止…", "Stopping…", "Arrêt…");
            try { send(); }
            catch (Exception ex) {
                controls.IsEnabled = true;
                if (feedback != null) feedback.Text = L.F("提交失败：{0}", "Submission failed: {0}", "Échec de l’envoi : {0}", ex.Message); else controls.ToolTip = ex.Message;
                return;
            }
            var timer = new DispatcherTimer { Interval = TimeSpan.FromSeconds(4) };
            timer.Tick += delegate {
                timer.Stop(); controls.IsEnabled = true; controls.ToolTip = tip;
                if (feedback != null) feedback.Text = L.T("尚未收到确认，可以重试。", "No confirmation yet. You can try again.", "Aucune confirmation reçue. Vous pouvez réessayer.");
            };
            timer.Start();
        }

        Border RequestCard(Row row, object approval) {
            string id = J.S(approval, "id"), kind = J.S(approval, "kind"), reason = J.S(approval, "reason");
            var questions = J.A(approval, "questions");
            bool asking = kind == "question" && questions.Length != 0;
            var panel = new StackPanel(); var card = Card(panel, "#252422", "#55443A");
            card.Margin = new Thickness(0, 3, 0, 12); card.Padding = new Thickness(15, 14, 15, 12);
            string title = asking ? L.T("需要你的回答", "Your answer is needed", "Votre réponse est requise") :
                kind == "command" ? L.T("允许运行此命令？", "Allow this command to run?", "Autoriser l’exécution de cette commande ?") :
                kind == "edit" ? L.T("允许修改这些文件？", "Allow changes to these files?", "Autoriser la modification de ces fichiers ?") :
                kind == "network" ? L.T("允许访问网络？", "Allow network access?", "Autoriser l’accès au réseau ?") :
                L.T("允许调用此工具？", "Allow this tool to run?", "Autoriser l’exécution de cet outil ?");
            var heading = ProseBlock(title, Ink, true); heading.Tag = null; panel.Children.Add(heading);
            if (reason.Length > 0) {
                var why = Plain(reason, "#CDCDC9"); why.Margin = new Thickness(-2, 6, 0, 0); panel.Children.Add(why);
            }
            var expiry = U.Text("", 12.5, Accent); expiry.Margin = new Thickness(0, 4, 0, 0); panel.Children.Add(expiry);
            var choices = new StackPanel { Margin = new Thickness(0, 7, 0, 0) }; panel.Children.Add(choices);
            var feedback = U.Text("", 12.5, Accent); feedback.TextWrapping = TextWrapping.Wrap;
            feedback.Visibility = Visibility.Collapsed; feedback.Margin = new Thickness(0, 8, 0, 0); panel.Children.Add(feedback);
            long deadline = J.N(approval, "expiresAt");
            Func<bool> expired = () => deadline > 0 && DateTimeOffset.UtcNow.ToUnixTimeMilliseconds() >= deadline;
            if (deadline <= 0) expiry.Visibility = Visibility.Collapsed;
            else {
                var timer = new DispatcherTimer { Interval = TimeSpan.FromSeconds(1) };
                Action update = delegate {
                    long remaining = deadline - DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
                    expiry.Text = remaining > 0 ? L.F("将在 {0} 秒后自动跳过", "Skipping automatically in {0} s", "Passage automatique dans {0} s", Math.Ceiling(remaining / 1000.0))
                         : L.T("已超时，等待服务端确认。", "Timed out. Waiting for server confirmation.", "Délai dépassé. En attente de confirmation du serveur.");
                    if (remaining <= 0) { timer.Stop(); card.IsEnabled = false; }
                };
                timer.Tick += delegate { update(); };
                card.Loaded += delegate { timer.Start(); update(); }; card.Unloaded += delegate { timer.Stop(); }; update();
            }
            Action<object> decide = body => {
                if (row.Request != card || expired() || row.Host == null || row.Host.Parent != list) return;
                SendAction(choices, feedback, delegate {
                    if (Approve == null || id.Length == 0) throw new InvalidOperationException(L.T("此请求不可用", "This request is unavailable", "Cette demande n’est plus disponible"));
                    Approve(id, body);
                });
            };
            if (asking) {
                if (row.Answers == null) row.Answers = new Dictionary<string, AnswerDraft>();
                Questions(questions, choices, decide, row.Answers);
            }
            else {
                var actions = new WrapPanel(); choices.Children.Add(actions);
                var options = J.A(approval, "options");
                if (options.Length > 0) {
                    foreach (object opt in options) {
                        string decision = J.S(opt, "kind"), optionId = J.S(opt, "id");
                        actions.Children.Add(Choice(J.S(opt, "label", decision), () => decide(new { decision, optionId }), decision == "allow"));
                    }
                } else {
                    actions.Children.Add(Choice(L.T("允许一次", "Allow once", "Autoriser une fois"), () => decide(new { decision = "allow" }), true));
                    actions.Children.Add(Choice(L.T("本次会话允许", "Allow for this session", "Autoriser pour cette session"), () => decide(new { decision = "allow_session" })));
                    if (kind == "command") actions.Children.Add(Choice(L.T("始终允许", "Always allow", "Toujours autoriser"), () => decide(new { decision = "allow_always" })));
                    actions.Children.Add(Choice(L.T("拒绝", "Deny", "Refuser"), () => decide(new { decision = "deny" })));
                }
            }
            return card;
        }

        static Button Choice(string label, Action click, bool primary = false) {
            var b = U.Button(label, click, label);
            b.Background = U.Brush(primary ? Accent : "#363534"); b.Foreground = U.Brush(primary ? "#211B19" : Ink);
            b.FontWeight = primary ? FontWeights.SemiBold : FontWeights.Normal;
            b.Padding = new Thickness(12, 0, 12, 0); b.Margin = new Thickness(0, 5, 7, 0); b.Height = 32;
            return b;
        }

        static void Questions(object[] questions, StackPanel panel, Action<object> decide, Dictionary<string, AnswerDraft> drafts) {
            var read = new List<Func<string[]>>();
            var submit = Choice(L.T("提交回答", "Submit answers", "Envoyer les réponses"), delegate {
                var answers = new Dictionary<string, string[]>();
                for (int i = 0; i < questions.Length; i++) answers[J.S(questions[i], "id")] = read[i]();
                decide(new { decision = "allow", answers });
            }, true);
            Action update = delegate { submit.IsEnabled = read.TrueForAll(get => get().Length != 0); };
            foreach (object q in questions) {
                bool many = J.B(q, "multiSelect"); string header = J.S(q, "header");
                if (header.Length > 0 || many || questions.Length > 1) {
                    string count = questions.Length > 1 ? (read.Count + 1) + " / " + questions.Length + "    " : "";
                    string multi = many ? "   " + L.T("可多选", "Select all that apply", "Plusieurs choix possibles") : "";
                    var caption = Label(count + header + multi, 12.5, Accent);
                    caption.Margin = new Thickness(0, 7, 0, 2); panel.Children.Add(caption);
                }
                var prompt = Plain(J.S(q, "question")); prompt.Margin = new Thickness(-2, 0, 0, 4); panel.Children.Add(prompt);
                string key = J.S(q, "id", read.Count.ToString());
                AnswerDraft draft;
                if (!drafts.TryGetValue(key, out draft)) drafts[key] = draft = new AnswerDraft();
                var picked = draft.Picked; var options = new List<Button>();
                picked.RemoveAll(label => !Array.Exists(J.A(q, "options"), option => J.S(option, "label") == label));
                var custom = new TextBox { Text = draft.Text, MinHeight = 34, MaxHeight = 120, FontFamily = U.ProseFont, FontSize = U.ProseSize, TextWrapping = TextWrapping.Wrap,
                    AcceptsReturn = true, Padding = new Thickness(8, 5, 8, 5), VerticalScrollBarVisibility = ScrollBarVisibility.Auto };
                read.Add(delegate {
                    var values = new List<string>(picked); string own = custom.Text.Trim();
                    if (own.Length > 0) values.Add(own); return values.ToArray();
                });
                Action paint = delegate {
                    foreach (Button opt in options) {
                        bool on = picked.Contains((string)opt.Tag);
                        opt.Background = U.Brush(on ? "#45342C" : "#2E2D2C");
                        opt.BorderBrush = U.Brush(on ? Accent : "#3A3937");
                        var mark = (Border)((DockPanel)opt.Content).Children[0];
                        mark.Child = on ? U.Icon("check", 12, Ink) : null;
                        mark.BorderBrush = U.Brush(on ? Accent : "#827F7D"); mark.Background = on ? U.Brush("#925B46") : Brushes.Transparent;
                    }
                    update();
                };
                foreach (object option in J.A(q, "options")) {
                    string label = J.S(option, "label"), description = J.S(option, "description");
                    var b = U.Button(null, delegate {
                        if (!picked.Remove(label)) {
                            if (!many) { picked.Clear(); custom.Clear(); }
                            picked.Add(label);
                        }
                        paint();
                    }, label);
                    b.Tag = label; b.Height = Double.NaN; b.Padding = new Thickness(11, 7, 10, 7);
                    b.Margin = new Thickness(0, 3, 0, 2); b.BorderThickness = new Thickness(1); b.HorizontalContentAlignment = HorizontalAlignment.Stretch;
                    var line = new DockPanel(); b.Content = line;
                    line.Children.Add(new Border { Width = 16, Height = 16, CornerRadius = new CornerRadius(many ? 4 : 8),
                        BorderThickness = new Thickness(1), Margin = new Thickness(0, 2, 10, 0), VerticalAlignment = VerticalAlignment.Top });
                    var labels = new StackPanel(); line.Children.Add(labels);
                    labels.Children.Add(ProseBlock(label, Ink, true));
                    if (description.Length != 0) {
                        var detail = ProseBlock(description, "#B5B5B1", false, .92);
                        detail.Margin = new Thickness(0, 2, 0, 0); labels.Children.Add(detail);
                    }
                    options.Add(b); panel.Children.Add(b);
                }
                var field = new Grid { Margin = new Thickness(0, 5, 0, 6) }; field.Children.Add(custom);
                var hint = Label(options.Count == 0 ? L.T("输入回答…", "Enter an answer…", "Saisissez une réponse…") : L.T("其他回答…", "Other answer…", "Autre réponse…"), U.ProseSize);
                hint.FontFamily = U.ProseFont; hint.FontSize = U.ProseSize;
                hint.IsHitTestVisible = false; hint.Margin = new Thickness(11, 0, 11, 0); field.Children.Add(hint);
                U.Visible(hint, custom.Text.Length == 0);
                custom.TextChanged += delegate {
                    draft.Text = custom.Text;
                    if (!many && draft.Text.Trim().Length != 0) picked.Clear();
                    U.Visible(hint, draft.Text.Length == 0);
                    paint();
                };
                panel.Children.Add(field); paint();
            }
            var actions = new WrapPanel(); actions.Children.Add(submit);
            actions.Children.Add(Choice(L.T("跳过", "Skip", "Passer"), () => decide(new { decision = "deny" }))); panel.Children.Add(actions);
        }

        static TextBlock ProseBlock(string text, string color, bool strong, double scale = 1) {
            double size = U.ProseSize * scale;
            return new TextBlock {
                Text = text, Tag = "content", FontFamily = U.ProseFont, FontSize = size,
                FontWeight = strong ? FontWeights.SemiBold : FontWeights.Normal, Foreground = U.Brush(color),
                TextWrapping = TextWrapping.Wrap, LineHeight = Math.Ceiling(size * 1.5)
            };
        }

        static TextBox Plain(string text, string color = Ink, bool mono = false) {
            double size = mono ? U.CodeSize : U.ProseSize;
            var box = new TextBox {
                Text = text, IsReadOnly = true, IsUndoEnabled = false, AcceptsReturn = true,
                BorderThickness = new Thickness(0), Padding = new Thickness(0), Background = Brushes.Transparent,
                FontSize = size, Foreground = U.Brush(color), SelectionBrush = U.Brush("#87604F"),
                TextWrapping = TextWrapping.Wrap, VerticalContentAlignment = VerticalAlignment.Top,
                HorizontalScrollBarVisibility = ScrollBarVisibility.Disabled, VerticalScrollBarVisibility = ScrollBarVisibility.Disabled,
                IsTabStop = false, Cursor = Cursors.IBeam
            };
            box.FontFamily = mono ? U.CodeFont : U.ProseFont;
            TextBlock.SetLineHeight(box, Math.Ceiling(size * 1.5));
            TextBlock.SetLineStackingStrategy(box, LineStackingStrategy.BlockLineHeight);
            return box;
        }
    }
}
