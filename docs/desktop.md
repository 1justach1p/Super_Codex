# Windows 桌面程序 · Windows desktop app · Application Windows

## 启动与数据

需要 Node.js 22.18+ 和 Windows .NET Framework 4.8。安装项目依赖后：

```powershell
npm run build:desktop
npm run shortcut
npm start
```

- `start.cmd`、`npm run app`、`--app`、`--desktop` 和 `--open` 都启动 `desktop-wpf\Super Codex.exe`，不会以浏览器替代桌面窗口。快捷方式直接指向 EXE，不会打开终端。
- C# / WPF 原生绘制窗口、控件、对话、代码块和 Diff。只用系统编译器 `csc.exe` 和框架库，不使用 Electron、WebView2、Chromium、NuGet 或在线字体。`Theme.xaml` 作为资源嵌入。构建输出包含 EXE 和用于增量构建的 `.build`。
- EXE 不是可任意移动的独立服务端。请保持它与项目目录的相对位置。模型、MCP、文件和 Git 操作由现有 Node.js 服务处理。`SUPER_CODEX_NODE` 可指定 `node.exe`；`SUPER_CODEX_PORT` 可指定端口。Web UI 不参与桌面启动，单独运行服务器或构建移动网页时才需要 `web/dist`。
- 默认数据目录为 `~/.super-codex`；用 `--data-dir` 或 `SUPER_CODEX_HOME` 隔离数据。每个目录一个原生窗口，重复启动会激活它。会话和供应商从服务读取，窗口位置和草稿在 `runtime/wpf-window.json` 和 `runtime/wpf-drafts.json`，日志在 `logs/server.log`。不会读取或删除旧浏览器配置和网页草稿。
- 从旧版本升级时，先在旧窗口保存未发出的草稿并正常退出，再用更新后的快捷方式启动。新窗口可复用独立服务；关闭时只通知自己启动的后端退出。若要后台计划任务或手机常驻，请先用 `npm run server` 启动独立服务。仅自己使用可传 `--no-lan`。`--require-auth` 需要输入服务启动时的六位配对码。

## 界面

首次使用从「打开文件夹」选择项目，点击下方「选择模型」添加模型服务。可接入兼容端点或启用已有的外部客户端。窗口不需要浏览器；手动选择外部链接、第三方账号登录时可单独请求使用系统浏览器。

- `Ctrl+O` 打开项目，`Ctrl+N` 新建会话，`Ctrl+T` 新建标签页，`Ctrl+K` 搜索，`Ctrl+B` 切换侧栏，`Ctrl+J` 打开文件和 Git 更改，`Ctrl+,` 打开设置。
- `Alt+M` 搜索模型；`/model 供应商/模型ID` 仅在唯一匹配时直接切换。`/` 命令补全、`@` 文件或对话、`Shift+Tab` 计划模式、`Shift+Enter` 换行，`Esc` 取消菜单或停止任务。
- 对话按需加载更早记录；消息支持选择、复制、代码、工具详情、审批和检查点。流式文本合并更新，切换或重连先订阅再取快照，按序列号去重。点击麦克风并确认后才开始录音，录音发送给配置的转写服务，`Esc` 取消。
- 原生版支持简体中文、English、Français、跟随 Windows；左上角 Super Codex 或左下角头像 → 语言 / Language / Langue。`Ctrl+,` 的第一组是语言与外观，包含浅色、深色、跟随系统、字号、界面/对话/代码三套字体。选择后点击“保存设置”。字体可搜索、预览和排序。沿用已保存的 CSS 字体列表，本机存在的 Anthropic Sans、Serif、Mono 及其别名直接使用，不分发这些字体。仓库另带 OFL 授权的 Atkinson Hyperlegible Next 拉丁字形。网页的 localStorage 语言不作为桌面端设置，原生端按服务器 locale 或系统语言显示。
- 输入条右下角圆环显示当前会话的上下文。悬停 140 毫秒预览，点击固定，再点或按 Esc 收起。可查看实际用量、剩余百分比、输入/输出/缓存及服务端提供的估算构成；有记录且空闲时可压缩。`/status` 打开该浮层，`/usage` 打开跨模型的周用量。
- 左栏可选对话或编程模式。`Ctrl+F` 在当前对话查找；选中文字可引用。文件面板支持新建、重命名、预览、编辑、暂存及按文件提交。计划任务可选间隔、每日、每周或单次。原生端与网页端独立实现，未承诺所有管理操作完全相同。
- 输入条右侧依次是发送和麦克风。发送是回车箭头；任务进行且输入为空时，同一位置变为方块，点击或按 `Esc` 中止。两者都不带底色。焦点在文件面板内时，`Esc` 先退出文件或 Diff、清空查找，没有可退的一层时才关闭面板。

## 动效

