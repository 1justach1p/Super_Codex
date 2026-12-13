using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Threading.Tasks;
using System.Windows;
using System.Windows.Controls;
using System.Windows.Input;
using System.Windows.Media;
using System.Windows.Media.Imaging;
using System.Windows.Threading;
using P = SuperCodex.ProjectUI;

namespace SuperCodex {
    internal sealed class ProjectPanel : Grid {
        enum Page { Tree, File, Changes }

        readonly Api api;
        readonly string url, root, name;
        readonly Action<string> notify;
        readonly Border body = new Border();
        // A picture of the view that is leaving goes under the one arriving, or over it.
        readonly Canvas under = new Canvas { IsHitTestVisible = false }, over = new Canvas { IsHitTestVisible = false };
        const int Still = 0, Fade = 1, Push = 2, Pop = 3;
        readonly Button filesTab, changesTab;
        readonly GitPanel git;
        readonly DockPanel tree = new DockPanel();
        readonly ProjectList rows;
        readonly TextBox search;
        readonly Border treeBody = new Border();
        readonly Dictionary<string, List<Entry>> folders = new Dictionary<string, List<Entry>>();
        readonly HashSet<string> expanded = new HashSet<string>();
        readonly SemaphoreSlim treeSlots = new SemaphoreSlim(4);
        readonly DispatcherTimer compareTimer = new DispatcherTimer { Interval = TimeSpan.FromMilliseconds(220) };
        Page page;
        int treeVersion, searchVersion, fileVersion;
        bool saving, asking, returnToGit, refreshTree, suspended, searching;
        string path, baseline, reveal;
        Document document;
        TextBox editor;
        TextBlock state, details;
        Button save;
        Border problem;
        bool dirty;

        internal ProjectPanel(Api api, object workspace, Action close, Action<string> notify) {
            this.api = api;
            this.notify = notify ?? delegate { };
            root = J.S(workspace, "path").Replace('\\', '/').TrimEnd('/');
            name = J.S(workspace, "name", P.Leaf(root));
            url = "/api/ws/" + J.Q(J.S(workspace, "id"));
            System.Windows.Documents.TextElement.SetFontFamily(this, U.Font);
            Background = U.Brush(P.Base);
            UseLayoutRounding = true;
            ClipToBounds = true;
            var top = new DockPanel { Margin = new Thickness(10, 0, 10, 0), MinHeight = 48 };
            filesTab = P.Button(L.T("文件", "Files", "Fichiers"), "folder", ShowTree, L.T("项目文件", "Project files", "Fichiers du projet"));
            changesTab = P.Button(L.T("更改", "Changes", "Modifications"), "branch", ShowChanges, L.T("Git 更改", "Git changes", "Modifications Git"));
            P.Dock(top, P.Button("", "close", delegate { if (CanClose()) close(); }, L.T("关闭项目面板", "Close project panel", "Fermer le panneau du projet")), Dock.Right);
            P.Dock(top, P.Button("", "refresh", Refresh, L.T("刷新 (F5)", "Refresh (F5)", "Actualiser (F5)")), Dock.Right);
            var tabs = new WrapPanel { VerticalAlignment = VerticalAlignment.Center };
            tabs.Children.Add(filesTab); tabs.Children.Add(changesTab);
            top.Children.Add(tabs);
            var layout = new DockPanel();
            P.Dock(layout, P.Rule(top), Dock.Top);
            body.Background = U.Brush(P.Base);
            var stage = new Grid { ClipToBounds = true };
            stage.Children.Add(under); stage.Children.Add(body); stage.Children.Add(over);
            layout.Children.Add(stage);
            Children.Add(new Border { BorderThickness = new Thickness(1, 0, 0, 0), BorderBrush = U.Brush(P.Line), Child = layout });

            git = new GitPanel(api, url, root, delegate(string file) { Open(file, true); }, this.notify);
            git.Changed += delegate { refreshTree = true; };
            git.Turn = Slide;
            rows = new ProjectList(EntryRow, false);
            rows.KeyDown += TreeKey;
            search = U.Input();
            search.Padding = new Thickness(32, 4, 32, 4);
            search.VerticalContentAlignment = VerticalAlignment.Center;
            search.MaxLength = 512;
            search.ToolTip = L.T("按文件名或路径查找 (Ctrl+P)", "Find by file name or path (Ctrl+P)", "Rechercher par nom ou chemin (Ctrl+P)");
            var field = new Grid { Margin = new Thickness(14, 12, 14, 4) };
            field.Children.Add(search);
            var glass = U.Icon("search", 15, P.Muted);
            glass.HorizontalAlignment = HorizontalAlignment.Left;
            glass.VerticalAlignment = VerticalAlignment.Center;
            glass.Margin = new Thickness(10, 0, 0, 0);
            glass.IsHitTestVisible = false;
            field.Children.Add(glass);
            var hint = P.Label(L.T("查找文件", "Find files", "Rechercher des fichiers"), 13, P.Muted);
            hint.IsHitTestVisible = false;
            hint.Margin = new Thickness(33, 0, 0, 0);
            field.Children.Add(hint);
            var clear = P.Button("", "close", delegate { search.Clear(); search.Focus(); }, L.T("清除搜索", "Clear search", "Effacer la recherche"));
            clear.HorizontalAlignment = HorizontalAlignment.Right;
            clear.Visibility = Visibility.Collapsed;
            field.Children.Add(clear);
            P.Dock(tree, field, Dock.Top);
            var title = new DockPanel { Margin = new Thickness(14, 2, 14, 2), Height = 32 };
            var fold = P.Button("", "arrowUp", delegate { expanded.Clear(); DrawTree(); }, L.T("折叠所有文件夹", "Collapse all folders", "Replier tous les dossiers"));
            P.Dock(title, fold, Dock.Right);
            AttachMenu(title, null);
            treeBody.ContextMenu = FileMenu(null);
            var project = P.Label(name, 12, P.Muted, true);
            project.ToolTip = root;
            title.Children.Add(project);
            P.Dock(tree, title, Dock.Top);
            tree.Children.Add(treeBody);
            search.TextChanged += delegate {
                hint.Visibility = search.Text.Length == 0 ? Visibility.Visible : Visibility.Collapsed;
                clear.Visibility = search.Text.Length == 0 ? Visibility.Collapsed : Visibility.Visible;
                fold.Visibility = search.Text.Trim().Length == 0 ? Visibility.Visible : Visibility.Collapsed;
                project.Text = search.Text.Trim().Length == 0 ? name : L.T("搜索结果", "Search results", "Résultats de la recherche");
                Search();
            };
            search.PreviewKeyDown += delegate(object s, KeyEventArgs e) {
                if (e.Key == Key.Escape) { search.Clear(); e.Handled = true; }
                if ((e.Key == Key.Down || e.Key == Key.Enter) && !searching && treeBody.Child == rows && rows.Items.Count > 0) {
                    e.Handled = true;
                    if (e.Key == Key.Enter) Activate((Entry)rows.Items[0]);
                    else rows.FocusAt(0);
                }
            };
            compareTimer.Tick += delegate { compareTimer.Stop(); CheckDirty(); };
            PreviewKeyDown += OnKey;
            SelectPage(Page.Tree);
            body.Child = tree;
            Loaded += delegate {
                if (page == Page.Tree && folders.Count == 0) Search();
                else if (suspended && page == Page.Changes) git.Refresh();
                else if (suspended && page == Page.File && document == null) LoadFile(path, returnToGit);
                suspended = false;
            };
            Unloaded += delegate {
                if (Parent != null) return;
                suspended = true;
                ++fileVersion; ++searchVersion; ++treeVersion;
                folders.Clear();
                compareTimer.Stop();
                git.Deactivate();
            };
        }

        internal void OpenFile(string path) { Open(path, false); }
        internal void RestoreView(ProjectPanel old) {
            expanded.UnionWith(old.expanded);
            if (old.page==Page.File && !String.IsNullOrEmpty(old.path)) Open(old.path,old.returnToGit);
            else if(old.page==Page.Changes) ShowChanges();
            else if(!String.IsNullOrEmpty(old.search.Text)) search.Text=old.search.Text;
        }

        internal void ShowChanges() {
            if (!LeaveFile()) return;
            SelectPage(Page.Changes);
            Present(git, Fade);
            git.ShowStatus();
        }

        // A deeper view (a file, a diff) comes in from the right over the list it was
        // opened from, and leaves the same way; the list itself never moves.
        void Slide(bool deeper) {
            if (!IsLoaded || body.ActualWidth < 1 || !Motion.Enabled) return;
            if (deeper) {
                Motion.Ghost(body, under, new Look { Ms = Motion.Slow, Ease = Motion.InOut });
                Motion.From(body, body.ActualWidth, 0, Motion.Slow, Motion.Out);
            } else Motion.Ghost(body, over, new Look { X = body.ActualWidth, Ms = 230, Ease = Motion.InOut });
        }
        void Present(FrameworkElement view, int way) {
            if (body.Child == view) return;
            if (way == Push || way == Pop) Slide(way == Push);
            body.Child = view;
            if (way == Fade && IsLoaded) Motion.In(view, Motion.Soft); else Motion.Rest(view);
        }

