using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Text;
using System.Text.RegularExpressions;
using System.Windows;
using System.Windows.Controls;
using System.Windows.Documents;
using System.Windows.Input;
using System.Windows.Media;
using System.Windows.Threading;

namespace SuperCodex {
    // A small document renderer, not a browser. Only controls created here can occur in
    // a document. Never pass message content to a XAML reader or a resource loader.
    internal sealed class Markdown : StackPanel {
        const string Ink = "#E8E8E6", Gray = "#A4A4A1", Accent = "#D98B6D";
        // Make room for inline code even when it is larger than the surrounding text.
        static double Leading(double size) { return Math.Ceiling(Math.Max(size * 1.55, U.CodeSize * 1.35)); }
        readonly Action<string> open;
        readonly bool quiet;
        readonly StringBuilder line = new StringBuilder();
        RichTextBox prose;
        Paragraph tail;
        string[] possibleHeader;
        TableRowGroup table;
        int tableWidth, cells;
        bool gap, cr;
        string fence, language;
        StringBuilder code;
        Border growing;
        TextBox live;
        int sent, characters, paragraphs;
        TextBox overflow;

        internal Markdown(string text, Action<string> openFile, bool streaming = false, bool muted = false) {
            open = openFile; quiet = muted;
            Append(text);
            if (!streaming) Finish();
        }

        internal void Finish() {
            if (fence != null) { EndFence(); line.Clear(); }
            else if (tail != null && (table != null || possibleHeader != null)) {
                // The last table row need not have a trailing newline.
                string last = line.ToString();
                if (last.Contains("|")) {
                    prose.Document.Blocks.Remove(tail); tail = null;
                    Complete(last); line.Clear();
                }
            }
        }

        static RichTextBox Reader(bool mono, string color) {
            double size = mono ? U.CodeSize : U.ProseSize;
            var doc = new FlowDocument {
                PagePadding = new Thickness(0), TextAlignment = TextAlignment.Left,
                FontFamily = mono ? U.CodeFont : U.ProseFont, FontSize = size,
                Foreground = U.Brush(color), LineHeight = mono ? Math.Ceiling(size * 1.5) : Leading(size),
                LineStackingStrategy = LineStackingStrategy.BlockLineHeight
            };
            return new RichTextBox(doc) {
                IsReadOnly = true, IsDocumentEnabled = true, IsUndoEnabled = false,
                IsTabStop = false, BorderThickness = new Thickness(0), Padding = new Thickness(0),
                Background = Brushes.Transparent, SelectionBrush = U.Brush("#A57056"), SelectionOpacity = .62,
                HorizontalScrollBarVisibility = ScrollBarVisibility.Disabled,
                VerticalScrollBarVisibility = ScrollBarVisibility.Disabled
            };
        }

        // Keep completed paragraphs (and all previous fences) in the visual tree. A delta
        // can at most invalidate the incomplete line. A growing fence is plain text until
        // its closing marker arrives, so a long snippet isn't lexed on every token.
        internal void Append(string delta) {
            if (String.IsNullOrEmpty(delta)) return;
            if (overflow != null) {
                bool follow = overflow.SelectionLength == 0 && overflow.VerticalOffset + 2 >= overflow.ExtentHeight - overflow.ViewportHeight;
                overflow.AppendText(delta); if (follow) overflow.ScrollToEnd(); return;
            }
            if (tail != null) { prose.Document.Blocks.Remove(tail); tail = null; }
            int start = 0;
            characters += delta.Length;
            // A pathological import (thousands of short lines, or a very long single
            // paragraph) must not create an unbounded number of Run/Paragraph objects.
            if (fence == null && (characters > 90000 || paragraphs >= 600 || Children.Count >= 64)) { PlainRemainder(delta); return; }
            for (int i = 0; i < delta.Length; i++) {
                char c = delta[i];
                if (cr && c == '\n') { cr = false; start = i + 1; continue; }
                cr = c == '\r';
                if (c != '\n' && !cr) continue;
                line.Append(delta, start, i - start);
                Complete(line.ToString()); line.Clear(); start = i + 1;
                if (fence == null && (paragraphs >= 600 || Children.Count >= 64)) {
                    if (start < delta.Length) PlainRemainder(delta.Substring(start));
                    return;
                }
            }
            line.Append(delta, start, delta.Length - start);
            if (fence != null) ShowFence();
            else if (line.Length != 0) tail = AddLine(line.ToString());
        }

