using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Threading.Tasks;
using System.Windows;
using System.Windows.Controls;
using System.Windows.Input;
using System.Windows.Media;
using P = SuperCodex.ProjectUI;

namespace SuperCodex {
    internal sealed class GitPanel : DockPanel {
        readonly Api api;
        readonly string url, workspace;
        readonly Action<string> open, notify;
        readonly Border banner = new Border(), summary = new Border(), content = new Border();
        readonly Reveal bannerSlot;
        int said;
        // Tells the panel that holds this one that a diff is opening over the list, or closing.
        internal Action<bool> Turn;
        readonly ProjectList rows;
        readonly Border composer;
        readonly TextBox message;
        readonly TextBlock scope;
        readonly Button commit, generate, push;
        readonly CheckBox selectAll;
        readonly HashSet<string> included = new HashSet<string>(StringComparer.Ordinal);
        bool customScope;
        Snapshot status;
        Change selected;
        int statusVersion, diffVersion;
        bool stagedDiff, refreshing;
        internal bool Busy { get; private set; }
        internal bool CanRefresh { get { return !Busy && message.Text.Length == 0; } }
        internal event Action Changed;

        internal GitPanel(Api api, string url, string workspace, Action<string> open, Action<string> notify) {
            this.api = api;
            this.url = url + "/git/";
            this.workspace = workspace;
            this.open = open;
            this.notify = notify;
            rows = new ProjectList(ChangeRow, false);
            rows.PreviewKeyDown += delegate(object s, KeyEventArgs e) {
                if (e.OriginalSource is System.Windows.Controls.Primitives.ButtonBase) return;
                var row = rows.SelectedItem as Item;
                if (row == null || row.File == null) return;
                if (e.Key == Key.Enter) { e.Handled = true; ShowDiff(row.File, row.Staged); }
                if (e.Key == Key.Space) {
                    e.Handled = true;
                    if (e.IsRepeat) return;
                    if (Keyboard.Modifiers == ModifierKeys.Control) Stage(row.File, !row.Staged);
                    else if (row.File.Selectable) {
                        Include(row.File, !included.Contains(row.File.Path));
                        rows.Items.Refresh();
                    }
                }
            };
            P.Dock(this, summary, Dock.Top);
            bannerSlot = new Reveal(banner, false);
            P.Dock(this, bannerSlot, Dock.Top);
            var stack = new StackPanel { Margin = new Thickness(14, 12, 14, 12) };
            var selection = new DockPanel { Margin = new Thickness(0, 0, 0, 8) };
            selectAll = new CheckBox {
                Content = P.Label(L.T("全选", "Select all", "Tout sélectionner"), 12),
                VerticalAlignment = VerticalAlignment.Center, VerticalContentAlignment = VerticalAlignment.Center,
                ToolTip = L.T("选择文件不会改变暂存区。", "Selecting files doesn’t stage them.", "La sélection ne modifie pas l’index.")
            };
            Motion.Check(selectAll);
            selectAll.Click += delegate {
                if (Busy || refreshing || status == null) return;
                bool all = included.Count == status.Eligible.Count;
                customScope = true;
                included.Clear();
                if (!all) included.UnionWith(status.Eligible.Select(f => f.Path));
                rows.Items.Refresh();
                UpdateScope();
            };
            P.Dock(selection, selectAll, Dock.Left);
            scope = P.Label("", 12, P.Muted);
            scope.TextWrapping = TextWrapping.Wrap;
            scope.Margin = new Thickness(12, 0, 0, 0);
            selection.Children.Add(scope);
            stack.Children.Add(selection);
            var field = new Grid();
            message = U.Input();
            message.MaxLength = 4000;
            message.MinHeight = 58;
            message.MaxHeight = 108;
            message.AcceptsReturn = true;
            message.TextWrapping = TextWrapping.Wrap;
            message.VerticalContentAlignment = VerticalAlignment.Top;
            message.VerticalScrollBarVisibility = ScrollBarVisibility.Auto;
            message.Padding = new Thickness(10, 8, 10, 8);
            field.Children.Add(message);
            var hint = P.Label(L.T("填写提交说明…", "Write a commit message…", "Saisissez un message de commit…"), 13, P.Muted);
            hint.TextWrapping = TextWrapping.Wrap;
            hint.Margin = new Thickness(11, 9, 11, 0);
            hint.VerticalAlignment = VerticalAlignment.Top;
            hint.IsHitTestVisible = false;
            field.Children.Add(hint);
            stack.Children.Add(field);
            var actions = new WrapPanel { Margin = new Thickness(0, 9, 0, 0), HorizontalAlignment = HorizontalAlignment.Right };
            generate = P.Button(L.T("生成说明", "Generate message", "Générer le message"), "", Generate,
                L.T("让配置的模型根据所选文件的差异和最近的提交标题生成说明。",
                    "Send the selected diffs and recent commit subjects to the configured model to draft a message.",
                    "Envoyer les différences sélectionnées et les titres des derniers commits au modèle configuré pour rédiger un message."));
            actions.Children.Add(generate);
            commit = P.Primary(L.T("提交", "Commit", "Commit"), () => Commit(false),
                L.T("提交所选文件 (Ctrl+Enter)", "Commit selected files (Ctrl+Enter)", "Créer un commit avec la sélection (Ctrl+Entrée)"));
            commit.Margin = new Thickness(6, 0, 4, 0);
            actions.Children.Add(commit);
            push = P.Button("", "upload", () => Commit(true), L.T("提交并推送…", "Commit and push…", "Commit et push…"));
            actions.Children.Add(push);
            stack.Children.Add(actions);
            // In a short window the translated actions can take a second line.
            // Keep the file list accessible rather than clipping either group.
            composer = P.Rule(U.Scroll(stack), true);
            SizeChanged += delegate { composer.MaxHeight = Math.Max(90, ActualHeight * 0.55); };
            composer.Visibility = Visibility.Collapsed;
            P.Dock(this, composer, Dock.Bottom);
            Children.Add(content);
            message.TextChanged += delegate {
                hint.Visibility = message.Text.Length == 0 ? Visibility.Visible : Visibility.Collapsed;
                UpdateControls();
            };
            message.PreviewKeyDown += delegate(object s, KeyEventArgs e) {
                if (e.Key == Key.Enter && Keyboard.Modifiers == ModifierKeys.Control) {
                    e.Handled = true; if (!e.IsRepeat && commit.IsEnabled) Commit(false);
                }
            };
            PreviewKeyDown += delegate(object s, KeyEventArgs e) {
                if (e.Key == Key.Escape && selected != null && !Busy) { e.Handled = true; Back(); }
            };
        }