        // The shell can rebuild for language/font changes without invoking either
        // discard prompt. Compare the actual text, including edits made before the timer fires.
        internal bool CanRefresh {
            get { return !asking && !saving && (editor == null || editor.Text == baseline) && git.CanRefresh; }
        }

        internal bool CanClose() {
            // Defer discarding until *both* prompts succeed. The shell may call
            // CanClose again from its close callback.
            if (!LeaveFile() || !git.CanClose(this)) return false;
            if (dirty) FinishEdit();
            return true;
        }

        void SelectPage(Page next) {
            ++fileVersion;
            ++searchVersion;
            compareTimer.Stop();
            document = null;
            baseline = null;
            editor = null;
            state = details = null;
            save = null;
            problem = null;
            dirty = false;
            if (page == Page.Changes && next != page) git.Deactivate();
            page = next;
            P.Active(filesTab, page != Page.Changes);
            P.Active(changesTab, page == Page.Changes);
        }

        void ShowTree() { ShowTree(Fade); }
        void ShowTree(int way) {
            if (!LeaveFile()) return;
            SelectPage(Page.Tree);
            Present(tree, way);
            if (refreshTree) { folders.Clear(); ++treeVersion; refreshTree = false; }
            Search();
        }

        void Back() {
            if (!returnToGit) { ShowTree(Pop); return; }
            if (!LeaveFile()) return;
            SelectPage(Page.Changes);
            Present(git, Pop);
            git.Refresh();
        }

        int changeVersion;
        internal async void WorkspaceChanged(bool gitOnly) {
            // A remote or agent edit may invalidate the tree/diff. Never tear down an
            // active editor or ask discard questions in response to a background event.
            if (!gitOnly) refreshTree=true;
            if (page==Page.File || (gitOnly && page!=Page.Changes)) return;
            int ticket=++changeVersion;
            await Task.Delay(300);
            if(ticket!=changeVersion || !IsLoaded || page==Page.File) return;
            if (page==Page.Changes) git.Refresh();
            else if(refreshTree) { refreshTree=false; Refresh(); }
        }

        void Refresh() {
            if (page == Page.Changes) git.Refresh();
            else if (page == Page.File) {
                if (LeaveFile()) LoadFile(path, returnToGit);
            } else {
                ++treeVersion;
                folders.Clear();
                Search();
            }
        }

        void OnKey(object sender, KeyEventArgs e) {
            if (e.Key == Key.F5) { e.Handled = true; if (!e.IsRepeat) Refresh(); }
            else if (Keyboard.Modifiers == ModifierKeys.Control && e.Key == Key.S && editor != null) {
                e.Handled = true;
                if (!e.IsRepeat) SaveClick();
            } else if (Keyboard.Modifiers == ModifierKeys.Control && e.Key == Key.P && page == Page.Tree) {
                e.Handled = true; search.Focus(); search.SelectAll();
            } else if (e.Key == Key.Escape && page == Page.File && !e.IsRepeat) {
                e.Handled = true;
                if (editor != null) EndEdit(); else Back();
            }
        }

        // The shell also calls this guard on workspace/window changes. Dialog save is
        // asynchronous; the modal WPF loop keeps dispatching until the PUT completes.
        bool LeaveFile() {
            if (asking) return false;
            if (saving || git.Busy) {
                notify(L.T("操作进行中，请稍候。", "An operation is in progress. Please wait.", "Une opération est en cours. Veuillez patienter."));
                return false;
            }
            CheckDirty();
            if (!dirty) return true;
            asking = true;
            try {
                return P.Confirm(this, L.T("保存修改？", "Save changes?", "Enregistrer les modifications ?"),
                    L.F("{0}\n有未保存的修改。若不保存，这些修改将丢失。", "{0}\nYour unsaved changes will be lost if you don’t save them.",
                        "{0}\nSi vous n’enregistrez pas vos modifications, elles seront perdues.", path),
                    L.T("保存", "Save", "Enregistrer"), L.T("不保存", "Don’t save", "Ne pas enregistrer"), SaveAsync);
            } finally { asking = false; }
        }

        // A flat, virtualized outline: only expanded directories are requested, and
        // no WPF objects are allocated for entries outside the viewport.
        sealed class Entry {
            internal string Path, Name, Git, Note;
            internal bool Directory, Ignored, Retry, Result;
            internal int Depth;
        }

        void DrawTree() {
            if (page != Page.Tree || search.Text.Trim().Length != 0) return;
            var visible = new List<Entry>();
            AppendFolder(visible, "", 0);
            treeBody.Child = rows;
            rows.Replace(visible);
            if (reveal != null) {
                var match = visible.Find(e => e.Path == reveal);
                if (match != null) {
                    rows.SelectedItem = match;
                    rows.ScrollIntoView(match);
                    reveal = null;
                }
            }
        }

        void AppendFolder(List<Entry> visible, string folder, int depth) {
            List<Entry> found;
            if (!folders.TryGetValue(folder, out found)) {
                folders.Add(folder, null);
                LoadFolder(folder, depth, treeVersion);
            }
            if (found == null || found.Count == 0) {
                visible.Add(new Entry { Path = folder, Depth = depth, Note = found == null ? L.T("正在读取…", "Loading…", "Chargement…") : L.T("空文件夹", "Empty folder", "Dossier vide") });
                return;
            }
            foreach (var item in found) {
                visible.Add(item);
                if (item.Directory && expanded.Contains(item.Path)) AppendFolder(visible, item.Path, depth + 1);
            }
        }

        async void LoadFolder(string folder, int depth, int version) {
            await Task.Yield(); // Do not re-enter AppendFolder even on a cache hit.
            await treeSlots.WaitAsync();
            try {
                if (version != treeVersion) return;
                var result = await api.Get(url + "/tree?path=" + J.Q(folder));
                if (version != treeVersion) return;
                var items = await Task.Run(() => J.A(result).Select(o => new Entry {
                    Name = J.S(o, "name"), Path = J.S(o, "path"), Directory = J.B(o, "dir"),
                    Git = J.S(o, "git"), Ignored = J.B(o, "ignored"), Depth = depth
                }).Where(item => item.Path.Length > folder.Length).ToList());
                if (version == treeVersion) folders[folder] = items;
            } catch (Exception ex) {
                if (version == treeVersion) folders[folder] = new List<Entry> { new Entry {
                    Path = folder, Depth = depth, Retry = true,
                    Note = L.F("读取失败，点击重试 · {0}", "Couldn’t load. Click to retry · {0}", "Échec de la lecture. Cliquez pour réessayer · {0}", ex.Message)
                } };
            } finally { treeSlots.Release(); }
            if (version == treeVersion) DrawTree();
        }

        async void Search() {
            int version = ++searchVersion;
            string query = search.Text.Trim();
            if (query.Length == 0) { searching = false; DrawTree(); return; }
            reveal = null;
            // What is on screen stays until the answer arrives, instead of blinking to a
            // notice at every key; only a search that takes a while says it is searching.
            searching = true;
            try {
                await Task.Delay(220);
                if (version != searchVersion) return;
                var asked = api.Get(url + "/files?q=" + J.Q(query));
                if (await Task.WhenAny(asked, Task.Delay(400)) != asked && version == searchVersion)
                    treeBody.Child = P.Empty("search", L.T("正在查找…", "Searching…", "Recherche…"));
                var result = await asked;
                if (version != searchVersion) return;
                var hits = J.A(result).Select(o => new Entry { Path = J.S(o, "path"), Name = P.Leaf(J.S(o, "path")),
                    Directory = J.B(o, "dir"), Result = true }).ToList();
                searching = false;
                if (hits.Count == 0) treeBody.Child = P.Empty("search", L.T("没有匹配的文件", "No matching files", "Aucun fichier correspondant"));
                else {
                    treeBody.Child = rows; rows.Replace(hits, false);
                    Motion.Play(rows, OpacityProperty, .45, 1, Motion.Med, Motion.Out);
                }
            } catch (Exception ex) {
                if (version == searchVersion) { searching = false; treeBody.Child = P.Empty("search", L.T("搜索失败", "Search failed", "Échec de la recherche"), ex.Message, Search); }
            }
        }