        void PlainRemainder(string remainder) {
            overflow = PlainCode(line.ToString() + remainder);
            overflow.FontFamily = U.ProseFont; overflow.FontSize = U.ProseSize;
            overflow.Foreground = U.Brush(quiet ? "#B8B8B5" : Ink);
            overflow.TextWrapping = TextWrapping.Wrap;
            overflow.HorizontalScrollBarVisibility = ScrollBarVisibility.Disabled;
            TextBlock.SetLineHeight(overflow, Leading(U.ProseSize));
            line.Clear(); AddPart(overflow);
        }

        void Complete(string value) {
            string s = value.TrimStart();
            if (fence != null) {
                if (Closing(s)) { line.Clear(); EndFence(); }
                else code.Append(value).Append('\n');
                return;
            }
            if (TableLine(s)) { paragraphs++; gap = false; return; }
            if (s.StartsWith("```", StringComparison.Ordinal) || s.StartsWith("~~~", StringComparison.Ordinal)) {
                possibleHeader = null;
                if (prose != null && prose.Document.Blocks.Count == 0) Children.Remove(prose);
                int n = 3; while (n < s.Length && s[n] == s[0]) n++;
                fence = s.Substring(0, n);
                language = s.Substring(n).Trim().Split(' ', '\t')[0];
                if (language.Length > 32) language = language.Substring(0, 32);
                code = new StringBuilder(); prose = null; sent = 0;
            } else if (s.Length == 0) gap = true;
            else { AddLine(value); paragraphs++; gap = false; }
        }

        // Wait for a separator before interpreting pipes as a table. Build it inside the
        // same FlowDocument, so selecting several rows also works with the keyboard.
        static readonly Regex Separator = new Regex(@"^:?-{3,}:?$");
        bool TableLine(string s) {
            string[] parts = null;
            if (s.Length < 3000 && s.IndexOf('|') >= 0 && cells < 320) {
                string raw = s.TrimEnd().Trim('|');
                if (raw.Contains("|") && !raw.Contains("\\|")) {
                    parts = raw.Split('|');
                    if (parts.Length > 10) parts = null;
                }
            }
            if (table != null && parts != null && parts.Length == tableWidth) {
                AddCells(parts, false); return true;
            }
            table = null;
            if (parts != null && possibleHeader != null && parts.Length == possibleHeader.Length &&
                Array.TrueForAll(parts, part => Separator.IsMatch(part.Trim()))) {
                BlockCollection blocks = prose.Document.Blocks;
                blocks.Remove(blocks.LastBlock);
                var grid = new Table { CellSpacing = 0, Margin = new Thickness(0, blocks.Count == 0 ? 0 : 10, 0, 9) };
                tableWidth = parts.Length;
                for (int i = 0; i < tableWidth; i++) grid.Columns.Add(new TableColumn());
                table = new TableRowGroup(); grid.RowGroups.Add(table);
                AddCells(possibleHeader, true); possibleHeader = null;
                blocks.Add(grid); return true;
            }
            possibleHeader = parts; return false;
        }

        void AddCells(string[] parts, bool header) {
            var row = new TableRow();
            if (header) { row.Background = U.Brush("#2D2D2C"); row.FontWeight = FontWeights.SemiBold; }
            foreach (string part in parts) {
                var p = new Paragraph { Margin = new Thickness(0), LineHeight = Leading(U.ProseSize) };
                InlineText(p.Inlines, part.Trim(), 0);
                row.Cells.Add(new TableCell(p) { Padding = new Thickness(8, 5, 8, 5),
                    BorderThickness = new Thickness(0, 0, 0, 1), BorderBrush = U.Brush("#3A3A38") });
            }
            cells += parts.Length; table.Rows.Add(row);
        }