        sealed class Change {
            internal string Path, From, Relative, XY;
            internal long Added, Removed;
            internal bool Binary, Conflict, Unsafe;
            internal bool Staged { get { return XY[0] != ' ' && XY[0] != '?' && !Conflict; } }
            internal bool Working { get { return XY[1] != ' ' || Conflict; } }
            internal bool Rename { get { return XY[0] == 'R'; } }
            internal bool Deleted { get { return XY[0] == 'D' || XY[1] == 'D'; } }
            internal bool Allowed { get { return Relative != null && !Conflict && !Unsafe; } }
            // commit --only uses the working tree. Partial staging must never
            // silently add the unstaged half to a commit or model request.
            internal bool Selectable { get { return Allowed && !(Staged && Working); } }
            internal string Title { get { return String.IsNullOrEmpty(From) ? Path : From + " → " + Path; } }

            internal bool Same(Change other) {
                return other != null && Path == other.Path && XY == other.XY && From == other.From && Relative == other.Relative &&
                    Binary == other.Binary && Added == other.Added && Removed == other.Removed && Allowed == other.Allowed;
            }
        }

        sealed class Item {
            internal string Group;
            internal Change File;
            internal bool Staged;
        }

        sealed class Snapshot {
            internal bool Repo;
            internal string Root, Branch, Prefix, Upstream, Blocked;
            internal long Ahead, Behind, Added, Removed;
            internal readonly List<Change> Files = new List<Change>(), Eligible = new List<Change>();
            internal readonly List<Item> Items = new List<Item>();

            string Relative(string file) {
                if (Prefix == null || !P.WritablePath(file) || !file.StartsWith(Prefix, StringComparison.Ordinal)) return null;
                return file.Substring(Prefix.Length);
            }