        FrameworkElement EntryRow(object value) {
            var item = (Entry)value;
            var row = new DockPanel { Background = Brushes.Transparent, MinHeight = 30,
                Margin = new Thickness(7 + Math.Min(14 * item.Depth, 210), 0, 9, 0), ToolTip = item.Note ?? item.Path };
            if (item.Note != null) {
                if (!String.IsNullOrEmpty(item.Path) && P.WritablePath(item.Path)) row.ContextMenu = FileMenu(null, item.Path);
                row.Children.Add(P.Label(item.Note, 12, item.Retry ? P.Red : P.Muted));
            } else {
                bool open = !item.Result && expanded.Contains(item.Path);
                var arrow = U.Icon(open ? "down" : "right", 11, P.Muted);
                if (!item.Directory) arrow.Visibility = Visibility.Hidden;
                P.Dock(row, arrow, Dock.Left);
                var icon = U.Icon(item.Directory ? "folder" : P.FileIcon(item.Name), 15, item.Directory ? "#DBAC89" : "#AAAFAF");
                icon.Margin = new Thickness(6, 0, 8, 0);
                P.Dock(row, icon, Dock.Left);
                AttachMenu(row, item);
                if (!String.IsNullOrEmpty(item.Git)) P.Dock(row, P.Label(item.Git, 12, P.StatusColor(item.Git), true), Dock.Right);
                row.Children.Add(P.CodeLabel(item.Result ? item.Path : item.Name, item.Ignored ? "#848482" : P.Ink));
            }
            row.MouseLeftButtonUp += delegate(object s, MouseButtonEventArgs e) { e.Handled = true; Activate(item); };
            return row;
        }

        void Activate(Entry item) {
            if (item.Retry) { folders.Remove(item.Path); DrawTree(); return; }
            if (item.Note != null) return;
            if (!item.Directory) { OpenFile(item.Path); return; }
            if (item.Result) {
                reveal = item.Path;
                for (string p = item.Path; p != ""; p = P.Parent(p)) expanded.Add(p);
                search.Clear();
            } else {
                if (!expanded.Add(item.Path)) expanded.Remove(item.Path);
                DrawTree();
            }
        }

        void TreeKey(object sender, KeyEventArgs e) {
            var item = rows.SelectedItem as Entry;
            if (item == null || e.OriginalSource is Button) return;
            if (e.Key == Key.F2 && item.Note == null) {
                e.Handled = true;
                if (!e.IsRepeat) NameEntry(P.Parent(item.Path), item.Directory, item.Path);
            } else if (e.Key == Key.Enter || e.Key == Key.Space || (e.Key == Key.Right && item.Directory && !expanded.Contains(item.Path))) {
                e.Handled = true; Activate(item);
            } else if (e.Key == Key.Left && !item.Result) {
                e.Handled = true;
                if (item.Directory && expanded.Contains(item.Path)) Activate(item);
                else for (int i = rows.SelectedIndex - 1; i >= 0; --i) {
                    if (((Entry)rows.Items[i]).Depth < item.Depth) { rows.FocusAt(i); break; }
                }
            }
        }

        void AttachMenu(DockPanel host, Entry item) {
            host.ContextMenu = FileMenu(item);
            var button = P.Button("", item == null ? "plus" : "more", null, item == null
                ? L.T("在项目根目录新建文件或文件夹", "New file or folder in project root", "Créer un fichier ou un dossier à la racine du projet")
                : L.T("文件操作", "File actions", "Actions sur les fichiers"));
            button.Click += delegate {
                var menu = FileMenu(item);
                menu.PlacementTarget = button;
                menu.Placement = System.Windows.Controls.Primitives.PlacementMode.Bottom;
                menu.IsOpen = true;
            };
            P.Dock(host, button, Dock.Right);
        }

        ContextMenu FileMenu(Entry item, string folder = "") {
            var menu = new ContextMenu { FontFamily = U.Font };
            // Only build the commands when requested; the tree recycles its rows.
            menu.Opened += delegate {
                if (menu.Items.Count != 0) return;
                string parent = item == null ? folder : item.Directory ? item.Path : P.Parent(item.Path);
                if (parent == "" || P.WritablePath(parent)) {
                    P.MenuItem(menu, L.T("新建文件", "New file", "Nouveau fichier"), () => NameEntry(parent, false, null));
                    P.MenuItem(menu, L.T("新建文件夹", "New folder", "Nouveau dossier"), () => NameEntry(parent, true, null));
                }
                if (item == null) return;
                if (P.WritablePath(item.Path))
                    P.MenuItem(menu, L.T("重命名", "Rename", "Renommer"), () => NameEntry(P.Parent(item.Path), item.Directory, item.Path), "F2");
                if (menu.Items.Count != 0) menu.Items.Add(new Separator());
                P.MenuItem(menu, L.T("复制相对路径", "Copy relative path", "Copier le chemin relatif"), () => P.Copy(item.Path, notify));
                P.MenuItem(menu, L.T("复制绝对路径", "Copy absolute path", "Copier le chemin absolu"), () => P.Copy(root + "/" + item.Path, notify));
            };
            return menu;
        }

        // Creation may include new subfolders (src/lib/file.cs). Renaming is
        // deliberately a single name in the original parent, never a move.
        void NameEntry(string parent, bool directory, string from) {
            if (!IsLoaded || page != Page.Tree || asking || saving || git.Busy) return;
            if ((parent.Length > 0 && !P.WritablePath(parent)) || (from != null && !P.WritablePath(from))) {
                notify(L.T("不能修改此路径。", "This path can’t be modified.", "Ce chemin ne peut pas être modifié."));
                return;
            }
            string title = from != null ? L.T("重命名", "Rename", "Renommer") : directory
                ? L.T("新建文件夹", "New folder", "Nouveau dossier") : L.T("新建文件", "New file", "Nouveau fichier");
            StackPanel content;
            var dialog = P.Dialog(this, title, out content);
            var location = P.CodeLabel(parent.Length == 0 ? root + "/" : parent + "/", P.Muted);
            location.ToolTip = location.Text;
            location.Margin = new Thickness(0, 10, 0, 6);
            content.Children.Add(location);
            var input = U.Input(from == null ? "" : P.Leaf(from));
            input.FontFamily = U.CodeFont; input.FontSize = U.CodeSize;
            input.ToolTip = directory ? L.T("文件夹名称", "Folder name", "Nom du dossier") : L.T("文件名", "File name", "Nom du fichier");
            content.Children.Add(input);
            var error = new Border();
            content.Children.Add(error);
            input.TextChanged += delegate { error.Child = null; };
            var actions = new WrapPanel { HorizontalAlignment = HorizontalAlignment.Right, Margin = new Thickness(0, 14, 0, 0) };
            var cancel = U.Button(L.T("取消", "Cancel", "Annuler"), delegate { dialog.DialogResult = false; });
            cancel.IsCancel = true;
            actions.Children.Add(cancel);
            string target = null;
            bool pending = false;
            var apply = P.Primary(from == null ? L.T("创建", "Create", "Créer") : title, async delegate {
                if (pending) return;
                string value = input.Text;
                string dest = parent.Length == 0 ? value : parent + "/" + value;
                if (!P.WritablePath(dest) || (from != null && value.Contains("/"))) {
                    error.Child = P.Note(L.T("名称无效。请勿使用绝对路径、..、保留名称或 Git 内部路径。",
                        "Invalid name. Avoid absolute paths, .., reserved names and Git internals.",
                        "Nom incorrect. Évitez les chemins absolus, .., les noms réservés et les chemins internes de Git."));
                    input.Focus(); return;
                }
                if (from == dest) { dialog.DialogResult = false; return; }
                pending = true; actions.IsEnabled = false; input.IsReadOnly = true;
                error.Child = null;
                try {
                    await Task.Run(() => Document.CheckOperation(root, parent, from, dest));
                    object operation = from == null ? (object)new { op = "create", path = dest, dir = directory }
                        : new { op = "rename", from = from, to = dest };
                    var result = await api.Send("POST", url + "/fs", operation);
                    if (!J.B(result, "ok")) throw new IOException(L.T("无法确认操作结果，请刷新。",
                        "Couldn’t confirm the operation. Refresh to check.", "Opération non confirmée. Actualisez pour vérifier."));
                    target = dest;
                } catch (Exception ex) {
                    var response = ex as ApiException;
                    error.Child = P.Note(response != null && response.Status == 409
                        ? L.T("已存在同名文件或文件夹。", "That name is already in use.", "Ce nom est déjà utilisé.")
                        : L.F("操作失败：{0}", "Operation failed: {0}", "Échec de l’opération : {0}", ex.Message));
                } finally { pending = false; actions.IsEnabled = true; input.IsReadOnly = false; }
                if (target != null) dialog.DialogResult = true;
                else input.Focus();
            });
            apply.IsDefault = true;
            actions.Children.Add(apply);
            content.Children.Add(actions);
            dialog.Closing += delegate(object s, System.ComponentModel.CancelEventArgs e) { e.Cancel = pending; };
            dialog.Loaded += delegate {
                input.Focus();
                int dot = input.Text.LastIndexOf('.');
                input.Select(0, !directory && dot > 0 ? dot : input.Text.Length);
            };
            asking = true;
            try { if (dialog.ShowDialog() != true) return; }
            finally { asking = false; }

            if (from != null && directory) {
                foreach (var old in expanded.Where(f => f == from || f.StartsWith(from + "/", StringComparison.Ordinal)).ToArray()) {
                    expanded.Remove(old);
                    expanded.Add(target + old.Substring(from.Length));
                }
            }
            for (string folder = P.Parent(target); folder != ""; folder = P.Parent(folder)) expanded.Add(folder);
            if (from == null && directory) expanded.Add(target);
            reveal = target;
            ++changeVersion; ++treeVersion;
            folders.Clear(); refreshTree = false;
            if (search.Text.Length != 0) search.Clear(); else DrawTree();
            if (from == null && !directory) OpenFile(target);
        }