        void AddPart(FrameworkElement element) {
            if (Children.Count != 0) element.Margin = new Thickness(0, 12, 0, 0);
            Children.Add(element);
        }

        bool Closing(string s) {
            return s.StartsWith(fence, StringComparison.Ordinal) && s.TrimEnd().Trim(fence[0]).Length == 0;
        }

        string FenceText() {
            if (line.Length != 0 && !Closing(line.ToString().TrimStart())) return code.ToString() + line.ToString();
            return code.Length == 0 ? "" : code.ToString(0, code.Length - 1);
        }

        void ShowFence() {
            if (live == null) {
                live = PlainCode("");
                growing = Frame(language, live, FenceText);
                AddPart(growing);
            }
            bool follow = live.SelectionLength == 0 && live.VerticalOffset + 2 >= live.ExtentHeight - live.ViewportHeight;
            if (sent < code.Length) live.AppendText(code.ToString(sent, code.Length - sent));
            int n = Math.Max(0, sent - code.Length);
            if (n < line.Length) live.AppendText(line.ToString(n, line.Length - n));
            sent = code.Length + line.Length;
            if (follow) live.ScrollToEnd();
        }

        void EndFence() {
            if (growing != null) Children.Remove(growing);
            string text = FenceText();
            AddPart(Code(text, language, String.Equals(language, "diff", StringComparison.OrdinalIgnoreCase) || language == "patch"));
            live = null; growing = null; code = null; fence = null; gap = false;
        }

        static readonly Regex ListMarker = new Regex(@"^(?<indent>[ \t]*)(?<mark>[-+*]|\d{1,8}[.)])\s+(?:\[(?<check>[ xX])\]\s+)?");
        static readonly Regex Rule = new Regex(@"^(?:-{3,}|\*{3,}|_{3,})$");

        Paragraph AddLine(string value) {
            if (prose == null) {
                prose = Reader(false, quiet ? "#B8B8B5" : Ink);
                AddPart(prose);
            }
            var blocks = prose.Document.Blocks;
            bool first = blocks.FirstBlock == null;
            int margin = first ? 0 : gap ? 11 : 0;
            var p = new Paragraph { Margin = new Thickness(0, margin, 0, 0) };
            string s = value.TrimStart();
            int level = 0; while (level < s.Length && level < 6 && s[level] == '#') level++;
            Match marker;
            if (level > 0 && level < s.Length && s[level] == ' ') {
                p.FontSize = U.ProseSize * (level == 1 ? 1.24 : level == 2 ? 1.14 : 1.07);
                p.LineHeight = Leading(p.FontSize);
                p.FontWeight = FontWeights.SemiBold;
                p.Margin = new Thickness(0, first ? 0 : 14, 0, 5);
                value = s.Substring(level + 1).TrimStart();
            } else if (Rule.IsMatch(s.TrimEnd())) {
                p.BorderBrush = U.Brush("#41413F"); p.BorderThickness = new Thickness(0, 1, 0, 0);
                p.LineHeight = 2; p.Margin = new Thickness(0, first ? 0 : 12, 0, 8); value = "";
            } else if (s.StartsWith(">", StringComparison.Ordinal)) {
                p.Foreground = U.Brush("#BCBCB9"); p.BorderBrush = U.Brush("#655248");
                p.BorderThickness = new Thickness(3, 0, 0, 0); p.Padding = new Thickness(12, 1, 0, 1);
                value = s.Substring(1).TrimStart();
            } else if ((marker = ListMarker.Match(value)).Success) {
                string bullet = marker.Groups["mark"].Value;
                bool task = marker.Groups["check"].Success, done = task && marker.Groups["check"].Value != " ";
                if (task) bullet = done ? "☑" : "☐";
                else if (bullet.Length == 1) bullet = "•";
                double indent = Math.Min(6, marker.Groups["indent"].Length / 2) * U.ProseSize;
                double hang = Math.Ceiling(U.ProseSize * Math.Max(1.4, bullet.Length * .6 + .5));
                p.Margin = new Thickness(indent + hang, first ? 0 : Math.Max(3, margin), 0, 0);
                p.TextIndent = -hang;
                p.Inlines.Add(new Run(bullet + (bullet.Length == 1 ? "   " : "  ")) { Foreground = U.Brush(done ? "#86CA99" : "#C7C7C4") });
                value = value.Substring(marker.Length);
            }
            InlineText(p.Inlines, value, 0);
            blocks.Add(p);
            return p;
        }