            internal static Snapshot Read(object result, string workspace) {
                var snap = new Snapshot {
                    Repo = J.B(result, "isRepo"), Branch = J.S(result, "branch"), Upstream = J.S(result, "upstream"),
                    Ahead = J.N(result, "ahead"), Behind = J.N(result, "behind"), Added = J.N(result, "added"), Removed = J.N(result, "removed"),
                    Root = J.S(result, "root").Replace('\\', '/').TrimEnd('/')
                };
                if (!snap.Repo) return snap;
                // Git paths are repository-relative, even for nested workspaces.
                // Prefer the physical prefix from the server (junctions/worktrees).
                string prefix = J.Get(result, "workspacePrefix") as string;
                if (prefix == null) {
                    if (snap.Root.Length > 0 && String.Equals(workspace, snap.Root, StringComparison.OrdinalIgnoreCase)) prefix = "";
                    else if (snap.Root.Length > 0 && workspace.StartsWith(snap.Root + "/", StringComparison.OrdinalIgnoreCase))
                        prefix = workspace.Substring(snap.Root.Length + 1);
                }
                if (prefix != null) {
                    prefix = prefix.Replace('\\', '/').TrimEnd('/');
                    if (prefix == "" || P.WritablePath(prefix)) snap.Prefix = prefix.Length == 0 ? "" : prefix + "/";
                }
                var names = new Dictionary<string, Change>(StringComparer.OrdinalIgnoreCase);
                foreach (var o in J.A(result, "files")) {
                    var f = new Change { Path = J.S(o, "path"), From = J.S(o, "renamedFrom"), XY = J.S(o, "status"),
                        Added = J.N(o, "added"), Removed = J.N(o, "removed"), Binary = J.B(o, "binary") };
                    if (f.XY.Length != 2 || (f.XY != "??" && (f.XY == "  " || f.XY.Any(c => " MADRCUT".IndexOf(c) < 0)))) {
                        f.Unsafe = true;
                        f.XY = "??";
                    }
                    f.Relative = snap.Relative(f.Path);
                    f.Conflict = f.XY.IndexOf('U') >= 0 || f.XY == "AA" || f.XY == "DD";
                    if (((f.Rename || f.From.Length != 0) && snap.Relative(f.From) == null) || f.XY[1] == 'R') f.Unsafe = true;
                    foreach (string path in f.Rename ? new[] { f.Path, f.From } : new[] { f.Path }) {
                        Change prior;
                        if (names.TryGetValue(path, out prior)) prior.Unsafe = f.Unsafe = true;
                        else names.Add(path, f);
                    }
                    snap.Files.Add(f);
                }
                // Literal Git paths can still match a whole directory. A deleted
                // file may now be the parent of untracked files; never select it.
                foreach (string file in names.Keys) {
                    for (int i = file.IndexOf('/'); i >= 0; i = file.IndexOf('/', i + 1)) {
                        Change ancestor;
                        if (names.TryGetValue(file.Substring(0, i), out ancestor)) ancestor.Unsafe = true;
                    }
                }
                var working = new List<Change>();
                var indexed = new List<Change>();
                foreach (var f in snap.Files) {
                    if (f.Staged) indexed.Add(f);
                    if (f.Working) working.Add(f);
                    if (f.Selectable) snap.Eligible.Add(f);
                    if (f.Conflict) snap.Blocked = L.T("请先解决合并冲突", "Resolve merge conflicts first", "Résolvez d’abord les conflits de fusion");
                }
                snap.AddGroup(L.T("已暂存", "Staged", "Dans l’index"), indexed, true);
                snap.AddGroup(L.T("工作区", "Working tree", "Répertoire de travail"), working, false);
                return snap;
            }

            void AddGroup(string title, List<Change> group, bool staged) {
                if (group.Count == 0) return;
                Items.Add(new Item { Group = title + "   " + group.Count });
                foreach (var f in group) Items.Add(new Item { File = f, Staged = staged });
            }
        }

        internal void Deactivate() {
            ++statusVersion;
            ++diffVersion;
            refreshing = false;
            if (selected != null) content.Child = null; // release the diff while reading a file
        }

        internal bool CanClose(FrameworkElement owner) {
            if (Busy) return false;
            if (message.Text.Length == 0) return true;
            Busy = true;
            try {
                if (!P.Confirm(owner, L.T("放弃提交说明？", "Discard commit message?", "Abandonner le message de commit ?"),
                    L.T("尚未提交，关闭后将丢失填写的说明。暂存区不受影响。", "Closing will discard your draft. Staged files won’t change.",
                        "La fermeture supprimera votre brouillon sans modifier les fichiers dans l’index."),
                    L.T("放弃说明", "Discard message", "Abandonner le message"))) return false;
                message.Clear();
                return true;
            } finally { Busy = false; UpdateControls(); }
        }

        internal void ShowStatus() { selected = null; Refresh(); }

        // The strip under the branch: it opens for what it has to say and closes again
        // without the list jumping. Progress that is over within a moment is never shown.
        void Say(string text, bool working = false) {
            int mine = ++said;
            if (text == null) {
                bannerSlot.Set(false, true, delegate { if (mine == said) banner.Child = null; }, Motion.Med);
                return;
            }
            Action show = delegate {
                if (mine != said) return;
                banner.Child = P.Note(text, working); bannerSlot.Set(true, true, null, Motion.Med);
            };
            if (working && !bannerSlot.IsOpen) Motion.After(160, show); else show();
        }

        async Task<Snapshot> Fetch() {
            object result = await api.Get(url + "status");
            return await Task.Run(() => Snapshot.Read(result, workspace));
        }

        internal async void Refresh() {
            if (Busy) return;
            await Reload(null);
        }

