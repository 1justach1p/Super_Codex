# Super Codex desktop / 桌面版 / Version bureau

```text
npm run desktop:install        # once: download the Electron binary (npm install does not)
npm run shortcut               # once: "Super Codex" shortcut on the Windows desktop
start.cmd                      # Windows, double-click
./start.sh                     # macOS / Linux / Git Bash
npm run desktop                # = electron desktop/main.cjs
node bin/super-codex.mjs --desktop | --app | --help
```

Behind a proxy: `ELECTRON_GET_USE_PROXY=1` + `HTTPS_PROXY=…` before `npm run desktop:install`.

| What | Where |
| --- | --- |
| Window size/position, maximised, zoom, window-button style, `mactype`, `allowNotifications` | `~/.super-codex/desktop.json` |
| Server log (when the shell started the server) | `~/.super-codex/logs/server.log` |
| Chromium profile of the window | `~/.super-codex/desktop-profile/` |
| Profile of the Edge/Chrome fallback window | `~/.super-codex/runtime/browser-profile/` |

Environment: `SUPER_CODEX_HOME`, `SUPER_CODEX_PORT`, `SUPER_CODEX_NODE` (Node used for the server), `SUPER_CODEX_SERVER=sources|built` (run the TypeScript sources / the build as it is), `SUPER_CODEX_TRAY_RELEASE_MS` (how long a window closed to the tray is kept, default 60000), `SUPER_CODEX_BROWSER` (fallback browser), `SUPER_CODEX_NO_MACTYPE=1`. Footprint: `npm run footprint` (add `-- --tray` to also measure the app sitting in the tray). Self-test: `SUPER_CODEX_DESKTOP_SELFTEST=<dir>` writes `result.json` + `capture.png` there and closes the app.

Check that MacType is loaded (PowerShell, while the app runs):

```powershell
Get-Process electron | % { $p = $_; try { $p.Modules | ? ModuleName -like 'MacType*' | % { "$($p.Id) $($_.ModuleName)" } } catch { "$($p.Id): access denied" } }
```

---

## 简体中文

**启动**：双击桌面上的 “Super Codex” 快捷方式（用 `npm run shortcut` 创建，可重复执行），或双击 `start.cmd`，或 `npm run desktop`。没有 Electron 时，`start.cmd` 会在最小化的控制台中运行服务，并打开 Chrome/Edge 的应用窗口；关闭该窗口即停止服务。

**外壳做什么**：只允许一个实例（再次启动会激活已有窗口）；先查找已在运行的服务（默认端口 4680 及其后几个端口），找不到就自己启动服务：优先运行预先构建好的 `server-dist/main.mjs`（源码有改动时先自动重新构建，不到半秒；构建不了才直接运行 `server/main.ts`），用系统里的 Node，没有装 Node 时用 Electron 自带的那份。退出时只停止自己启动的服务。开启「关闭到托盘」后，窗口隐藏一分钟即被释放（服务照常运行），从托盘或再次启动时重建。无边框窗口（`#111313` 背景，准备好才显示，无白屏），记住大小、位置和最大化状态。窗口只显示本应用，其他链接用默认浏览器打开。只允许麦克风（语音输入）、剪贴板写入和全屏，其余权限一律拒绝。快捷键：Ctrl+R/F5 刷新，Ctrl+Shift+R 强制刷新，F12/Ctrl+Shift+I 开发者工具，F11 全屏，Ctrl + `+`/`-`/`0` 缩放。服务启动中显示启动页；启动失败时显示错误信息和日志末尾，可重试或打开日志。

**MacType**：MacType 必须进入 Chromium 的*渲染进程*（文字在那里通过 DirectWrite 光栅化）。外壳在 Windows 上默认加 `--disable-features=RendererCodeIntegrity`。实测（MacType 2021.1，托盘模式）：Electron 45（Chromium 156）里已没有这个功能，该开关无作用也无害；渲染进程仍是“仅限微软签名”，但 MacType 在创建子进程时就注入了 DLL，所以 `MacType64.dll` 照样加载进所有 Electron 进程（包括沙盒中的渲染进程）。沙盒保持开启。如果文字没有被 MacType 渲染，请在 MacType 中检查：MacTray（托盘模式）或 MacType 服务在启动本应用*之前*已运行；配置文件里 `DirectWrite=1`、`HookChildProcesses=1`；`electron.exe` 不在 `MacType.ini` 或配置文件的 `[UnloadDll]`、`[Exclude]`、`[ExcludeSub]` 中。改完后重启本应用。关闭该开关：设置环境变量 `SUPER_CODEX_NO_MACTYPE=1`，或在 `desktop.json` 中写 `"mactype": false`。

**备用浏览器窗口**：实测 Chrome 157 的渲染进程能加载 MacType，Edge 157 的不能（开关对 Edge 无效），因此启用 MacType 支持时优先使用 Chrome。

**注意**：服务默认允许局域网访问（监听 0.0.0.0），第一次运行时 Windows 防火墙可能询问是否允许 `node.exe`。

## Français

**Démarrer** : double-cliquer le raccourci « Super Codex » du Bureau (créé par `npm run shortcut`, relançable sans risque), ou `start.cmd`, ou `npm run desktop`. Sans Electron, `start.cmd` lance le serveur dans une console réduite et ouvre une fenêtre d’application Chrome/Edge ; fermer cette fenêtre arrête tout.