        static readonly Regex Token = new Regex(
            @"\\[\\`*_[\]~]|`[^`\r\n]+`|!?\[[^\]\r\n]{1,512}\]\((?:[^()\r\n]|\([^()\r\n]*\)){1,2048}\)|\*\*[^*\r\n]+\*\*|__[^_\r\n]+__|~~[^~\r\n]+~~|(?<!\*)\*[^*\s][^*\r\n]*\*|(?<!\w)_[^_\s][^_\r\n]*_(?!\w)|https?://[^\s<>`\[\]（）。，；]+",
            RegexOptions.IgnoreCase | RegexOptions.CultureInvariant, TimeSpan.FromMilliseconds(40));
        static readonly Regex FileRef = new Regex(@"^(?:[a-zA-Z]:)?[\w@.\\/~ -]+\.[a-zA-Z][a-zA-Z0-9]{0,10}(?::\d+(?:[-:]\d+)?|#L\d+(?:-L?\d+)?)?$");
        static readonly Regex Suffix = new Regex(@"(?:#L\d+(?:-L?\d+)?|:\d+(?:[-:]\d+)?)$", RegexOptions.IgnoreCase);

        // Lightweight projection for history that has no WPF controls yet. Use the same
        // token grammar as InlineText, but leave fenced code and oversized imports alone.
        internal static string SearchText(string text) {
            if (text.Length > 90000 || text.Length == 0) return text;
            var result = new StringBuilder(text.Length);
            string marker = null;
            foreach (string value in text.Replace("\r\n", "\n").Replace('\r', '\n').Split('\n')) {
                string s = value.TrimStart();
                if (marker != null) {
                    if (s.StartsWith(marker, StringComparison.Ordinal) && s.TrimEnd().Trim(marker[0]).Length == 0) marker = null;
                    else result.AppendLine(value);
                } else if (s.StartsWith("```", StringComparison.Ordinal) || s.StartsWith("~~~", StringComparison.Ordinal)) {
                    int n = 3; while (n < s.Length && s[n] == s[0]) n++;
                    marker = s.Substring(0, n);
                } else if (s.Length != 0 && !Rule.IsMatch(s.TrimEnd())) {
                    int n = 0; while (n < s.Length && n < 6 && s[n] == '#') n++;
                    if (n > 0 && n < s.Length && s[n] == ' ') s = s.Substring(n + 1).TrimStart();
                    else if (s[0] == '>') s = s.Substring(1).TrimStart();
                    else {
                        var bullet = ListMarker.Match(s);
                        if (bullet.Success && bullet.Groups["mark"].Length == 1) s = s.Substring(bullet.Length);
                    }
                    result.AppendLine(VisibleInline(s, 0));
                }
            }
            return result.ToString();
        }

        static string VisibleInline(string value, int depth) {
            if (value.Length > 12000 || depth >= 3) return value;
            try {
                return Token.Replace(value, m => {
                    string s = m.Value;
                    if (s[0] == '\\') return s.Substring(1);
                    if (s[0] == '`') return s.Substring(1, s.Length - 2);
                    if (s[0] == '[' || s[0] == '!') {
                        int start = s[0] == '!' ? 2 : 1, end = s.IndexOf("](", StringComparison.Ordinal);
                        return s.Substring(start, end - start).Trim('`');
                    }
                    if (s[0] == 'h' || s[0] == 'H') return s;
                    int n = s[0] == s[1] ? 2 : 1;
                    return VisibleInline(s.Substring(n, s.Length - n * 2), depth + 1);
                }, 160);
            } catch (RegexMatchTimeoutException) { return value; }
        }