        async Task Reload(string warning) {
            int ticket = ++statusVersion;
            ++diffVersion;
            refreshing = true;
            UpdateControls();
            // Nothing to show yet: what arrives comes in as one piece, not part by part.
            bool arriving = status == null || content.Child == null;
            if (arriving)
                content.Child = P.Empty("branch", L.T("正在读取 Git 状态…", "Loading Git status…", "Chargement de l’état Git…"));
            else Say(L.T("正在刷新…", "Refreshing…", "Actualisation…"), true);
            try {
                var next = await Fetch();
                if (ticket != statusVersion) return;
                // Default to the fully staged files. Once the user picks a scope
                // or types a draft, refreshes may remove files but never add any.
                if (status != null && !SameRepo(next)) {
                    included.Clear();
                    customScope = message.Text.Length != 0;
                }
                if (!customScope && message.Text.Length == 0) {
                    included.Clear();
                    included.UnionWith(next.Eligible.Where(f => f.Staged).Select(f => f.Path));
                } else included.IntersectWith(next.Eligible.Select(f => f.Path));
                status = next;
                UpdateScope();
                Say(warning);
                if (selected != null) {
                    var previous = selected;
                    selected = status.Files.FirstOrDefault(f => f.Path == previous.Path && f.Staged == previous.Staged) ??
                        status.Files.FirstOrDefault(f => f.Path == previous.Path);
                }
                if (selected == null) Overview();
                else ShowDiff(selected, selected.Staged && (stagedDiff || !selected.Working));
                if (arriving && IsLoaded) Motion.In(this, Motion.Soft);
            } catch (Exception ex) {
                if (ticket != statusVersion) return;
                status = null; selected = null; summary.Child = null;
                Say(warning);
                U.Visible(composer, message.Text.Length != 0);
                UpdateScope();
                content.Child = P.Empty("branch", L.T("无法获取 Git 状态", "Couldn’t load Git status", "Impossible de charger l’état Git"), ex.Message, Refresh);
            } finally {
                if (ticket == statusVersion) { refreshing = false; UpdateControls(); }
            }
        }

        void Include(Change file, bool include) {
            if (Busy || refreshing || !file.Selectable) return;
            customScope = true;
            if (include) included.Add(file.Path); else included.Remove(file.Path);
            UpdateScope();
        }

        void UpdateScope() {
            int total = status == null ? 0 : status.Eligible.Count;
            int n = total == 0 ? 0 : included.Count;
            selectAll.IsChecked = n == 0 ? false : n == total ? true : (bool?)null;
            string reason = status == null ? null : status.Blocked;
            if (total == 0 && status != null && status.Files.Any(f => f.Allowed && !f.Selectable))
                reason = reason ?? L.T("请先暂存整个文件或取消暂存", "Stage or unstage the whole file first", "Indexez ou désindexez d’abord le fichier entier");
            scope.Text = reason ?? (total == 0 ? L.T("没有可选文件", "No eligible files", "Aucun fichier disponible") :
                L.F("已选 {0}/{1} 个文件", "Files selected: {0}/{1}", "Fichiers sélectionnés : {0}/{1}", n, total));
            scope.ToolTip = scope.Text;
            scope.Foreground = U.Brush(reason == null ? P.Muted : P.Accent);
            commit.Content = n == 0 ? L.T("提交", "Commit", "Commit") : L.F("提交 ({0})", "Commit ({0})", "Commit ({0})", n);
            UpdateControls();
        }

        void UpdateControls() {
            content.IsEnabled = !Busy && !refreshing;
            message.IsReadOnly = Busy;
            bool ready = !Busy && !refreshing && selected == null && status != null && status.Repo;
            selectAll.IsEnabled = ready && status.Eligible.Count != 0;
            generate.IsEnabled = ready && status.Blocked == null && included.Count != 0;
            commit.IsEnabled = push.IsEnabled = generate.IsEnabled && !String.IsNullOrWhiteSpace(message.Text);
        }

        void Back() {
            ++diffVersion;
            if (Turn != null) Turn(false);
            selected = null;
            Overview();
            rows.Focus();
        }