        // All file operations use a workspace-relative path. Do not treat an
        // absolute reference from another project as a relative one in this one.
        void Open(string requested, bool fromGit) {
            string file = (requested ?? "").Replace('\\', '/');
            if (file.Length >= 4 && file[0] == '/' && file[2] == ':' && file[3] == '/') file = file.Substring(1);
            if (root.Length > 0 && file.StartsWith(root + "/", StringComparison.OrdinalIgnoreCase)) file = file.Substring(root.Length + 1);
            while (file.StartsWith("./", StringComparison.Ordinal)) file = file.Substring(2);
            if (!P.SafePath(file)) {
                notify(L.T("只能打开当前项目内的文件。", "Only files in this project can be opened.", "Seuls les fichiers de ce projet peuvent être ouverts."));
                return;
            }
            if (page == Page.File && path == file && document != null) { if (editor != null) editor.Focus(); return; }
            if (LeaveFile()) LoadFile(file, fromGit);
        }

        internal sealed class Document {
            internal string File, Kind, ReadOnlyReason;
            internal object Mtime;
            internal long Size;
            internal ProjectLines Lines;
            internal BitmapSource Picture;
            internal bool Bom;
            internal bool Editable { get { return Lines != null && ReadOnlyReason == null && !Lines.Large; } }
            internal string Raw { get { return Bom ? "\uFEFF" + Lines.Source : Lines.Source; } }
            internal string Info {
                get {
                    string info = P.Bytes(Size);
                    if (Lines == null) return info;
                    if (ReadOnlyReason == null) info = (Bom ? "UTF-8 BOM" : "UTF-8") + "    " + Lines.EolName + "    " + info;
                    string count = Lines.Count == 1 ? L.T("1 行", "1 line", "1 ligne") :
                        L.F("{0} 行", "{0} lines", "{0} lignes", Lines.Count + (Lines.Truncated ? "+" : ""));
                    return count + "    " + info;
                }
            }

            // mtimeMs may contain fractional milliseconds. Never pass it through J.N.
            internal static object Timestamp(object result) {
                object value = J.Get(result, "mtime");
                if (value is decimal || value is long || value is int) return value;
                if (value is double && !Double.IsInfinity((double)value) && !Double.IsNaN((double)value)) return value;
                return null;
            }

            internal static Document Read(string file, object result, string root) {
                if (J.S(result, "path", file) != file)
                    throw new InvalidDataException(L.T("返回的文件路径不匹配。", "The returned path doesn’t match the requested file.",
                        "Le chemin renvoyé ne correspond pas au fichier demandé."));
                var doc = new Document { File = file, Kind = J.S(result, "kind"), Mtime = Timestamp(result), Size = J.N(result, "size") };
                if (doc.Kind == "text") {
                    string raw = J.Get(result, "content") as string;
                    if (raw == null) throw new InvalidDataException(L.T("未收到完整的文件内容。", "The file contents are incomplete.", "Le contenu du fichier est incomplet."));
                    doc.Bom = raw.Length > 0 && raw[0] == '\uFEFF';
                    doc.Lines = new ProjectLines(doc.Bom ? raw.Substring(1) : raw, false);
                    if (J.B(result, "lossy"))
                        doc.ReadOnlyReason = L.T("非 UTF-8 文本，部分字符可能无法显示。为避免损坏，仅供预览。",
                            "This file isn’t valid UTF-8. Some characters may not display. Editing is disabled to prevent data loss.",
                            "Ce fichier n’est pas encodé en UTF-8. Certains caractères peuvent s’afficher incorrectement. La modification est désactivée pour éviter toute perte de données.");
                    else if (raw.IndexOf('\0') >= 0)
                        doc.ReadOnlyReason = L.T("文本包含空字符，仅供预览。", "This text contains null characters. Preview only.",
                            "Ce texte contient des caractères nuls. Aperçu uniquement.");
                    else if (doc.Mtime == null)
                        doc.ReadOnlyReason = L.T("缺少文件版本信息，无法安全保存。",
                            "File version missing. Saving is disabled to protect your changes.",
                            "Version du fichier inconnue. L’enregistrement est désactivé pour protéger vos modifications.");
                    else if (J.Get(result, "size") != null && Encoding.UTF8.GetByteCount(raw) != doc.Size)
                        doc.ReadOnlyReason = L.T("文件大小与内容不一致，请刷新后重试。",
                            "The file size doesn’t match its contents. Refresh and try again.",
                            "La taille du fichier ne correspond pas à son contenu. Actualisez et réessayez.");
                    else if (!P.WritablePath(file))
                        doc.ReadOnlyReason = L.T("Git 内部文件仅供预览。", "Internal Git files are read-only.", "Les fichiers internes de Git sont en lecture seule.");
                } else if (doc.Kind == "image") {
                    try { doc.Picture = ReadImage(root, file, doc.Size); }
                    catch (Exception) {
                        doc.ReadOnlyReason = L.T("图片过大、格式不受支持或无法在本机读取。",
                            "The image is too large, unsupported or unavailable locally.",
                            "L’image est trop volumineuse, non prise en charge ou inaccessible sur cet ordinateur.");
                    }
                }
                return doc;
            }

            // Check each component below the trusted workspace root, not just
            // the leaf: a junction can otherwise redirect an ordinary file.
            static string LocalPath(string root, string file, bool allowMissing = false) {
                string target = Path.GetFullPath(root + "/");
                foreach (string part in file.Split('/')) {
                    target = Path.Combine(target, part);
                    FileAttributes attributes;
                    try { attributes = System.IO.File.GetAttributes(target); }
                    catch (FileNotFoundException) { if (allowMissing) break; throw; }
                    catch (DirectoryNotFoundException) { if (allowMissing) break; throw; }
                    if ((attributes & FileAttributes.ReparsePoint) != 0)
                        throw new IOException(L.T("路径包含符号链接或重解析点，请在原始目录中操作。",
                            "The path contains a symbolic link or reparse point. Use the original folder.",
                            "Le chemin contient un lien symbolique ou un point d’analyse. Utilisez le dossier d’origine."));
                }
                return target;
            }

            internal static void CheckOperation(string root, string parent, string from, string dest) {
                // The fs endpoint resolves paths lexically. Refuse to follow a junction
                // even when only an ancestor exists and the rest is being created.
                if (!Regex.IsMatch(root + "/", "^([a-zA-Z]:/|//[^/]+/[^/]+)") || !Directory.Exists(root + "/"))
                    throw new IOException(L.T("无法验证项目目录。", "Can’t verify the project folder.", "Impossible de vérifier le dossier du projet."));
                if (from != null) LocalPath(root, from);
                else if (parent.Length > 0) LocalPath(root, parent);
                LocalPath(root, dest, true);
            }

            internal static void CheckTarget(string root, string file) {
                if (Regex.IsMatch(root + "/", "^[a-zA-Z]:/") || root.StartsWith("//", StringComparison.Ordinal))
                    LocalPath(root, file);
            }

            // The JSON endpoint supplies image metadata only. Decode a bounded
            // local raster off the dispatcher and release it before presentation.
            internal static BitmapSource ReadImage(string root, string file, long size) {
                if (size <= 0 || size > 16 * 1024 * 1024 || !Regex.IsMatch(root + "/", "^[a-zA-Z]:/") ||
                    new DriveInfo(root.Substring(0, 1)).DriveType != DriveType.Fixed) throw new IOException();
                string target = LocalPath(root, file);
                using (var stream = new FileStream(target, FileMode.Open, FileAccess.Read, FileShare.Read)) {
                    if (stream.Length != size) throw new IOException();
                    var frame = BitmapFrame.Create(stream, BitmapCreateOptions.DelayCreation | BitmapCreateOptions.IgnoreColorProfile, BitmapCacheOption.None);
                    if ((long)frame.PixelWidth * frame.PixelHeight > 32000000 || frame.PixelWidth > 16384 || frame.PixelHeight > 16384) throw new IOException();
                    stream.Position = 0;
                    var bitmap = new BitmapImage();
                    bitmap.BeginInit();
                    bitmap.CacheOption = BitmapCacheOption.OnLoad;
                    bitmap.CreateOptions = BitmapCreateOptions.IgnoreColorProfile;
                    bitmap.StreamSource = stream;
                    if (frame.PixelWidth > 1400) bitmap.DecodePixelWidth = 1400;
                    bitmap.EndInit();
                    bitmap.Freeze();
                    return bitmap;
                }
            }
        }

        async void LoadFile(string file, bool fromGit) {
            int way = page != Page.File ? Push : path == file ? Still : Fade;
            SelectPage(Page.File);
            int version = fileVersion;
            path = file;
            returnToGit = fromGit;
            var view = new DockPanel();
            P.Dock(view, P.Rule(P.FileHeader(file, Back)), Dock.Top);
            var preview = new Border { Child = P.Empty("file", L.T("正在读取…", "Loading…", "Chargement…")) };
            view.Children.Add(preview);
            Present(view, way);
            try {
                object result = await api.Get(url + "/file?path=" + J.Q(file));
                if (version != fileVersion) return;
                var next = await Task.Run(() => Document.Read(file, result, root));
                if (version != fileVersion) return;
                document = next;
                ShowDocument();
            } catch (Exception ex) {
                if (version == fileVersion) preview.Child = P.Empty("file", L.T("无法打开文件", "Couldn’t open file", "Impossible d’ouvrir le fichier"), ex.Message, Refresh);
            }
        }