        void InlineText(InlineCollection output, string value, int depth) {
            if (value.Length == 0) return;
            if (value.Length > 12000 || depth >= 3) { output.Add(new Run(value)); return; }
            int pos = 0, count = 0;
            try {
                foreach (Match m in Token.Matches(value)) {
                    if (++count > 160) break;
                    if (m.Index > pos) output.Add(new Run(value.Substring(pos, m.Index - pos)));
                    pos = m.Index + m.Length;
                    string s = m.Value;
                    if (s[0] == '\\') output.Add(new Run(s.Substring(1)));
                    else if (s[0] == '`') {
                        string raw = s.Substring(1, s.Length - 2);
                        Inline part = raw.Length < 260 && FileRef.IsMatch(raw) ? Link(raw, raw) : new Run(raw);
                        part.FontFamily = U.CodeFont; part.FontSize = U.CodeSize;
                        part.Background = U.Brush("#30302F"); output.Add(part);
                    } else if (s[0] == '[' || s[0] == '!') {
                        int start = s[0] == '!' ? 2 : 1, end = s.IndexOf("](", StringComparison.Ordinal);
                        output.Add(Link(s.Substring(start, end - start).Trim('`'), s.Substring(end + 2, s.Length - end - 3)));
                    } else if (s[0] == 'h' || s[0] == 'H') {
                        string url = s.TrimEnd('.', ',', ';', ')', '!', '?', '"', '\'');
                        output.Add(Link(url, url)); pos -= s.Length - url.Length;
                    } else {
                        bool pair = s[0] == s[1]; int n = pair ? 2 : 1;
                        var span = new Span();
                        if (s[0] == '~') span.TextDecorations = TextDecorations.Strikethrough;
                        else if (pair) span.FontWeight = FontWeights.SemiBold;
                        else span.FontStyle = FontStyles.Italic;
                        InlineText(span.Inlines, s.Substring(n, s.Length - 2 * n), depth + 1); output.Add(span);
                    }
                }
            } catch (RegexMatchTimeoutException) { /* Show the unparsed remainder as text. */ }
            if (pos < value.Length) output.Add(new Run(value.Substring(pos)));
        }

        Inline Link(string label, string href) {
            string target = href.Trim().Trim('<', '>');
            if (label.Length == 0) label = target;
            Uri uri;
            bool web = Uri.TryCreate(target, UriKind.Absolute, out uri) && (uri.Scheme == "https" || uri.Scheme == "http") && uri.Host.Length != 0;
            if (!web) {
                try { target = Uri.UnescapeDataString(target).Trim(); } catch (UriFormatException) { return new Run(label); }
                target = Suffix.Replace(target, "");
                if (target.StartsWith("file:///", StringComparison.OrdinalIgnoreCase)) {
                    target = target.Substring(7);
                    if (Regex.IsMatch(target, @"^/[a-zA-Z]:[\\/]")) target = target.Substring(1);
                }
                if (open == null || target.Length == 0 || target[0] == '#' || Regex.IsMatch(target, @"^[\\/]{2}|[\x00-\x1f]|^(?![a-zA-Z]:[\\/])[^\\/]*:")) return new Run(label);
            }
            var link = new Hyperlink(new Run(label)) { Foreground = U.Brush(web ? "#97BBE5" : "#E6A788"), ToolTip = target, Cursor = Cursors.Hand };
            link.Click += delegate {
                if (!web) { open(target); return; }
                if (MessageBox.Show(L.F("在默认浏览器中打开以下链接？\n\n{0}", "Open this link in your default browser?\n\n{0}",
                    "Ouvrir ce lien dans le navigateur par défaut ?\n\n{0}", uri.AbsoluteUri),
                    L.T("打开外部链接", "Open external link", "Ouvrir un lien externe"), MessageBoxButton.YesNo, MessageBoxImage.Question, MessageBoxResult.No) != MessageBoxResult.Yes) return;
                try { Process.Start(new ProcessStartInfo(uri.AbsoluteUri) { UseShellExecute = true }); }
                catch (Exception ex) { MessageBox.Show(ex.Message, L.T("无法打开链接", "Could not open link", "Impossible d’ouvrir le lien"), MessageBoxButton.OK, MessageBoxImage.Warning); }
            };
            return link;
        }