        void Overview() {
            summary.Child = null;
            // Do not hide/refocus the draft box on every background status event.
            U.Visible(composer, message.Text.Length != 0 || (status.Repo && status.Files.Count != 0));
            if (!status.Repo) {
                var empty = new StackPanel { VerticalAlignment = VerticalAlignment.Center };
                empty.Children.Add(P.Empty("branch", L.T("当前项目不在 Git 仓库中", "Not a Git repository", "Ce projet n’est pas un dépôt Git"),
                    L.T("初始化仓库以跟踪此项目的更改。", "Initialize a repository to track changes in this project.", "Initialisez un dépôt pour suivre les modifications du projet.")));
                var init = P.Primary(L.T("初始化仓库", "Initialize repository", "Initialiser le dépôt"), InitRepository);
                init.HorizontalAlignment = HorizontalAlignment.Center;
                empty.Children.Add(init);
                content.Child = U.Scroll(empty);
                return;
            }
            var head = new DockPanel { Height = 43, Margin = new Thickness(15, 0, 16, 0), ToolTip = status.Root };
            var branch = U.Icon("branch", 15, P.Accent);
            branch.Margin = new Thickness(0, 0, 8, 0);
            P.Dock(head, branch, Dock.Left);
            P.Dock(head, Counts(status.Added, status.Removed, false), Dock.Right);
            string count = status.Files.Count == 1 ? L.T("1 个文件", "1 file", "1 fichier") :
                L.F("{0} 个文件", "{0} files", "{0} fichiers", status.Files.Count);
            P.Dock(head, P.Label(count + "  ", 12, P.Muted), Dock.Right);
            string caption = String.IsNullOrEmpty(status.Branch) || status.Branch == "(detached)" ? L.T("分离的 HEAD", "Detached HEAD", "HEAD détachée") : status.Branch;
            if (status.Ahead > 0) caption += "  ↑" + status.Ahead;
            if (status.Behind > 0) caption += "  ↓" + status.Behind;
            var label = P.Label(caption, 13, P.Ink, true);
            label.ToolTip = status.Branch + (status.Upstream == "" ? "" : " → " + status.Upstream) + "\n" + status.Root;
            head.Children.Add(label);
            summary.Child = P.Rule(head);
            if (status.Files.Count == 0) {
                content.Child = P.Empty("check", L.T("工作区干净", "Working tree clean", "Répertoire de travail propre"),
                    L.T("没有待提交的更改。", "No changes to commit.", "Aucune modification à valider."));
            } else {
                content.Child = rows;
                if (rows.ItemsSource != status.Items) rows.Replace(status.Items);
            }
            UpdateControls();
        }

        static FrameworkElement Counts(long added, long removed, bool binary) {
            if (binary) return P.Label(L.T("二进制", "Binary", "Binaire"), 11, P.Muted);
            var counts = new StackPanel { Orientation = Orientation.Horizontal };
            if (added != 0) counts.Children.Add(P.Label("  +" + added, 12, P.Green));
            if (removed != 0) counts.Children.Add(P.Label("  −" + removed, 12, P.Red));
            return counts;
        }

        FrameworkElement ChangeRow(object value) {
            var item = (Item)value;
            var file = item.File;
            if (file == null) {
                var heading = P.Label(item.Group, 12, P.Muted, true);
                heading.Height = 32;
                heading.Margin = new Thickness(9, 4, 0, 0);
                return heading;
            }
            var row = new DockPanel { MinHeight = 42, ToolTip = file.Title, Background = Brushes.Transparent, Margin = new Thickness(9, 0, 2, 0) };
            if (file.Selectable) {
                var check = new CheckBox { IsChecked = included.Contains(file.Path), VerticalAlignment = VerticalAlignment.Center,
                    Margin = new Thickness(0, 0, 7, 0),
                    ToolTip = L.T("用于生成说明和提交", "Include in message and commit", "Inclure dans le message et le commit") };
                System.Windows.Automation.AutomationProperties.SetName(check,
                    L.F("选择 {0} 用于提交", "Include {0} in commit", "Inclure {0} dans le commit", file.Title));
                Motion.Check(check);
                check.Click += delegate { Include(file, check.IsChecked == true); };
                P.Dock(row, check, Dock.Left);
            } else P.Dock(row, new Border { Width = 21 }, Dock.Left);
            string letter = file.Conflict ? "!" : file.XY[item.Staged ? 0 : 1].ToString();
            var mark = P.CodeLabel(letter, file.Conflict ? P.Red : P.StatusColor(letter), true);
            mark.MinWidth = 23;
            P.Dock(row, mark, Dock.Left);
            if (file.Allowed) {
                var action = StageButton(file, item.Staged, true);
                action.Margin = new Thickness(7, 0, 0, 0);
                P.Dock(row, action, Dock.Right);
            } else {
                string tag = file.Conflict ? L.T("冲突", "Conflict", "Conflit") : file.Relative == null
                    ? L.T("项目外", "Outside project", "Hors projet") : L.T("只读", "Read-only", "Lecture seule");
                P.Dock(row, P.Label("  " + tag + "  ", 12, P.Muted), Dock.Right);
            }
            // The API counts both parts together; never label a partial diff with that total.
            if (!file.Staged || !file.Working) P.Dock(row, Counts(file.Added, file.Removed, file.Binary), Dock.Right);
            else {
                var partial = P.Label(L.T("部分暂存", "Partially staged", "Indexation partielle"), 11, P.Accent);
                partial.ToolTip = L.T("提交前请先暂存整个文件或取消暂存。", "Stage or unstage the whole file before committing.",
                    "Indexez ou désindexez le fichier entier avant le commit.");
                P.Dock(row, partial, Dock.Right);
            }
            var caption = new StackPanel { VerticalAlignment = VerticalAlignment.Center, Margin = new Thickness(0, 0, 5, 0) };
            caption.Children.Add(P.CodeLabel(P.Leaf(file.Path)));
            string dir = file.From.Length == 0 ? P.Parent(file.Path) : L.F("原路径：{0}", "From: {0}", "Ancien chemin : {0}", file.From);
            if (dir.Length > 0) caption.Children.Add(P.CodeLabel(dir, P.Muted));
            row.Children.Add(caption);
            row.MouseLeftButtonUp += delegate(object s, MouseButtonEventArgs e) { e.Handled = true; ShowDiff(file, item.Staged); };
            return row;
        }