        void ShowDocument() {
            var doc = document;
            var view = new DockPanel();
            var header = P.FileHeader(path, Back);
            bool editing = editor != null;
            if (editing) {
                save = P.Primary(L.T("保存", "Save", "Enregistrer"), SaveClick, L.T("保存 (Ctrl+S)", "Save (Ctrl+S)", "Enregistrer (Ctrl+S)"));
                save.IsEnabled = dirty && !saving;
                P.InsertRight(header, save);
                P.InsertRight(header, P.Button(L.T("预览", "Preview", "Aperçu"), "", EndEdit, L.T("返回预览", "Back to preview", "Revenir à l’aperçu")));
            } else if (doc.Editable) {
                P.InsertRight(header, P.Button(L.T("编辑", "Edit", "Modifier"), "edit", StartEdit, L.T("编辑文件", "Edit file", "Modifier le fichier")));
            }
            if (doc.Lines != null) P.InsertRight(header, P.Button("", "copy", delegate {
                P.Copy(editing ? editor.Text : doc.Lines.Source, notify);
            }, L.T("复制全部内容", "Copy all contents", "Copier tout le contenu")));
            P.Dock(view, P.Rule(header), Dock.Top);
            problem = new Border();
            P.Dock(view, problem, Dock.Top);
            state = P.Label("", 11, P.Muted);
            var footer = new DockPanel { Margin = new Thickness(14, 0, 14, 0), Height = 30 };
            P.Dock(footer, state, Dock.Right);
            if (doc.Lines != null) {
                if (doc.ReadOnlyReason != null) problem.Child = P.Note(doc.ReadOnlyReason);
                else if (!editing && doc.Lines.Large && !doc.Lines.Clipped)
                    problem.Child = P.Note(L.T("文件较大，仅供预览。", "Large file. Preview only.", "Fichier volumineux. Aperçu uniquement."));
                state.Text = editing ? L.T("编辑中", "Editing", "Modification") : doc.Editable ? L.T("预览", "Preview", "Aperçu") : L.T("只读", "Read-only", "Lecture seule");
            }
            details = P.Label(doc.Info, 11, P.Muted);
            details.ToolTip = details.Text;
            state.Margin = new Thickness(8, 0, 0, 0);
            footer.Children.Add(details);
            P.Dock(view, P.Rule(footer, true), Dock.Bottom);
            if (editing) view.Children.Add(editor);
            else if (doc.Lines != null) {
                view.Children.Add(doc.Lines.Count == 0 ? P.Empty("file", L.T("空文件", "Empty file", "Fichier vide")) : doc.Lines.View(path, notify));
            } else if (doc.Picture != null) {
                var image = new Image { Source = doc.Picture, Stretch = Stretch.Uniform, StretchDirection = StretchDirection.DownOnly, Margin = new Thickness(18) };
                RenderOptions.SetBitmapScalingMode(image, BitmapScalingMode.HighQuality);
                view.Children.Add(image);
            } else {
                string title = doc.Kind == "too_large"
                    ? L.T("文件过大，无法预览", "File too large to preview", "Fichier trop volumineux pour l’aperçu")
                    : doc.Kind == "image" ? L.T("无法预览图片", "Image preview unavailable", "Aperçu de l’image indisponible")
                    : L.T("无法预览二进制文件", "Binary files can’t be previewed", "Aperçu indisponible pour les fichiers binaires");
                view.Children.Add(P.Empty("file", title, doc.ReadOnlyReason));
            }
            body.Child = view;
            // The frame is the one already on screen; only what it holds arrives.
            var held = view.Children[view.Children.Count - 1] as FrameworkElement;
            if (held != null && !(held is StackPanel)) Motion.In(held, Motion.Fade);
        }

        void StartEdit() {
            if (editor != null || document == null || !document.Editable) return;
            var box = new TextBox {
                VerticalContentAlignment = VerticalAlignment.Top, AcceptsReturn = true, AcceptsTab = true, TextWrapping = TextWrapping.NoWrap,
                HorizontalScrollBarVisibility = ScrollBarVisibility.Auto, VerticalScrollBarVisibility = ScrollBarVisibility.Auto,
                Background = U.Brush(P.Base), Foreground = U.Brush(P.Ink), CaretBrush = U.Brush(P.Ink), SelectionBrush = U.Brush("#92634F"),
                FontFamily = U.CodeFont, FontSize = U.CodeSize, Padding = new Thickness(12, 9, 12, 9), BorderThickness = new Thickness(0),
                UndoLimit = 100, IsUndoEnabled = false, AllowDrop = false, Text = document.Lines.Source
            };
            TextBlock.SetLineHeight(box, Math.Ceiling(U.CodeSize * 1.6));
            // WPF normally retains even mixed CR/LF separators in plain TextBox.Text.
            // If a host normalizes them, never allow a lossy round trip.
            if (box.Text != document.Lines.Source) {
                problem.Child = P.Note(L.T("编辑器无法无损载入此文件，仅供预览。",
                    "The editor can’t load this file without data loss. Preview only.",
                    "L’éditeur ne peut pas charger ce fichier sans perte de données. Aperçu uniquement."));
                return;
            }
            baseline = box.Text;
            box.IsUndoEnabled = true;
            editor = box;
            box.TextChanged += delegate {
                if (editor != box) return;
                SetDirty(true);
                compareTimer.Stop(); compareTimer.Start();
            };
            ShowDocument();
            box.Focus();
        }

        void EndEdit() {
            if (editor != null && LeaveFile()) FinishEdit();
        }

        void FinishEdit() {
            compareTimer.Stop();
            editor = null;
            baseline = null;
            dirty = false;
            ShowDocument();
        }

        void SetDirty(bool changed) {
            dirty = changed;
            save.IsEnabled = changed && !saving;
            state.Text = saving ? L.T("正在保存…", "Saving…", "Enregistrement…")
                : changed ? L.T("●  未保存", "●  Unsaved", "●  Non enregistré") : L.T("编辑中", "Editing", "Modification");
            state.Foreground = U.Brush(changed ? P.Accent : P.Muted);
        }

        void CheckDirty() {
            if (editor != null && dirty && !saving) SetDirty(editor.Text != baseline);
        }

        async void SaveClick() { await SaveAsync(); }

        async Task<bool> SaveAsync() {
            if (saving || editor == null || document == null || document.ReadOnlyReason != null) return false;
            CheckDirty();
            if (!dirty) return true;
            var doc = document;
            string draft = editor.Text;
            saving = true;
            compareTimer.Stop();
            editor.IsReadOnly = true;
            SetDirty(true);
            problem.Child = null;
            try {
                string text = doc.Lines.RestoreEndings(draft);
                string raw = (doc.Bom ? "\uFEFF" : "") + text;
                int bytes = new UTF8Encoding(false, true).GetByteCount(raw);
                if (bytes > 2000000 || raw.IndexOf('\0') >= 0)
                    throw new InvalidDataException(L.T("内容超过 2 MB 或包含空字符，未写入文件。",
                        "The content exceeds 2 MB or contains null characters. Nothing was written.",
                        "Le contenu dépasse 2 Mo ou contient des caractères nuls. Rien n’a été écrit."));
                string original = doc.Raw;
                if (raw != original) {
                    var lines = await Task.Run(delegate {
                        Document.CheckTarget(root, doc.File);
                        return new ProjectLines(text, false);
                    });
                    // Also compare content: file systems can reuse a timestamp, and
                    // the server allows a small tolerance in the mtime comparison.
                    var current = await api.Get(url + "/file?path=" + J.Q(doc.File));
                    if (J.S(current, "path", doc.File) != doc.File || J.S(current, "kind") != "text" || J.B(current, "lossy") ||
                        !Object.Equals(Document.Timestamp(current), doc.Mtime) || (J.Get(current, "content") as string) != original)
                        throw new IOException(L.T("磁盘上的文件已更改。请复制草稿后刷新文件，再合并修改。",
                            "The file changed on disk. Copy your draft, reload the file, then merge your changes.",
                            "Le fichier a changé sur le disque. Copiez votre brouillon, rechargez le fichier, puis fusionnez vos modifications."));
                    var result = await api.Send("PUT", url + "/file", new { path = doc.File, content = raw, mtime = doc.Mtime });
                    var timestamp = Document.Timestamp(result);
                    if (timestamp == null)
                        throw new IOException(L.T("无法确认保存结果。请复制草稿并刷新文件。",
                            "Couldn’t confirm the save. Copy your draft and reload the file.",
                            "Enregistrement non confirmé. Copiez votre brouillon et rechargez le fichier."));
                    doc.Mtime = timestamp;
                    doc.Size = bytes;
                    doc.Lines = lines;
                    details.ToolTip = details.Text = doc.Info;
                    refreshTree = true;
                }
                baseline = draft;
                dirty = editor.Text != draft;
                return !dirty;
            } catch (Exception ex) {
                problem.Child = P.Note(L.F("保存失败，草稿已保留。{0}", "Save failed. Your draft was kept. {0}",
                    "Échec de l’enregistrement. Votre brouillon est conservé. {0}", ex.Message));
                return false;
            } finally {
                saving = false;
                editor.IsReadOnly = false;
                SetDirty(dirty);
                if (!dirty) { state.Text = L.T("已保存", "Saved", "Enregistré"); state.Foreground = U.Brush(P.Green); Motion.In(state, Motion.Soft); }
            }
        }
    }