        // Keep the hit area stable while controls appear; keyboard users can tab to them.
        internal static void OnHover(FrameworkElement owner, FrameworkElement actions) {
            Action update = delegate {
                bool show = owner.IsMouseOver || owner.IsKeyboardFocusWithin;
                // In after a breath, out at once: passing over a row does not flash its buttons.
                if(actions.IsLoaded) Motion.To(actions,UIElement.OpacityProperty,show?1:0,show?Motion.Snap:Motion.Press,Motion.Plain,show?60:0);
                else actions.Opacity=show?1:0;
                actions.IsHitTestVisible = show;
            };
            owner.MouseEnter += delegate { update(); };
            owner.MouseLeave += delegate { update(); };
            owner.IsKeyboardFocusWithinChanged += delegate { update(); };
            update();
        }

        internal static Button Copy(Func<string> source, string tip) {
            Button button = null;
            var reset = new DispatcherTimer { Interval = TimeSpan.FromMilliseconds(1600) };
            Action restore = delegate { reset.Stop(); button.Content = U.Icon("copy", 14, Gray); button.ToolTip = tip; };
            reset.Tick += delegate { restore(); };
            button = U.Button(null, delegate {
                reset.Stop();
                try {
                    string text = source(); if (String.IsNullOrEmpty(text)) return;
                    Clipboard.SetText(text); button.Content = U.Icon("check", 15, "#86CA99"); button.ToolTip = L.T("已复制", "Copied", "Copié");
                } catch (Exception) { button.Content = U.Text("!", 15, Accent, true); button.ToolTip = L.T("剪贴板不可用，请重试", "Clipboard unavailable. Try again.", "Presse-papiers indisponible. Réessayez."); }
                reset.Start();
            }, tip);
            button.Height = button.Width = 27; button.Padding = new Thickness(0); restore();
            return button;
        }

        static TextBox PlainCode(string text) {
            var box = new TextBox {
                IsReadOnly = true, IsUndoEnabled = false, IsTabStop = false, Text = text, FontSize = U.CodeSize, FontFamily = U.CodeFont,
                Foreground = U.Brush(Ink), Background = Brushes.Transparent, BorderThickness = new Thickness(0),
                Padding = new Thickness(0), HorizontalScrollBarVisibility = ScrollBarVisibility.Auto,
                VerticalScrollBarVisibility = ScrollBarVisibility.Auto, TextWrapping = TextWrapping.NoWrap, MaxHeight = 420
            };
            TextBlock.SetLineHeight(box, Math.Ceiling(U.CodeSize * 1.5)); return box;
        }

        static Border Frame(string label, FrameworkElement content, Func<string> source) {
            var panel = new StackPanel();
            var head = new DockPanel { Margin = new Thickness(12, 3, 6, 2) };
            var copy = Copy(source, L.T("复制代码", "Copy code", "Copier le code")); DockPanel.SetDock(copy, Dock.Right); head.Children.Add(copy);
            var name = U.Text(String.IsNullOrEmpty(label) ? L.T("纯文本", "Plain text", "Texte brut") : label, 12, Gray);
            name.TextTrimming = TextTrimming.CharacterEllipsis; name.FontFamily = U.CodeFont; head.Children.Add(name);
            panel.Children.Add(head);
            panel.Children.Add(new Border { Background = U.Brush("#353534"), Height = 1 });
            content.Margin = new Thickness(10, 9, 10, 11); panel.Children.Add(content);
            var frame = new Border { CornerRadius = new CornerRadius(10), Background = U.Brush("#232323"), BorderBrush = U.Brush("#363635"), BorderThickness = new Thickness(1), Child = panel };
            OnHover(frame, copy);
            return frame;
        }