        Button StageButton(Change file, bool staged, bool compact = false) {
            string title = staged ? L.T("取消暂存", "Unstage", "Désindexer") : L.T("暂存", "Stage", "Indexer");
            string tip = staged ? L.T("取消暂存，保留工作区内容", "Unstage and keep working tree changes", "Désindexer sans modifier le répertoire de travail")
                : L.T("暂存整个文件", "Stage the entire file", "Indexer le fichier entier");
            var button = P.Button(compact ? "" : title, compact ? (staged ? "minus" : "plus") : "", () => Stage(file, !staged), tip);
            button.Foreground = U.Brush(staged ? P.Muted : "#E2A387");
            return button;
        }

        static FrameworkElement BinaryDiff() {
            return P.Empty("file", L.T("二进制文件", "Binary file", "Fichier binaire"),
                L.T("无法显示逐行差异。", "No line-by-line diff is available.", "Impossible d’afficher les différences ligne par ligne."));
        }

        async void ShowDiff(Change file, bool staged) {
            int ticket = ++diffVersion;
            if (selected == null && Turn != null) Turn(true);
            selected = file;
            stagedDiff = staged;
            UpdateControls();
            summary.Child = null;
            composer.Visibility = Visibility.Collapsed;
            var view = new DockPanel();
            var header = P.FileHeader(file.Path, Back);
            if (file.Allowed) P.InsertRight(header, StageButton(file, staged));
            if (file.Relative != null && !file.Deleted)
                P.InsertRight(header, P.Button("", "file", delegate { open(file.Relative); },
                    L.T("打开工作区文件", "Open working tree file", "Ouvrir le fichier du répertoire de travail")));
            P.Dock(view, P.Rule(header), Dock.Top);
            var meta = new DockPanel { Margin = new Thickness(12, 4, 15, 4), MinHeight = 31 };
            if (file.Staged && file.Working) {
                var all = U.Button(L.T("全部更改", "All changes", "Toutes les modifications"), delegate { ShowDiff(file, false); },
                    L.T("工作区与 HEAD 的差异", "Compare the working tree with HEAD", "Comparer le répertoire de travail à HEAD"));
                var index = U.Button(L.T("已暂存", "Staged", "Dans l’index"), delegate { ShowDiff(file, true); },
                    L.T("仅查看暂存区差异", "Show only staged changes", "Afficher uniquement les modifications indexées"));
                P.Active(all, !staged); P.Active(index, staged);
                var tabs = new WrapPanel();
                tabs.Children.Add(all); tabs.Children.Add(index);
                meta.Children.Add(tabs);
            } else {
                P.Dock(meta, Counts(file.Added, file.Removed, file.Binary), Dock.Right);
                var description = P.Label(file.Conflict ? L.T("合并冲突", "Merge conflict", "Conflit de fusion")
                    : staged ? L.T("已暂存的更改", "Staged changes", "Modifications indexées")
                    : L.T("工作区更改", "Working tree changes", "Modifications du répertoire de travail"), 12, P.Muted);
                description.TextWrapping = TextWrapping.Wrap;
                meta.Children.Add(description);
            }
            P.Dock(view, meta, Dock.Top);
            if (file.From.Length != 0) {
                var from = P.CodeLabel(L.F("原路径：{0}", "From: {0}", "Ancien chemin : {0}", file.From), P.Muted);
                from.Margin = new Thickness(12, 0, 12, 7); from.ToolTip = file.Title;
                P.Dock(view, from, Dock.Top);
            }
            var preview = new Border { Child = P.Empty("code", L.T("正在读取差异…", "Loading diff…", "Chargement des différences…")) };
            view.Children.Add(preview);
            content.Child = view;
            if (file.Binary) { preview.Child = BinaryDiff(); return; }
            if (!P.SafePath(file.Path) || (file.From != "" && !P.SafePath(file.From))) {
                preview.Child = P.Empty("file", L.T("无法读取此路径的差异", "Can’t read the diff for this path", "Impossible d’afficher les différences pour ce chemin")); return;
            }
            try {
                string query = "diff?path=" + J.Q(file.Path) + (staged ? "&staged=1" : "&staged=0");
                if (file.From.Length != 0) query += "&from=" + J.Q(file.From);
                var result = await api.Get(url + query);
                if (ticket != diffVersion) return;
                string diff = J.S(result, "diff");
                if (diff.StartsWith("Binary files ", StringComparison.Ordinal) || diff.Contains("\nBinary files ")) {
                    preview.Child = BinaryDiff(); return;
                }
                var lines = await Task.Run(() => new ProjectLines(diff, true));
                if (ticket != diffVersion) return;
                P.InsertRight(header, P.Button("", "copy", delegate { P.Copy(diff, notify); }, L.T("复制差异", "Copy diff", "Copier les différences")));
                var shown = lines.View(file.Path, notify);
                preview.Child = shown; Motion.In(shown, Motion.Fade);
            } catch (Exception ex) {
                if (ticket == diffVersion)
                    preview.Child = P.Empty("code", L.T("无法读取差异", "Couldn’t load diff", "Impossible de charger les différences"), ex.Message, Refresh);
            }
        }