所有时长、曲线和弹簧集中在 `desktop/Motion.cs`，取值沿用网页端的设计变量：按下 60 毫秒，悬停 110，浮层 190，页面和面板 300，按钮回弹 450；进入用 `cubic-bezier(.22,1,.36,1)`，退出用 `(.165,.84,.44,1)`。

- 侧栏和右侧面板改变的是真实宽度，对话区逐帧跟随；对话正文在移动期间按较窄的宽度排一次版，不逐帧重排。
- 菜单、对话框和提示都有退场：关闭时逻辑状态立即结束，留在屏幕上的只是原位淡出的画面。
- 折叠的内容按高度展开；手动展开时被点击的标题保持在指针下，不随列表滚动。
- 控件的悬停、按下、焦点和禁用状态由模板里的图层淡入淡出，不直接换色。滚轮滚动会滑行到位。
- 设置页切换分区时内容从所在方向进入，进入下一级页面从右侧进入、返回时反向；列表逐行出现。很快完成的操作不显示进度条。
- 在 Windows「设置 → 辅助功能 → 视觉效果」关闭动画效果或启用高对比度后，所有变化直接到位。`SC_MOTION=0` 或 `SC_MOTION=1` 可强制关闭或开启。

## 测试与占用

`npm run test:desktop` 在 Windows 创建专用的非交互测试桌面，验证桌面名后才创建 WPF 控件。创建失败时终止，不切换用户输入桌面。测试包含真实进程树、单实例、服务复用、PNG、模拟模型切换及草稿。`npm test` 执行全量测试。`npm run footprint` 测量运行中的应用，或在独立桌面用临时数据测量新进程。

`tests/desktop-motion.test.ts` 在同一个测试桌面上逐帧拍摄过渡，并对每一帧读到的位置、宽度和透明度做断言，例如侧栏宽度必须经过中间值、对话区左缘每一帧都贴着侧栏、被点击的标题不移动、中止按钮没有颜色。

```powershell
$env:SC_MOTION_OUT=".tmp-motion"; node scripts/isolated-desktop.mjs --test tests/desktop-motion.test.ts
```

`SC_MOTION_OUT` 保留每个场景的连拍图和数值记录，`SC_MOTION_SCENES=sidebar,files` 只拍指定场景，`SC_MOTION_THEME=light` 拍浅色主题。

```powershell
node scripts/capture.cjs --out=screen.png --width=1340 --height=855 --scale=2
node scripts/capture.cjs --view=commands --data-dir=<测试目录> --out=commands.png
```

截图由 WPF 的可视树生成，不读取屏幕。默认使用空的临时目录。`--view` 支持 `thread`、`commands`、`context`、`menu`、`language`、`models`、`appearance`、`fonts`、`settings`、`files`、`changes`、`history`、`schedule`、`chat`。不要将包含真实对话、文件名或模型配置的截图公开。

## English

The Windows client uses C# and WPF on .NET Framework 4.8. It is a native UI, not a web view. `npm run build:desktop` builds `desktop-wpf\Super Codex.exe` using only system framework libraries. Keep it next to the project: it still runs the local Node.js service. `npm run shortcut` creates a direct shortcut. `npm start` launches the app on Windows and runs only the server elsewhere. Existing server-side sessions and providers are shared; web-only drafts are not migrated. Choose English, French, Chinese or the system language via the profile menu. Ctrl+, opens appearance and font preferences. GUI tests run on an isolated desktop. Motion is defined in one place, `desktop/Motion.cs`: the sidebar and side panel change their real width with the conversation following on every frame, floating layers have exits, and everything jumps to its end state when animations are turned off in Windows (`SC_MOTION=0` forces that). `tests/desktop-motion.test.ts` films the transitions frame by frame and asserts on the positions it reads.

## Français

Le client Windows natif utilise C# et WPF avec .NET Framework 4.8. `npm run build:desktop` produit `desktop-wpf\Super Codex.exe` avec les seules bibliothèques du système. Conservez-le dans le projet, car il utilise le service Node.js local. `npm run shortcut` crée un raccourci direct. `npm start` lance l’application sous Windows et le service seul sur les autres plateformes. Les sessions et fournisseurs sont partagés, mais pas les brouillons web. Le menu du profil propose le français, l’anglais, le chinois simplifié ou la langue du système. Ctrl+, ouvre les paramètres d’apparence et de polices. Les tests s’exécutent sur un bureau isolé. Les animations sont définies à un seul endroit, `desktop/Motion.cs` : la barre latérale et le panneau changent réellement de largeur et la conversation suit à chaque image, les menus et les boîtes de dialogue ont une sortie, et tout passe directement à l’état final lorsque les animations sont désactivées dans Windows (`SC_MOTION=0` le force). `tests/desktop-motion.test.ts` filme les transitions image par image et vérifie les positions relevées.