        static readonly Regex Lexeme = new Regex(
            @"(?<comment>//.*|/\*.*?(?:\*/|$)|<!--.*?(?:-->|$))|(?<str>""(?:\\.|[^""\\])*""|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`)|(?<number>\b(?:0[xX][\da-fA-F]+|\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)\b)|(?<var>\$[\w]+)|(?<word>\b[a-zA-Z_][a-zA-Z_0-9]*\b)(?<call>(?=\s*\())?",
            RegexOptions.CultureInvariant, TimeSpan.FromMilliseconds(35));
        static readonly HashSet<string> Keywords = new HashSet<string>((
            "abstract as async await base break case catch class const continue default delegate do else enum event export extends extern false final finally for foreach from function get if implements import in instanceof interface internal is let namespace new null of out override package params private protected public readonly ref return sealed set static struct super switch this throw true try typeof undefined using var virtual void while yield " +
            "and assert def elif except global lambda nonlocal not or pass raise with None False True fn impl match mod mut pub self trait use where unsafe type go func defer map chan range select interface nil val fun object when print echo then fi done esac local sudo git npm node dotnet python pip " +
            "select insert into update delete create alter drop table values where join left right on as group order by desc asc limit offset having union distinct end begin primary key null and or not like exists case when then else").Split(' '), StringComparer.OrdinalIgnoreCase);
        static readonly HashSet<string> Types = new HashSet<string>(
            "bool boolean byte int long float double decimal short char string number unknown any never object dynamic uint ulong unsigned auto size_t i32 f64 str Vec Option Result".Split(' '));
        static readonly Regex Hunk = new Regex(@"^@@\s+-([0-9]{1,9})(?:,\d+)?\s+\+([0-9]{1,9})(?:,\d+)?\s+@@");

        static void Colorize(Paragraph p, string value, string lang, ref int budget) {
            if (budget <= 0 || value.Length > 1500) { p.Inlines.Add(new Run(value)); return; }
            int pos = 0;
            bool hash = lang == "py" || lang == "python" || lang == "sh" || lang == "bash" || lang == "shell" ||
                lang == "ps1" || lang == "powershell" || lang == "ruby" || lang == "yaml" || lang == "yml";
            int at = hash ? value.IndexOf('#') : lang == "sql" ? value.IndexOf("--", StringComparison.Ordinal) : -1;
            try {
                foreach (Match token in Lexeme.Matches(value)) {
                    if (budget <= 0) break;
                    if (at >= 0 && token.Index >= at) break;
                    string word = token.Value;
                    string color = token.Groups["comment"].Success ? "#90988E" : token.Groups["str"].Success ? "#ABD3A4" :
                        token.Groups["number"].Success ? "#E8B081" : token.Groups["var"].Success ? "#8DCBDC" :
                        Keywords.Contains(word) ? "#D2A8ED" : Types.Contains(word) ? "#84CDBF" :
                        token.Groups["call"].Success ? "#90BAEE" : Char.IsUpper(word[0]) ? "#E4C588" : null;
                    if (color == null) continue;
                    if (token.Index > pos) p.Inlines.Add(new Run(value.Substring(pos, token.Index - pos)));
                    p.Inlines.Add(new Run(word) { Foreground = U.Brush(color) });
                    pos = token.Index + token.Length; budget--;
                    if (at >= 0 && at < pos) at = hash ? value.IndexOf('#', pos) : value.IndexOf("--", pos, StringComparison.Ordinal);
                }
            } catch (RegexMatchTimeoutException) { budget = 0; }
            if (at >= pos) {
                if (at > pos) p.Inlines.Add(new Run(value.Substring(pos, at - pos)));
                p.Inlines.Add(new Run(value.Substring(at)) { Foreground = U.Brush("#90988E") });
            } else if (pos < value.Length) p.Inlines.Add(new Run(value.Substring(pos)));
        }