        async void InitRepository() {
            if (Busy || refreshing || status == null || status.Repo) return;
            Busy = true;
            UpdateControls();
            string error = null;
            try {
                if (!P.Confirm(this, L.T("初始化 Git 仓库？", "Initialize Git repository?", "Initialiser le dépôt Git ?"),
                    workspace, L.T("初始化", "Initialize", "Initialiser"))) return;
                Say(L.T("正在初始化仓库…", "Initializing repository…", "Initialisation du dépôt…"), true);
                if (!(await Fetch()).Repo) await api.Send("POST", url + "init", new { });
                if (Changed != null) Changed();
            } catch (Exception ex) {
                error = L.F("初始化失败：{0}", "Initialization failed: {0}", "Échec de l’initialisation : {0}", ex.Message);
            } finally { Busy = false; UpdateControls(); }
            await Reload(error);
        }

        async void Stage(Change file, bool stage) {
            if (Busy || refreshing || !file.Allowed) return;
            Busy = true;
            UpdateControls();
            string error = null;
            try {
                if (file.Staged && file.Working && !P.Confirm(this,
                    stage ? L.T("暂存整个文件？", "Stage the entire file?", "Indexer le fichier entier ?")
                        : L.T("取消暂存整个文件？", "Unstage the entire file?", "Désindexer le fichier entier ?"),
                    L.F("{0}\n此操作将替换当前的部分暂存内容，工作区文件不变。",
                        "{0}\nThis replaces the partially staged version. Your working file will not change.",
                        "{0}\nLa version partiellement indexée sera remplacée. Le fichier de travail restera intact.", file.Title),
                    stage ? L.T("暂存", "Stage", "Indexer") : L.T("取消暂存", "Unstage", "Désindexer"))) return;
                ++diffVersion;
                Say(stage ? L.T("正在暂存…", "Staging…", "Indexation…") : L.T("正在取消暂存…", "Unstaging…", "Désindexation…"), true);
                var next = await Fetch();
                if (!SameRepo(next) || !next.Files.Any(file.Same))
                    throw new IOException(L.T("文件状态已变化，请重新确认。", "File status changed. Review the file again.", "L’état du fichier a changé. Vérifiez-le à nouveau."));
                await api.Send("POST", url + "stage", new { path = file.Path, staged = stage });
                if (!stage && file.Rename) await api.Send("POST", url + "stage", new { path = file.From, staged = false });
                if (Changed != null) Changed();
            } catch (Exception ex) { error = L.F("暂存区更新失败。{0}", "Index update failed. {0}", "Échec de la mise à jour de l’index. {0}", ex.Message); }
            finally { Busy = false; UpdateControls(); }
            await Reload(error);
        }

        bool SameRepo(Snapshot next) {
            return next.Repo && next.Root == status.Root && next.Branch == status.Branch && next.Prefix == status.Prefix;
        }

        Change[] Chosen(Snapshot snapshot) {
            return snapshot.Eligible.Where(f => included.Contains(f.Path)).ToArray();
        }

        // An empty list can mean the entire repository to the message endpoint.
        // Recheck exactly the chosen files, including both ends of a rename.
        async Task<string[]> VerifiedPaths(Change[] chosen) {
            var next = await Fetch();
            var current = Chosen(next);
            if (!SameRepo(next) || next.Blocked != null || chosen.Length == 0 || chosen.Length != included.Count ||
                chosen.Length != current.Length || !chosen.Zip(current, (a, b) => a.Same(b)).All(equal => equal))
                throw new IOException(L.T("所选文件或仓库已变化，请重新检查。", "The selection or repository changed. Review the files again.",
                    "La sélection ou le dépôt a changé. Vérifiez à nouveau les fichiers."));
            var paths = chosen.SelectMany(f => f.Rename ? new[] { f.Path, f.From } : new[] { f.Path }).ToArray();
            if (paths.Length == 0 || paths.Any(p => !P.WritablePath(p)))
                throw new IOException(L.T("请选择有效的项目文件。", "Select valid project files.", "Sélectionnez des fichiers valides du projet."));
            return paths;
        }