    // Text and unified diffs share a compact index. Scanning runs on a worker;
    // only visible lines get substrings, highlighting, or visual elements.
    internal sealed class ProjectLines {
        const int MaxRows = 120000, MaxColumns = 2048;
        struct Line {
            internal int Start, Length, Left, Right;
            internal char Kind;
        }
        readonly List<Line> lines = new List<Line>();
        readonly bool diff, mixed;
        readonly string ending;
        internal readonly string Source;
        internal readonly int Longest;
        readonly int maxLineNumber;
        internal readonly bool Truncated;
        internal int Count { get { return lines.Count; } }
        internal bool Large { get { return Source.Length > 524288 || Count > 30000 || Longest > 8192; } }
        internal bool Clipped { get { return Longest > MaxColumns || Truncated; } }
        internal string EolName { get { return mixed ? L.T("混合换行", "Mixed line endings",
            "Fins de ligne mixtes") : ending == "\r\n" ? "CRLF" : ending == "\r" ? "CR" : "LF"; } }
        static readonly Regex Hunk = new Regex(@"^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@");
        static readonly Regex Tokens = new Regex(@"//.*|#[^\r\n]*|""(?:[^""\\]|\\.)*""|'(?:[^'\\]|\\.)*'|\b(?:break|case|catch|class|const|continue|def|do|else|enum|export|extends|false|finally|for|foreach|from|function|if|import|in|interface|internal|let|namespace|new|null|private|public|return|static|string|switch|this|throw|true|try|type|using|var|void|while|async|await|yield|\d+)\b");

        internal ProjectLines(string text, bool diff) {
            Source = text;
            this.diff = diff;
            int left = 0, right = 0;
            bool inside = false;
            for (int i = 0; i < text.Length;) {
                if (lines.Count == MaxRows) { Truncated = true; break; }
                int start = i;
                while (i < text.Length && text[i] != '\r' && text[i] != '\n') i++;
                int length = i - start;
                Longest = Math.Max(Longest, length);
                if (i < text.Length) {
                    string separator = text[i++] == '\n' ? "\n" : "\r";
                    if (separator == "\r" && i < text.Length && text[i] == '\n') { separator = "\r\n"; i++; }
                    if (ending == null) ending = separator;
                    else if (ending != separator) mixed = true;
                }
                var row = new Line { Start = start, Length = length };
                if (!diff) row.Right = lines.Count + 1;
                else {
                    char c = text[start];
                    if (c == '@') {
                        var match = Hunk.Match(text.Substring(start, Math.Min(120, length)));
                        inside = match.Success && Int32.TryParse(match.Groups[1].Value, out left) && Int32.TryParse(match.Groups[2].Value, out right);
                        row.Kind = '@';
                    } else if (inside && (c == '+' || c == '-' || c == ' ')) {
                        row.Kind = c;
                        if (c != '+') row.Left = left++;
                        if (c != '-') row.Right = right++;
                    } else {
                        if (c != '\\') inside = false;
                        // Suppress only actual patch headers. Combined conflict
                        // diffs may contain unnumbered lines beginning with +/-.
                        if (length >= 4 && (String.CompareOrdinal(text, start, "diff ", 0, 5) == 0 ||
                            String.CompareOrdinal(text, start, "index ", 0, 6) == 0 ||
                            String.CompareOrdinal(text, start, "--- ", 0, 4) == 0 ||
                            String.CompareOrdinal(text, start, "+++ ", 0, 4) == 0)) continue;
                    }
                }
                maxLineNumber = Math.Max(maxLineNumber, Math.Max(row.Left, row.Right));
                lines.Add(row);
            }
        }

        internal string RestoreEndings(string draft) {
            // Unlike a browser textarea, TextBox preserves existing mixed endings.
            // For uniform files convert newly typed/pasted Windows breaks as well.
            if (mixed) return draft;
            string lf = draft.Replace("\r\n", "\n").Replace('\r', '\n');
            return ending == null || ending == "\n" ? lf : lf.Replace("\n", ending);
        }

        internal FrameworkElement View(string file, Action<string> notify) {
            if (Count == 0) return P.Empty("code", L.T("没有可显示的文本差异", "No text differences to show", "Aucune différence de texte à afficher"));
            bool highlight = !diff && P.FileIcon(file) == "code";
            // Measure the gutter once for this view, not once per virtualized row.
            var sample = P.CodeLabel(new string('8', Math.Max(3, maxLineNumber.ToString().Length)));
            sample.Measure(new Size(Double.PositiveInfinity, Double.PositiveInfinity));
            double gutter = Math.Ceiling(sample.DesiredSize.Width) + 14;
            var list = new ProjectList(o => Render((Line)o, highlight, gutter), true) { SelectionMode = SelectionMode.Extended };
            list.ItemsSource = lines;
            list.PreviewKeyDown += delegate(object s, KeyEventArgs e) {
                if (Keyboard.Modifiers != ModifierKeys.Control) return;
                // Avoid materializing tens of thousands of selection records.
                if (e.Key == Key.A && Count > 5000) {
                    e.Handled = true;
                    notify(L.T("大文件可用右上角的复制按钮复制全文。",
                        "For large files, use the copy button at the top right to copy all text.",
                        "Pour les fichiers volumineux, utilisez le bouton de copie en haut à droite pour copier tout le texte."));
                } else if (e.Key == Key.C && list.SelectedItems.Count > 0) {
                    e.Handled = true;
                    P.Copy(String.Join(Environment.NewLine, list.SelectedItems.Cast<Line>().OrderBy(l => l.Start)
                        .Select(l => Source.Substring(l.Start, l.Length))), notify);
                }
            };
            if (!Clipped) return list;
            var box = new DockPanel();
            P.Dock(box, P.Note(Truncated
                ? L.T("仅预览前 12 万行，复制全部不受影响。",
                    "Only the first 120,000 lines are shown. Copy all still copies the full text.",
                    "Seules les 120 000 premières lignes sont affichées. La copie intégrale reste possible.")
                : L.T("仅预览长行的前 2,048 个字符，原文不变。",
                    "Only the first 2,048 characters of each line are shown. The original text is unchanged.",
                    "Seuls les 2 048 premiers caractères de chaque ligne sont affichés. Le texte d’origine reste intact.")), Dock.Top);
            box.Children.Add(list);
            return box;
        }

        FrameworkElement Render(Line line, bool highlight, double gutter) {
            bool plus = line.Kind == '+', minus = line.Kind == '-', hunk = line.Kind == '@';
            string color = plus ? "#B6E2C2" : minus ? "#F2B5AF" : hunk ? "#A3C3E1" : diff && line.Kind == 0 ? P.Muted : "#DFDFDD";
            var row = new DockPanel { MinHeight = Math.Ceiling(U.CodeSize * 1.6),
                Background = plus ? U.Brush("#61225B38") : minus ? U.Brush("#61722F2A") : hunk ? U.Brush("#70304759") : Brushes.Transparent };
            if (diff) P.Dock(row, Number(line.Left, gutter), Dock.Left);
            P.Dock(row, Number(line.Right, gutter), Dock.Left);
            int n = Math.Min(MaxColumns, line.Length);
            if (n < line.Length && Char.IsHighSurrogate(Source[line.Start + n - 1])) n--;
            string value = Source.Substring(line.Start, n).Replace("\t", "    ") + (n < line.Length ? " …" : "");
            var code = P.CodeLabel("", color);
            code.TextTrimming = TextTrimming.None;
            code.Margin = new Thickness(5, 0, 15, 0);
            if (!highlight || value.Length > 360) code.Text = value;
            else {
                int at = 0;
                foreach (Match m in Tokens.Matches(value)) {
                    if (m.Index > at) code.Inlines.Add(value.Substring(at, m.Index - at));
                    char c = m.Value[0];
                    string tint = c == '/' || c == '#' ? "#8C9C88" : c == '\'' || c == '"' ? "#DAB792" : Char.IsDigit(c) ? "#A9C9A2" : "#A9BCDE";
                    code.Inlines.Add(new System.Windows.Documents.Run(m.Value) { Foreground = U.Brush(tint) });
                    at = m.Index + m.Length;
                }
                if (at < value.Length) code.Inlines.Add(value.Substring(at));
            }
            row.Children.Add(code);
            return row;
        }