        static Paragraph DiffLine(string value, ref int oldLine, ref int newLine) {
            var p = new Paragraph { Margin = new Thickness(0), Padding = new Thickness(5, 0, 3, 0) };
            Match hunk = Hunk.Match(value);
            bool meta = value.StartsWith("diff ", StringComparison.Ordinal) || value.StartsWith("--- ", StringComparison.Ordinal) ||
                value.StartsWith("+++ ", StringComparison.Ordinal) || value.StartsWith("index ", StringComparison.Ordinal) || value.StartsWith("\\", StringComparison.Ordinal);
            if (hunk.Success) {
                oldLine = Int32.Parse(hunk.Groups[1].Value); newLine = Int32.Parse(hunk.Groups[2].Value);
                p.Background = U.Brush("#263340"); p.Foreground = U.Brush("#9ABFE0");
            } else if (meta) p.Foreground = U.Brush(Gray);
            else {
                char sign = value.Length > 0 ? value[0] : ' ';
                bool add = sign == '+', del = sign == '-';
                if (add || del) {
                    p.Foreground = U.Brush(add ? "#A4D8AC" : "#F4A89C");
                    p.Background = U.Brush(add ? "#20372B" : "#402A2A");
                }
                if (oldLine >= 0 && (add || del || sign == ' ')) {
                    int n = add ? newLine : oldLine;
                    p.Inlines.Add(new Run(n.ToString().PadLeft(4) + "  ") { Foreground = U.Brush("#929996"), FontSize = U.CodeSize * .92, Tag = "line-number" });
                    if (!add) oldLine++; if (!del) newLine++;
                }
            }
            p.Inlines.Add(new Run(value)); return p;
        }

        internal static string SelectedText(RichTextBox view) {
            TextSelection selection = view.Selection;
            if (selection.IsEmpty || (view.Tag as string) != "diff") return selection.Text;
            // The gutter is display-only. Copy exactly the selected intervals between
            // line numbers, including actual indentation and +/- signs in a patch.
            var text = new StringBuilder();
            TextPointer start = selection.Start, end = selection.End;
            foreach (Paragraph p in view.Document.Blocks) {
                if (p.ContentStart.CompareTo(end) >= 0) break;
                var gutter = p.Inlines.FirstInline as Run;
                if (gutter == null || (gutter.Tag as string) != "line-number" || gutter.ContentEnd.CompareTo(start) <= 0) continue;
                if (start.CompareTo(gutter.ContentStart) < 0) text.Append(new TextRange(start, gutter.ContentStart).Text);
                start = gutter.ContentEnd;
            }
            if (start.CompareTo(end) < 0) text.Append(new TextRange(start, end).Text);
            return text.ToString();
        }

        internal static Border Code(string text, string language, bool diff = false) {
            // Rich text creates one WPF element per token. For bulk logs and minified
            // sources prefer TextBox's own viewport over thousands of invisible runs.
            if (text.Length > 42000 || language == "text" || language == "plaintext") return Frame(language, PlainCode(text), () => text);
            string[] lines = text.Replace("\r\n", "\n").Replace('\r', '\n').TrimEnd('\n').Split('\n');
            if (lines.Length > (diff ? 600 : 320)) return Frame(language, PlainCode(text), () => text);
            var view = Reader(true, "#DADBD8");
            if (diff) view.Tag = "diff";
            view.MaxHeight = diff ? 340 : 420; view.VerticalScrollBarVisibility = ScrollBarVisibility.Auto;
            int budget = 680, oldLine = -1, newLine = -1;
            string lang = (language ?? "").ToLowerInvariant();
            foreach (string value in lines) {
                if (diff) view.Document.Blocks.Add(DiffLine(value, ref oldLine, ref newLine));
                else {
                    var p = new Paragraph { Margin = new Thickness(0) };
                    Colorize(p, value, lang, ref budget);
                    view.Document.Blocks.Add(p);
                }
            }
            return Frame(language, view, () => text);
        }
    }
}