        async void Generate() {
            if (Busy || refreshing || !generate.IsEnabled || status == null || included.Count == 0) return;
            var chosen = Chosen(status);
            string original = message.Text;
            Busy = true;
            UpdateControls();
            string error = null;
            try {
                Say(L.T("正在生成提交说明…", "Generating commit message…", "Génération du message de commit…"), true);
                var files = await VerifiedPaths(chosen);
                var result = await api.Send("POST", url + "message", new { files = files });
                string generated = (J.Get(result, "message") as string ?? "").Trim();
                if (generated.Length == 0 || generated.Length > message.MaxLength || generated.Contains('\0'))
                    throw new InvalidDataException(L.T("生成的说明为空、过长或包含空字符。", "The generated message is empty, too long or contains null characters.",
                        "Le message généré est vide, trop long ou contient des caractères nuls."));
                // Never overwrite a draft on an asynchronous response. Replacing via
                // SelectedText also makes an accepted replacement undoable.
                if ((original.Length == 0 || P.Confirm(this,
                    L.T("用生成的说明替换草稿？", "Replace your draft with this message?", "Remplacer votre brouillon par ce message ?"),
                    generated, L.T("替换草稿", "Replace draft", "Remplacer le brouillon"))) && message.Text == original) {
                    message.SelectAll();
                    message.SelectedText = generated;
                    message.CaretIndex = message.Text.Length;
                    message.Focus();
                }
            } catch (Exception ex) {
                var response = ex as ApiException;
                error = response != null && response.Code == "NO_MODEL"
                    ? L.T("请先在设置中配置可生成提交说明的 API 模型。", "Configure an API model in Settings to generate commit messages.",
                        "Configurez un modèle API dans les paramètres pour générer les messages de commit.")
                    : L.F("生成提交说明失败：{0}", "Couldn’t generate a commit message: {0}", "Échec de la génération du message de commit : {0}", ex.Message);
            } finally { Busy = false; UpdateControls(); }
            await Reload(error);
        }

        async void Commit(bool withPush) {
            if (Busy || refreshing || !commit.IsEnabled || status == null || included.Count == 0) return;
            string draft = message.Text;
            string text = draft.Trim();
            var chosen = Chosen(status);
            if (text.Length == 0 || chosen.Length == 0) return;
            Busy = true;
            UpdateControls();
            string error = null;
            try {
                string title = withPush
                    ? L.F("提交到 {0} 并推送？", "Commit to {0} and push?", "Créer un commit sur {0} et le pousser ?", status.Branch)
                    : L.F("提交到 {0}？", "Commit to {0}?", "Créer un commit sur {0} ?", status.Branch);
                string detail = withPush
                    ? L.T("将提交以下文件的完整工作区内容，并推送当前分支（包括之前未推送的提交）。",
                        "Commit the full working copies below and push this branch, including any earlier unpushed commits.",
                        "Valider le contenu intégral des fichiers de travail ci-dessous et pousser la branche, y compris les commits précédents non publiés.")
                    : L.T("将提交以下文件的完整工作区内容，不会推送。", "Commit the full working copies of these files without pushing.",
                        "Valider le contenu intégral de ces fichiers de travail sans pousser les commits.");
                detail += "\n\n" + String.Join("\n", chosen.Select(f => f.Title)) + "\n\n" + text;
                if (!P.Confirm(this, title, detail, withPush ? L.T("提交并推送", "Commit and push", "Commit et push") : L.T("提交", "Commit", "Commit"))) return;
                Say(withPush ? L.T("正在提交并推送…", "Committing and pushing…", "Commit et push en cours…")
                    : L.T("正在提交…", "Committing…", "Commit en cours…"), true);
                var files = await VerifiedPaths(chosen);
                var result = await api.Send("POST", url + "commit", new { message = text, files = files, push = withPush });
                string hash = J.Get(result, "hash") as string;
                if (String.IsNullOrWhiteSpace(hash) || (withPush && !J.B(result, "pushed")))
                    throw new IOException(L.T("请先检查 Git 历史。", "Check Git history first.", "Vérifiez d’abord l’historique Git."));
                if (message.Text == draft) message.Clear();
                customScope = false;
                included.Clear();
                notify(withPush ? L.F("已提交并推送 · {0}", "Committed and pushed · {0}", "Commit créé et poussé · {0}", hash)
                    : L.F("已提交 · {0}", "Committed · {0}", "Commit créé · {0}", hash));
                if (Changed != null) Changed();
            } catch (Exception ex) {
                error = withPush
                    ? L.F("提交或推送未确认，草稿已保留。请先检查 Git 历史。{0}", "Commit or push not confirmed. Draft kept. Check Git history first. {0}",
                        "Commit ou push non confirmé. Brouillon conservé. Vérifiez d’abord l’historique Git. {0}", ex.Message)
                    : L.F("未确认提交，说明已保留。{0}", "Commit not confirmed. Your message was kept. {0}", "Commit non confirmé. Message conservé. {0}", ex.Message);
            } finally { Busy = false; UpdateControls(); }
            await Reload(error);
        }
    }
}