        static TextBlock Number(int n, double width) {
            var number = P.CodeLabel(n > 0 ? n.ToString() : "", "#878783");
            number.Width = width;
            number.TextAlignment = TextAlignment.Right;
            number.Padding = new Thickness(0, 0, 6, 0);
            return number;
        }
    }

    internal sealed class ProjectList : ListBox {
        readonly Func<object, FrameworkElement> render;
        internal ProjectList(Func<object, FrameworkElement> render, bool code, bool passive = false) {
            this.render = render;
            Background = Brushes.Transparent;
            BorderThickness = new Thickness(0);
            Padding = code ? new Thickness(0, 7, 0, 7) : new Thickness(7, 0, 7, 6);
            ScrollViewer.SetCanContentScroll(this, true);
            ScrollViewer.SetHorizontalScrollBarVisibility(this, code ? ScrollBarVisibility.Auto : ScrollBarVisibility.Disabled);
            ScrollViewer.SetVerticalScrollBarVisibility(this, ScrollBarVisibility.Auto);
            VirtualizingPanel.SetIsVirtualizing(this, true);
            VirtualizingPanel.SetVirtualizationMode(this, VirtualizationMode.Recycling);
            VirtualizingPanel.SetScrollUnit(this, ScrollUnit.Pixel);
            VirtualizingPanel.SetCacheLength(this, new VirtualizationCacheLength(0.25));
            // Lines of code light up at once under the pointer (a fading trail down a file
            // would only smear); rows of a list fade like every other row in the app.
            ItemContainerStyle = (Style)System.Windows.Markup.XamlReader.Parse(U.ThemeMarkup(RowStyle
                .Replace("{corner}", code ? "0" : "6").Replace("{hover}", code ? "#262626" : "#303030").Replace("{chosen}", code ? "#384456" : "#3B3532")
                .Replace("{in}", code ? "0" : "0.11").Replace("{out}", code ? "0" : "0.19")
                .Replace("{more}", passive ? "<Setter Property='IsHitTestVisible' Value='False'/>" : code ? "" : "<Setter Property='Cursor' Value='Hand'/>")));
            Loaded += delegate {
                if (gliding) return;
                var view = Scroller(this);
                if (view != null) { gliding = true; Glide.Attach(view); }
            };
        }
        bool gliding;
        static ScrollViewer Scroller(DependencyObject root) {
            for (int i = 0; i < VisualTreeHelper.GetChildrenCount(root); i++) {
                var child = VisualTreeHelper.GetChild(root, i); var view = child as ScrollViewer;
                if (view != null) return view;
                view = Scroller(child);
                if (view != null) return view;
            }
            return null;
        }
        const string RowStyle = @"<Style xmlns='http://schemas.microsoft.com/winfx/2006/xaml/presentation' xmlns:x='http://schemas.microsoft.com/winfx/2006/xaml' TargetType='ListBoxItem'>
 <Setter Property='Background' Value='Transparent'/><Setter Property='FocusVisualStyle' Value='{x:Null}'/>{more}
 <Setter Property='Template'><Setter.Value><ControlTemplate TargetType='ListBoxItem'>
  <Grid Background='{TemplateBinding Background}'>
   <Border x:Name='hover' CornerRadius='{corner}' Background='{hover}' Opacity='0'/>
   <Border x:Name='chosen' CornerRadius='{corner}' Background='{chosen}' Opacity='0'/>
   <ContentPresenter/>
  </Grid>
  <ControlTemplate.Triggers>
   <Trigger Property='IsMouseOver' Value='True'>
    <Trigger.EnterActions><BeginStoryboard><Storyboard><DoubleAnimation Storyboard.TargetName='hover' Storyboard.TargetProperty='Opacity' To='1' Duration='0:0:{in}'/></Storyboard></BeginStoryboard></Trigger.EnterActions>
    <Trigger.ExitActions><BeginStoryboard><Storyboard><DoubleAnimation Storyboard.TargetName='hover' Storyboard.TargetProperty='Opacity' To='0' Duration='0:0:{out}'/></Storyboard></BeginStoryboard></Trigger.ExitActions>
   </Trigger>
   <Trigger Property='IsSelected' Value='True'><Setter TargetName='chosen' Property='Opacity' Value='1'/></Trigger>
  </ControlTemplate.Triggers>
 </ControlTemplate></Setter.Value></Setter>
</Style>";

        protected override void PrepareContainerForItemOverride(DependencyObject element, object item) {
            base.PrepareContainerForItemOverride(element, item);
            ((ListBoxItem)element).Content = render(item);
        }

        internal void Replace(System.Collections.IList items, bool preserve = true) {
            object prior = SelectedItem;
            bool focused = IsKeyboardFocusWithin;
            ItemsSource = items;
            if (preserve && prior != null && items.Contains(prior)) {
                SelectedItem = prior;
                if (focused) FocusAt(SelectedIndex);
            } else if (!preserve && items.Count > 0) ScrollIntoView(items[0]);
        }

        internal void FocusAt(int index) {
            if (index < 0 || index >= Items.Count) return;
            SelectedIndex = index;
            ScrollIntoView(SelectedItem);
            Dispatcher.BeginInvoke(DispatcherPriority.Loaded, new Action(delegate {
                if (SelectedIndex != index || !IsVisible) return;
                var item = ItemContainerGenerator.ContainerFromIndex(index) as ListBoxItem;
                if (item != null) item.Focus();
            }));
        }
    }

    internal static class ProjectUI {
        internal const string Base = "#1E1E1E", Group = "#282828", Line = "#3D3D3D", Ink = "#E8E8E6", Muted = "#A4A4A1";
        internal const string Accent = "#D98B6D", Green = "#91CFA1", Red = "#EB9992";