**Ce que fait le shell** : une seule instance (un second lancement met la fenêtre existante au premier plan) ; réutilise un serveur déjà lancé (port 4680 et suivants), sinon lance lui-même le serveur : de préférence la version construite `server-dist/main.mjs` (reconstruite d’abord, en moins d’une demi-seconde, si les sources ont changé ; `server/main.ts` n’est exécuté directement que si la construction est impossible), avec le Node du système ou, s’il n’y en a pas, celui d’Electron. À la fermeture, il n’arrête que le serveur qu’il a lui-même lancé. Avec « Fermer vers la zone de notification », une fenêtre masquée depuis une minute est libérée (le serveur continue) et recréée depuis l’icône ou au lancement suivant. Fenêtre sans cadre (fond `#111313`, affichée seulement quand elle est prête, sans flash blanc), taille, position et état agrandi mémorisés. La fenêtre n’affiche que l’application ; les autres liens s’ouvrent dans le navigateur par défaut. Seuls le micro (dictée), l’écriture dans le presse-papiers et le plein écran sont autorisés ; tout le reste est refusé. Raccourcis : Ctrl+R/F5, Ctrl+Maj+R, F12/Ctrl+Maj+I, F11, Ctrl + `+`/`-`/`0` (aussi sur clavier AZERTY). Page de démarrage pendant le lancement du serveur ; en cas d’échec, message, fin du journal, boutons Réessayer / Ouvrir le journal / Quitter.

**MacType** : la DLL doit être chargée dans les processus de *rendu* de Chromium (c’est là que DirectWrite dessine les glyphes). Le shell ajoute par défaut sous Windows `--disable-features=RendererCodeIntegrity`. Mesuré (MacType 2021.1, mode barre des tâches) : cette fonctionnalité n’existe plus dans Electron 45 (Chromium 156), le commutateur y est sans effet et sans danger ; les processus de rendu restent « signés Microsoft uniquement », mais MacType injecte sa DLL dès la création des processus enfants : `MacType64.dll` est donc chargée dans tous les processus Electron, rendu (sandboxé) compris. Le bac à sable reste actif. Si le texte n’est pas rendu par MacType, vérifier dans MacType : MacTray (mode barre des tâches) ou le service MacType tourne *avant* le lancement de l’application ; dans le profil, `DirectWrite=1` et `HookChildProcesses=1` ; `electron.exe` ne figure ni dans `[UnloadDll]` de `MacType.ini` ni dans `[UnloadDll]`, `[Exclude]` ou `[ExcludeSub]` du profil. Relancer l’application ensuite. Désactiver le commutateur : `SUPER_CODEX_NO_MACTYPE=1` ou `"mactype": false` dans `desktop.json`.

**Fenêtre navigateur de secours** : mesuré, MacType entre dans les processus de rendu de Chrome 157 mais pas dans ceux d’Edge 157 (le commutateur n’y change rien) ; avec MacType activé, Chrome est donc préféré.

**À savoir** : le serveur accepte par défaut les connexions du réseau local (écoute sur 0.0.0.0) ; au premier lancement, le pare-feu Windows peut demander d’autoriser `node.exe`.

## English

**Start**: double-click the "Super Codex" desktop shortcut (made by `npm run shortcut`; safe to re-run), or `start.cmd`, or `npm run desktop`. Without Electron, `start.cmd` runs the server in a minimised console and opens a Chrome/Edge app window; closing that window stops both.

**What the shell does**: single instance (a second launch focuses the existing window); reuses a running server (port 4680 and the next few), otherwise starts the server itself: preferably the built `server-dist/main.mjs` (rebuilt first, in under half a second, when the sources changed; `server/main.ts` is only run directly when building is not possible), with the system Node or, when there is none, Electron's own. On quit it stops the server only if it started it. With "Close to tray" on, a window that has been hidden for a minute is released (the server keeps running) and rebuilt from the tray icon or on the next launch. Frameless window (`#111313` background, shown only when ready so there is no white flash), with size, position and maximised state remembered. The window only shows the app; other links open in the default browser. Only the microphone (dictation), clipboard writes and fullscreen are allowed; every other permission is denied. Shortcuts: Ctrl+R/F5, Ctrl+Shift+R, F12/Ctrl+Shift+I, F11, Ctrl + `+`/`-`/`0` (AZERTY too). A start-up page is shown while the server starts; if it fails you get the message, the log tail, and Retry / Open log / Quit.

**MacType**: the DLL has to be in Chromium's *renderer* processes, where DirectWrite rasterises the glyphs. On Windows the shell adds `--disable-features=RendererCodeIntegrity` by default. Measured (MacType 2021.1, tray mode): Electron 45 (Chromium 156) no longer has that feature, so the switch does nothing there and is harmless. Renderers still end up "Microsoft-signed only", but MacType injects its DLL when each child process is created, so `MacType64.dll` is loaded in every Electron process, the sandboxed renderer included. The sandbox stays on. If text is not rendered by MacType, check in MacType that MacTray (tray mode) or the MacType service is running *before* the app starts; that the profile has `DirectWrite=1` and `HookChildProcesses=1`; and that `electron.exe` is not listed under `[UnloadDll]` in `MacType.ini` or under `[UnloadDll]`, `[Exclude]` or `[ExcludeSub]` in the profile. Restart the app afterwards. To turn the switch off, set `SUPER_CODEX_NO_MACTYPE=1` or put `"mactype": false` in `desktop.json`.

**Browser-window fallback**: measured, MacType gets into Chrome 157's renderers but not Edge 157's (the switch makes no difference there), so with MacType support on, Chrome is preferred.

**Note**: by default the server accepts LAN connections (listens on 0.0.0.0); on first run Windows Firewall may ask whether to allow `node.exe`.