        static readonly Regex DeviceName = new Regex(@"^(?:CON|PRN|AUX|NUL|CONIN\$|CONOUT\$|CLOCK\$|(?:COM|LPT)[0-9¹²³]) *(?:\.|$)",
            RegexOptions.IgnoreCase | RegexOptions.CultureInvariant);
        static readonly Regex GitDirectory = new Regex(@"(?:^|/)(?:\.git|git~[0-9]+)(?:/|$)", RegexOptions.IgnoreCase | RegexOptions.CultureInvariant);
        static readonly char[] InvalidName = Path.GetInvalidFileNameChars();
        internal static bool SafePath(string file) {
            if (String.IsNullOrWhiteSpace(file) || file.IndexOfAny(new[] { '\0', '\\', ':' }) >= 0) return false;
            return file.Split('/').All(part =>
                part.Length > 0 && part.Length <= 255 && part != "." && part != ".." &&
                !part.EndsWith(".", StringComparison.Ordinal) && !part.EndsWith(" ", StringComparison.Ordinal) &&
                part.IndexOfAny(InvalidName) < 0 && !DeviceName.IsMatch(part));
        }
        internal static bool WritablePath(string file) { return SafePath(file) && !GitDirectory.IsMatch(file); }
        internal static string Leaf(string file) { return file.Substring(file.LastIndexOf('/') + 1); }
        internal static string Parent(string file) { return file.Substring(0, Math.Max(0, file.LastIndexOf('/'))); }
        internal static string FileIcon(string file) {
            return Regex.IsMatch(file, @"\.(cs|js|jsx|ts|tsx|vue|rs|go|java|py|h|cpp|c|mjs|cjs|sh|sql|ps1|xml|xaml|json|html|css|yml|yaml)$", RegexOptions.IgnoreCase) ? "code" : "file";
        }
        internal static string StatusColor(string letter) {
            if (letter == "A" || letter == "?" || letter == "U") return Green;
            if (letter == "D") return Red;
            return letter == "R" ? "#9EBDE0" : Accent;
        }
        internal static string Bytes(long bytes) {
            if (bytes < 1024) return L.F("{0} B", "{0} B", "{0} o", bytes);
            if (bytes < 1048576) return L.F("{0} KB", "{0} KB", "{0} Ko", (bytes / 1024d).ToString("0.#"));
            return L.F("{0} MB", "{0} MB", "{0} Mo", (bytes / 1048576d).ToString("0.#"));
        }
        internal static void Copy(string text, Action<string> notify) {
            try { Clipboard.SetText(text); notify(L.T("已复制", "Copied", "Copié")); }
            catch (Exception ex) { notify(L.F("复制失败：{0}", "Copy failed: {0}", "Échec de la copie : {0}", ex.Message)); }
        }
        internal static TextBlock Label(string value, double size = 13, string color = Ink, bool bold = false) {
            var t = U.Text(value, size, color, bold);
            t.TextTrimming = TextTrimming.CharacterEllipsis;
            return t;
        }
        internal static TextBlock CodeLabel(string text, string color = Ink, bool bold = false) {
            // U.Text scales interface labels. Code and its gutter use the exact
            // code preference, independent of the interface font size.
            return new TextBlock { Text = text, FontFamily = U.CodeFont, FontSize = U.CodeSize,
                Foreground = U.Brush(color), FontWeight = bold ? FontWeights.SemiBold : FontWeights.Normal,
                TextTrimming = TextTrimming.CharacterEllipsis, VerticalAlignment = VerticalAlignment.Center };
        }
        internal static void MenuItem(ContextMenu menu, string title, Action action, string shortcut = "") {
            var item = new MenuItem { Header = title, InputGestureText = shortcut };
            item.Click += delegate { action(); };
            menu.Items.Add(item);
        }
        internal static Button Button(string text, string icon, Action click, string tip) {
            var b = U.Button(text, click, tip);
            if (tip != null && tip.Length > 42) b.ToolTip = Tip(tip);
            if (String.IsNullOrEmpty(icon)) return b;
            var glyph = U.Icon(icon, 15);
            if (text.Length == 0) {
                b.Width = 30; b.Padding = new Thickness(0); b.Content = glyph;
            } else {
                var row = new StackPanel { Orientation = Orientation.Horizontal };
                glyph.Margin = new Thickness(0, 0, 6, 0);
                row.Children.Add(glyph); row.Children.Add(Label(text));
                b.Content = row;
            }
            return b;
        }
        internal static Button Primary(string text, Action click, string tip = null) {
            var b = U.Button(text, click, tip);
            b.Background = U.Brush(Accent);
            b.Foreground = U.Brush("#241A16");
            b.FontWeight = FontWeights.SemiBold;
            b.Padding = new Thickness(13, 0, 13, 0);
            return b;
        }
        internal static void Active(Button b, bool active) {
            b.Background = active ? U.Brush("#373433") : Brushes.Transparent;
            Motion.To(b, UIElement.OpacityProperty, active ? 1 : 0.78, b.IsLoaded ? Motion.Fast : 0, Motion.Plain);
        }
        internal static void Dock(DockPanel parent, UIElement child, Dock side) {
            DockPanel.SetDock(child, side); parent.Children.Add(child);
        }
        internal static void InsertRight(DockPanel parent, UIElement child) {
            DockPanel.SetDock(child, System.Windows.Controls.Dock.Right);
            parent.Children.Insert(parent.Children.Count - 1, child);
        }
        internal static Border Rule(UIElement child, bool above = false) {
            return new Border { Child = child, BorderBrush = U.Brush(Line),
                BorderThickness = above ? new Thickness(0, 1, 0, 0) : new Thickness(0, 0, 0, 1) };
        }
        internal static DockPanel FileHeader(string file, Action back) {
            var header = new DockPanel { MinHeight = 54, Margin = new Thickness(7, 0, 12, 0) };
            var arrow = Button("", "back", back, L.T("返回", "Back", "Retour"));
            arrow.Margin = new Thickness(0, 0, 5, 0);
            Dock(header, arrow, System.Windows.Controls.Dock.Left);
            var caption = new StackPanel { VerticalAlignment = VerticalAlignment.Center, ToolTip = file, Margin = new Thickness(0, 0, 6, 0) };
            caption.Children.Add(CodeLabel(Leaf(file), Ink, true));
            if (Parent(file).Length != 0) caption.Children.Add(CodeLabel(Parent(file), Muted));
            header.Children.Add(caption);
            return header;
        }
        static TextBlock Tip(string text) {
            return new TextBlock { Text = text, TextWrapping = TextWrapping.Wrap, FontFamily = U.Font, MaxWidth = 400 };
        }
        // A line across the panel; one that reports work in progress turns a spinner.
        internal static Border Note(string text, bool working = false) {
            var t = U.Text(text, 12, "#E1AD94");
            t.TextWrapping = TextWrapping.Wrap;
            t.MaxHeight = 68;
            t.TextTrimming = TextTrimming.CharacterEllipsis;
            t.ToolTip = Tip(text);
            UIElement line = t;
            if (working) {
                var row = new DockPanel(); var turning = Motion.Spinner(13, "#E1AD94");
                turning.Margin = new Thickness(0, 0, 9, 0); Dock(row, turning, System.Windows.Controls.Dock.Left); row.Children.Add(t);
                line = row;
            }
            return new Border { Background = U.Brush("#332A26"), Child = line, Padding = new Thickness(14, 7, 14, 7) };
        }
        internal static FrameworkElement Empty(string icon, string title, string detail = null, Action retry = null) {
            var box = new StackPanel { VerticalAlignment = VerticalAlignment.Center, HorizontalAlignment = HorizontalAlignment.Center,
                MaxWidth = 330, Margin = new Thickness(24) };
            // A title that ends in an ellipsis is a wait: it turns, and it says nothing at
            // all when the wait is over within a moment. Anything else rises into place.
            bool waiting = retry == null && detail == null && title.EndsWith("…", StringComparison.Ordinal);
            if (waiting) { var turning = Motion.Spinner(22, Muted); turning.Margin = new Thickness(0, 2, 0, 1); box.Children.Add(turning); }
            else box.Children.Add(U.Icon(icon, 25, icon == "check" ? Green : Muted));
            if (waiting) Motion.In(box, Motion.Fade, 140); else Motion.In(box, Motion.Swap);
            var t = Label(title, 14, Ink, true);
            t.TextWrapping = TextWrapping.Wrap;
            t.TextAlignment = TextAlignment.Center;
            t.Margin = new Thickness(0, 11, 0, 4);
            box.Children.Add(t);
            if (!String.IsNullOrEmpty(detail)) {
                var d = U.Text(detail, 12, Muted);
                d.TextAlignment = TextAlignment.Center; d.TextWrapping = TextWrapping.Wrap;
                d.TextTrimming = TextTrimming.CharacterEllipsis; d.MaxHeight = 100; d.ToolTip = Tip(detail);
                box.Children.Add(d);
            }
            if (retry != null) {
                var button = Button(L.T("重试", "Retry", "Réessayer"), "refresh", retry, L.T("重新加载", "Reload", "Recharger"));
                button.HorizontalAlignment = HorizontalAlignment.Center; button.Margin = new Thickness(0, 10, 0, 0);
                box.Children.Add(button);
            }
            return box;
        }

        internal static Window Dialog(FrameworkElement owner, string title, out StackPanel content) {
            var dialog = new Window { Title = title, Width = Math.Min(460, SystemParameters.WorkArea.Width),
                SizeToContent = SizeToContent.Height, Background = U.Brush(Group), FontFamily = U.Font,
                WindowStartupLocation = WindowStartupLocation.CenterOwner, ShowInTaskbar = false,
                ResizeMode = ResizeMode.NoResize, WindowStyle = WindowStyle.None };
            var window = Window.GetWindow(owner);
            if (window != null && window.IsVisible) dialog.Owner = window;
            else dialog.WindowStartupLocation = WindowStartupLocation.CenterScreen;
            content = new StackPanel { Margin = new Thickness(22, 20, 22, 18) };
            var caption = Label(title, 16, Ink, true);
            caption.TextWrapping = TextWrapping.Wrap;
            caption.MaxHeight = 76; caption.ToolTip = Tip(title);
            content.Children.Add(caption);
            dialog.Content = new Border { Child = content, BorderBrush = U.Brush("#575553"), BorderThickness = new Thickness(1) };
            return dialog;
        }

        // The default action is always Cancel. Closing the dialog cannot interrupt
        // a pending write or turn a failed save into permission to navigate.
        internal static bool Confirm(FrameworkElement owner, string title, string detail, string accept,
            string discard = null, Func<Task<bool>> save = null) {
            StackPanel content;
            var dialog = Dialog(owner, title, out content);
            var description = new ProjectList(o => {
                var line = U.Text((string)o, 13, "#C7C7C4");
                line.TextWrapping = TextWrapping.Wrap;
                line.MinHeight = 19;
                return line;
            }, false, true) {
                ItemsSource = detail.Replace("\r\n", "\n").Split('\n'), MaxHeight = 240, Margin = new Thickness(0, 10, 0, 20),
                Padding = new Thickness(0), IsTabStop = false, Focusable = false
            };
            content.Children.Add(description);
            var actions = new WrapPanel { HorizontalAlignment = HorizontalAlignment.Right };
            var cancel = U.Button(L.T("取消", "Cancel", "Annuler"), delegate { dialog.DialogResult = false; });
            cancel.IsCancel = true;
            actions.Children.Add(cancel);
            if (discard != null) {
                var drop = U.Button(discard, delegate { dialog.DialogResult = true; });
                drop.Foreground = U.Brush(Red);
                actions.Children.Add(drop);
            }
            bool busy = false;
            Button confirm = null;
            confirm = Primary(accept, async delegate {
                if (busy) return;
                if (save == null) { dialog.DialogResult = true; return; }
                busy = true; actions.IsEnabled = false; confirm.Content = L.T("正在保存…", "Saving…", "Enregistrement…");
                bool saved = await save();
                busy = false;
                dialog.DialogResult = saved;
            });
            confirm.Margin = new Thickness(8, 0, 0, 0);
            actions.Children.Add(confirm);
            content.Children.Add(actions);
            dialog.Closing += delegate(object s, System.ComponentModel.CancelEventArgs e) { e.Cancel = busy; };
            dialog.Loaded += delegate { cancel.Focus(); };
            return dialog.ShowDialog() == true;
        }
    }
}
