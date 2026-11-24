# Super Codex

一个多模型的编码 Agent Harness。桌面端和手机端共用同一套界面，内置引擎通过官方账号授权、API Key 或兼容接口，原生直连 GPT、Claude、Gemini、Grok、Kimi、DeepSeek 和 GLM 等模型。

[Français](docs/README.fr.md) · [English](docs/README.en.md)

## 能做什么

- **熟悉的工作台**：工作区 → 会话 → 标签页；对话流里实时显示 `Shell`、`Edit`、`Thinking` 等步骤，可展开查看命令输出和 diff；右侧「文件 / 更改」面板、`Commit` 按钮、历史、搜索、计划任务。
- **自己的引擎，默认只有它在运行**
  - **内置引擎**：直接讲四种原生协议——OpenAI Responses、OpenAI Chat Completions（含 DeepSeek / Kimi / GLM / Qwen 各自的思考参数）、Anthropic Messages、Gemini（generateContent，也可选 Interactions）。每个模型家族拿到它自己熟悉的那套工具（GPT 用 `apply_patch` + `shell_command`，Claude 用 `Bash/Read/Edit/Write…`，Gemini、Kimi、DeepSeek 同理），推理内容按各家规则原样回传。Agent 循环、工具、审批、上下文压缩、子 Agent 全部是 Super Codex 自己实现的。
  - **外部客户端（可选，默认全部关闭）**：可以按需逐个开启 Codex（`codex app-server`）、Claude Code（Agent SDK）和支持 ACP 的 CLI（Gemini CLI、Kimi Code、opencode、Qwen Code）。开启后，厂商客户端处理登录，并在使用相应模型时运行。
- **供应商管理**：各家 API 与第三方中转并存，逐会话切换，不改动任何全局配置；内置移植自 CC Switch 的供应商目录（三百多个预设、一百多家厂商），支持端点测速、连通性检测、深链导入，也可一键导入 CC Switch 里已有的配置。
- **导入其他 Agent 的对话**：Codex、Claude Code、Kimi Code、opencode、DeepSeek Harness、Gemini CLI、Qwen Code 等的本地会话可以直接导入，工具调用、diff、思考过程都保留，导入后可以接着聊。
- **中途换模型不丢上下文**：同一个对话里可以在 GPT、Claude、Gemini、Kimi、DeepSeek……之间切换，也可以在内置引擎和已开启的外部客户端之间切换，之前的对话会交接给新模型。
- **MCP 服务器**：内置引擎可以连接 MCP 服务器（stdio / HTTP / SSE），并能一键导入你在 Claude Code、Codex、opencode、Gemini CLI 等工具里已配置的服务器。
- **子 Agent**：模型可以把独立的任务交给一个全新上下文的子 Agent 去做（可并行），只把结论带回主对话。
- **文件检查点**：每个回合前后为工作区拍快照，回到较早的消息时可以把之后被改动的文件一并恢复。
- **引用其他对话与导出**：和 Codex 一样，输入 `@` 可以引用另一个对话，Agent 会读取它的提问和回答（内置引擎通过 `read_thread` 工具，所有模型通用；外部客户端则把内容附在消息里）；对话可以导出或复制为 Markdown；选中回复里的文字可以直接引用回复；`Ctrl+F` 在对话里查找，空输入框按 ↑ 翻出发过的消息。
- **工作树**：和 Codex 一样，对话可以选在本地检出或独立的 Git 工作树里进行，可在两者之间交接（对话和代码一起移动），在工作树里一键建分支；归档或超出数量时先存快照再清理，随时可恢复。
- **持续目标（`/goal`）**：和 Codex 一样，设定目标后 Agent 一轮接一轮地推进，自己核对证据后才宣布达成；记录用时和 token，可设 token 预算。
- **后台命令自动回报**：后台运行的命令（构建、测试、服务）结束时会主动告诉模型，对话空闲时自动唤醒 Agent 继续处理。
- **手机局域网控制**：手机浏览器打开电脑的局域网地址，扫码或输入配对码即可查看进度、发消息、停止任务、审批命令。
- **界面语言**：简体中文、Français、English，按设备分别设置。

## 快速开始

需要 Node.js 22.18 及以上（推荐 24）。

```bash
npm install
```

```bash
npm run build
```

`npm run build` 同时构建界面（`web/dist`）和服务端（`server-dist`）。服务端不构建也能运行（Node 直接执行 TypeScript 源码），但构建后启动更快、占用更小；启动器发现源码变了会自动重新构建，构建不了就退回直接运行源码。

```bash
npm start
```

然后打开 <http://localhost:4680>。Windows 上也可以直接双击 `start.cmd`，或使用桌面上的 **Super Codex** 快捷方式（由 `npm run shortcut` 创建，启动桌面版窗口）。

桌面版基于 Electron；如果 `node_modules/electron/dist` 下还没有可执行文件，先运行一次 `npm run desktop:install`，之后用 `npm run desktop` 或快捷方式启动。

常用启动参数：`--port 4700`、`--no-lan`（只监听本机）、`--require-auth`（本机访问也要求配对）、`--cert x.pem --key y.pem`（启用 HTTPS）、`--data-dir <目录>`。

## 配置模型

打开左下角 **设置 → 供应商**，可找到官方接入、添加 API Key 或从 CC Switch 导入。

### 官方接入

在 **设置 → 供应商 → 官方接入** 选择渠道。浏览器授权从运行 Super Codex 的那台电脑发起。连接成功后，账号的模型会出现在模型选择器里。已连接账号可在同一页面刷新模型和断开连接。

| 渠道 | 凭据和用量 |
|---|---|
| ChatGPT | 点击「使用 ChatGPT 继续」，在系统浏览器授权套餐用量。可用模型由账号当前权限决定，用量可在 ChatGPT 设置中查看。 [OpenAI 文档](https://developers.openai.com/siwc/token-sharing-open-source) |
| Kimi Code | 个人交互使用可从 Kimi Code 控制台生成 Code Key，并选中国站或国际站，计入对应的 Code 额度。 [Kimi Code 文档](https://www.kimi.com/code/docs/) |
| Gemini Google Cloud | 开通项目的 Gemini API，创建 **Desktop app** OAuth 客户端。输入客户端 ID、客户端密钥和项目 ID 或编号，再用有项目使用权限的 Google 账号授权。用量归该项目。 [Gemini OAuth 文档](https://aistudio.google.com/docs/oauth) |
| Claude Console | Claude Platform OAuth **Linked billing** 需要 Console 应用、用户资料和 WIF 配置。Claude 组织的管理员或计费成员可在浏览器确认，调用计入该组织的 API 账单。 [Claude Linked billing 文档](https://platform.claude.com/docs/en/manage-claude/oauth-apps/organization-billing-connections) |
| 官方 API Key | OpenAI、Claude、Gemini、Grok、Kimi、DeepSeek、GLM、通义千问、MiniMax、豆包和 Mistral 使用各自官方开发者平台的 API 计费。 |

Claude Console 管理员可将 `http://127.0.0.1:*/auth/callback` 注册为本机开发回调。设置 `SUPER_CODEX_CLAUDE_OAUTH_CLIENT_ID`、`SUPER_CODEX_CLAUDE_OAUTH_USER_PROFILE_ID` 和 `ANTHROPIC_IDENTITY_TOKEN_FILE`，重启 Super Codex 即可显示组织授权入口。最后一个变量指向由身份提供方持续更新的 JWT 文件。 [Claude OAuth 参考](https://platform.claude.com/docs/en/manage-claude/oauth-apps/oauth-reference)

### API Key 与第三方中转

「供应商」页点 **添加供应商**，先选厂商（可搜索，支持中文名和别名），同一厂商的不同版本（协议 / 套餐 / 国内外站点）在表单顶部切换；也可以选「自定义配置」从零填写。这套流程和预设目录移植自 [CC Switch](https://github.com/farion1231/cc-switch)（MIT 许可，见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)）。

- **API Key**：旁边有「获取 API Key」链接，直达该厂商的密钥页面。
- **请求地址**：「管理与测速」可以对预设的多个地址和你自己添加的地址一起测速，并自动选中最快的。
- **获取模型列表**：不用先保存，填好地址和 Key 就能拉取，勾选要用的模型即可。
- **测试**：向端点发一条极短的真实请求，显示是否可用、总耗时和首字耗时。
- **从链接导入**：粘贴 `ccswitch://v1/import?...` 链接，预览后导入。
- 模板变量（如 Cloudflare 的 Account ID）、自定义请求头、自定义 User-Agent、完整 URL 模式、JSON 视图都在表单里。

- 协议四选一：**OpenAI Responses**（Codex 类中转）、**OpenAI Chat Completions**、**Anthropic Messages**（Claude Code 类中转）、**Gemini**。
- Base URL 末尾带不带 `/v1` 都可以。
- 模型列表可从供应商自动获取，也可手动添加；每个模型可单独设置推理强度档位（如 `low, medium, high, xhigh, max, ultra`）、上下文窗口等。
- 遇到端点不认识的参数时会自动去掉后重试，并在本次运行期间记住。
- **运行方式**：Responses 与 Anthropic 类型的供应商默认由内置引擎直接对接。也可以改为交给 Codex / Claude Code 去跑（效果等同于 CC Switch，但只对当前会话生效）——这需要对应的外部客户端处于开启状态，保存时会替你开启；客户端关闭期间，这个供应商仍由内置引擎对接。

### 从 CC Switch 导入

「供应商 → 从 CC Switch 导入」读取 `~/.cc-switch` 中的配置（Claude、Codex、Kimi、DeepSeek Harness、opencode 等应用下的条目）以及常见环境变量，勾选后导入。密钥只在本机服务端读取，不会发送到浏览器。

导入的条目保留原来的名字和各自配置里写明的模型，全部由内置引擎直接对接；需要更多模型时，打开该供应商点「获取模型列表」。同一家中转在 CC Switch 的不同应用下常常同名（例如一份走 Responses、一份走 Chat Completions），导入后它们各是一条；模型选择器和各处下拉列表会在重名的条目后面标出协议和主机（仍相同时再标出它来自哪个工具），以便区分。

导入时照搬 CC Switch 里写明的内容：端点实际使用的协议（Codex 配置里由 CC Switch 代为转换的 Chat Completions / Anthropic 端点按其真实协议导入）、你为模型设定的上下文大小和推理强度（例如 1M、`ultra`）、你给模型起的显示名。还没有在这里选过模型时，新对话会从 CC Switch 当前正在使用的那一条开始。之后在 CC Switch 里改了配置，再打开导入对话框，已导入的条目会标出「与 CC Switch 不一致」，勾选即可按 CC Switch 更新（对话仍指向同一条供应商）；手动添加的供应商不会被导入改动。

### 外部客户端（可选）

「设置 → 外部客户端」里有每个厂商客户端的开关，**默认全部关闭**。已有客户端会话可以通过对应客户端继续使用。

- **关闭时**：不加载驱动它的代码，不在电脑上查找它，不启动任何进程；模型列表里依赖它的条目会标成「客户端未开启」，不会出现在模型选择器里。
- **开启时**：检测是否已安装、是否已登录（只在你拨动开关或点「刷新」时才会为此启动一次客户端），登录后其模型出现在模型选择器里。
- **用完即停**：客户端只在有对话用到它时才启动。没有对话在用的进程很快停止（Codex 约 1 分钟，ACP 类约 45 秒）；有对话但空闲 10 分钟后也会停止，下一条消息到来时重新启动并接上原来的会话。不能恢复会话的客户端则保留到对话结束。
- **关掉正在用的客户端**：对话不会丢。下一条消息由内置引擎接手（带着之前的对话记录），并在对话里说明换了模型。

| 客户端 | 说明 |
|---|---|
| Codex | 使用 ChatGPT 账号登录（浏览器登录或设备码登录，设备码方式在手机上也能完成）；显示 5 小时 / 每周额度，侧边栏的 `% wk` 即来源于此 |
| Claude Code | 使用 Claude Code 自己的登录状态 |
| Kimi Code CLI | 通过 ACP 协议驱动，使用 Kimi 账号登录（`npm i -g @moonshot-ai/kimi-code`；与 Kimi Code 桌面版共用登录状态） |
| opencode | 通过 ACP 协议驱动，使用 opencode 自己的登录与模型配置；装了 OpenCode 桌面版时会直接用它自带的 CLI |
| Gemini CLI | 通过 ACP 协议驱动；点「登录」走 Gemini CLI 自己的 Google 账号登录（会打开浏览器）。也可以在供应商里填 API Key（可再填接口地址，走兼容 Gemini 协议的中转） |
| Qwen Code | 通过 ACP 协议驱动；新版 Qwen Code 只用 API Key 登录：在供应商里填 Key、OpenAI 兼容的接口地址和默认模型即可 |
| 自定义 Agent（ACP） | 你在「供应商」里自己添加的、支持 ACP 的程序；添加后才会出现这一项，一个开关管全部 |

未安装的客户端在开启后会给出安装命令。Codex 与 Claude Agent SDK 已作为可选依赖随 `npm install` 安装。

各家客户端报告工具调用的方式并不一样，Super Codex 会把它们统一成相同的样子：Shell 行显示命令本身，文件行显示文件名和 `+增 −删`，客户端没有给出 diff 时（例如 opencode 的 `write`）会自己算出来；Kimi 在询问权限时就能看到要写入的内容。

### 各家模型的原生支持

内置引擎不把所有模型都当成「OpenAI 兼容」来对待，而是按各家文档使用它们自己的参数：思考开关与强度、推理内容的回传规则、工具调用的差异、缓存与用量字段、自带的联网搜索等。覆盖 GPT、Claude、Gemini、Grok、Kimi、GLM、MiMo、DeepSeek、MiniMax、混元（HY）、通义千问、豆包等；没有专门规则的模型按通用方式工作，遇到端点不认识的参数会自动去掉重试。

每个模型家族拿到的也是它自家 Agent 的那套工具名和参数，因为模型就是按这些工具训练和调优的：

| 模型 | 工具词汇来自 |
|---|---|
| GPT | Codex（`shell_command`、`apply_patch`、`update_plan`…） |
| Claude、豆包 | Claude Code（`Bash`、`Read`、`Edit`、`Write`、`TodoWrite`…） |
| Gemini | Gemini CLI（`run_shell_command`、`replace`、`write_todos`…） |
| Kimi | Kimi Code 2.x |
| DeepSeek | DeepSeek Harness（dsh） |
| GLM | ZCode |
| Grok | Grok Build |
| MiMo | MiMo Code |
| MiniMax | MiniMax Code |
| 混元 | CodeBuddy |
| 通义千问 | Qwen Code |

已对照真实服务验证的范围：

| 模型 | 验证方式 |
|---|---|
| GPT、Claude、DeepSeek、Kimi | 真实端点上的文字与工具调用（Responses、Chat Completions、Anthropic 三种协议） |
| GLM、MiniMax、MiMo、混元、通义千问 | 真实模型的文字与工具调用（经聚合中转的 OpenAI 兼容接口） |
| Gemini、Grok | 请求：对照厂商线上 API 校验结构（见「开发」一节的 `check-live-schema`，不需要账号）。响应：用厂商接口的**真实录制数据**回放——Google 的 Gemini CLI 自己留存的录制（文字、思考、带签名的工具调用、并行调用、空回答、畸形调用、用量），以及 AI SDK 抓取的 Gemini 3 和 Grok 流（见 `tests/fixtures/recorded`）；其中整段会话是带着真实工具执行跑完的。还没有做的：用你自己的 Gemini / Grok 密钥在线生成一次——这台电脑上的 20 个端点都不提供这两家的模型 |

回放这些真实数据时查出并修掉了三处问题：Gemini 3 把工具调用的参数分片传回时会被拆成多个残缺调用；Grok 在 Chat Completions 里把思考 token 另算（并计入输出计费），用量和费用被少算；xAI 自带的联网搜索在对话里只显示「web search」而不是搜索词。同时按 Gemini CLI 自己的规则处理两类情况：配额错误区分「每分钟限额」（按服务端给出的秒数等待）和「每日限额」（直接告知，不空等）；空回答或只有思考的回答会带着一句说明再问，Gemini 最多再问三次（其他模型一次）。

添加供应商时，同一厂商的多个版本里，默认选中的是该厂商自己最适合 Agent 的那种协议（例如 xAI 和火山方舟用 Responses，MiniMax 用 Anthropic，GLM、MiMo、混元、千问、DeepSeek 用 Chat Completions）。

## 导入其他 Agent 的对话

「历史 → 导入对话」（或侧边栏工作区标题旁的菜单）会列出本机其他 Agent 的会话：

| 来源 | 位置 |
|---|---|
| Codex | `~/.codex/sessions`（含 zstd 压缩的记录和已归档会话） |
| Claude Code | `~/.claude/projects` |
| Kimi Code | `~/.kimi-code` |
| opencode | `~/.local/share/opencode/opencode.db` |
| DeepSeek Harness | `~/.dsh` |
| Gemini CLI、Qwen Code、Copilot CLI、Pi、Grok Build | 各自的数据目录 |

- 可以搜索、按项目目录筛选、预览后再导入；默认按原来的工作目录归入对应的工作区。
- 也可以直接拖入单个文件：Codex / Claude Code 的会话文件，ChatGPT 或 Claude.ai 的数据导出（`conversations.json`）。
- **接着聊**：从 Codex 导入的对话用 Codex 官方 CLI 继续时，会从原会话「分叉」，Codex 保有完整的原生上下文，原会话不受影响；Claude Code 同理（需在原来的目录下）。换成其他模型继续时，之前的对话会作为上下文交接过去。
- 所有解析都在本机完成，不会上传任何内容；不会修改其他 Agent 的数据。

## 持续目标与后台命令

输入 `/goal 让所有测试通过` 设定一个持续目标，做法和 Codex 一样：每个回合结束后，只要目标还在进行中，Agent 就会被送回去继续推进，不会被反复问「达成了吗」。Agent 要逐条核对当前的证据（文件、命令输出、测试结果），确认全部满足后才把目标标为达成；同一个障碍连续三轮都绕不过去时，才标为受阻，等你处理。输入区上方的目标胶囊显示状态、用时和 token，点开能看到完整目标，并能暂停、继续、编辑或清除（也可以输入 `/goal pause`、`/goal resume`、`/goal edit`、`/goal clear`）。已有未完成的目标时再设新目标，会先问你是否替换。`/goal --budget 500k …` 可以给目标设 token 预算，用完后 Agent 收尾、不再继续。你手动停止 Agent、回合出错、或连续两轮什么都没做时，目标会暂停。内置引擎里模型直接用 Codex 同款的 `get_goal`、`create_goal`、`update_goal` 工具；外部客户端则在最后一条回复里写 `GOAL COMPLETE` 或 `GOAL BLOCKED` 报告。

内置引擎让模型把耗时的命令放到后台运行。命令结束时模型会收到通知（含退出码和最后的输出），不用轮询；如果当时对话是空闲的，Agent 会被自动唤醒来处理结果，对话里会有一条提示说明这一轮是自动开始的。被 Agent 或你主动停掉的命令不会触发唤醒。

长对话里，上下文用到约六成时会先清掉较早的大段工具输出（保留调用本身和开头几行），不够再做整体压缩总结。

## MCP 服务器

「设置 → MCP 服务器」里添加本地命令（stdio）或远程地址（HTTP / SSE）。连接成功后，服务器提供的工具会以 `mcp__服务器名__工具名` 的名字出现在所有对话里；可以单独关掉某个工具。

- 「导入…」会找出你在 Claude Code、Claude Desktop、Codex、Gemini CLI、Qwen Code、opencode、Cursor、VS Code、CC Switch 里已配置的 MCP 服务器，勾选即可搬过来。
- 环境变量和请求头里的密钥只保存在本机，界面上不再显示；可以写成 `${NAME}` 引用环境变量。
- 权限：服务器标注为只读的工具直接可用；其他工具第一次使用时会询问，可选择「本次会话允许」或「始终允许」。
- 这里配置的服务器也会传给已开启的 Claude Code 和 ACP 类外部客户端。

## 工作树（本地 / 工作树）

和 Codex 一样，对话可以在项目的 Git 工作树里进行，几个 Agent 同时改同一个仓库也互不干扰，也不会碰你本地的文件。

- 新对话：在开始页输入框上方选「本地」或「工作树」，也可以选从哪个分支开始。工作树建在数据目录的 `worktrees` 里（可在「设置 → 通用」修改），处于分离的 HEAD；从当前分支开始时，本地未提交的改动会复制过去。被忽略的文件不会复制，除非列在仓库根目录的 `.worktreeinclude` 里（gitignore 写法，比如 `.env`）。
- 对话标题旁的「本地 / 工作树」标签：交接到工作树或本地（对话和代码一起移动：移进工作树时本地会留一份 `git stash` 备份；移回本地时把工作树的改动应用到本地，冲突时两边都不变）、在此创建分支、打开文件夹、删除工作树。
- `/worktree` 在新工作树里继续当前对话，`/worktree <任务>` 在新工作树里开一个新对话。
- 对话归档，或工作树超过保留数量（默认 15 个，置顶和运行中的不算）时，先存快照（`refs/super-codex/worktrees/…`）再删除文件夹，之后可以在对话里一键恢复。删除对话会一并删除它的工作树；在工作树里建的分支会留在仓库里。

## 回到之前的消息与文件检查点

每条你发出的消息下面都有「回退」按钮：在新标签页里打开这条消息之前的对话，并把这条消息放回输入框，方便修改后重发。如果这之后有文件被改动，可以勾选「同时恢复文件」把它们还原到当时的状态（新建的文件会被删除）。

检查点保存在 Super Codex 自己的数据目录里（每个工作区一个独立的影子 git 仓库），不会动你项目里的 `.git`；对所有引擎以及 shell 命令造成的改动都有效。很大的工作区（单次快照超过十几秒）会自动停用。可在「设置 → 通用」关闭。

## 手机控制

1. 电脑和手机连接同一局域网。
2. 电脑端打开 **设置 → 远程访问**（侧边栏底部的服务器图标），用手机扫描二维码，或在手机浏览器打开显示的地址并输入 6 位配对码。
3. 配对一次后该设备长期有效，可在同一页面撤销。

注意：

- 首次监听局域网时，Windows 防火墙可能弹窗询问是否允许 Node.js，需要允许「专用网络」。
- 局域网内默认是明文 HTTP，请只在可信网络使用；需要加密时用 `--cert/--key` 启动。明文 HTTP 下浏览器不提供麦克风，语音输入不可用。
- 不想开放局域网时用 `--no-lan` 启动，或在远程访问页关闭。

## 权限模式

| 模式 | 行为 |
|---|---|
| Read only | 只读；拒绝修改文件，其他命令需确认 |
| Ask | 每次改文件、每条非只读命令都先询问 |
| Auto | 自动修改工作区内文件，其他命令先询问 |
| Full access | 不询问（明显具有破坏性的命令仍会确认） |

审批请求会同时出现在所有已连接的设备上，任何一台都可以处理。

## 命令、技能与项目说明

- 工作区根目录的 `AGENTS.md`（或 `CLAUDE.md` / `GEMINI.md`）会作为项目说明提供给模型；全局说明放在 `~/.super-codex/AGENTS.md`。
- 输入框中 `@` 引用文件或其他对话，`/` 调用命令与技能。自定义命令放在 `.agents/commands/*.md`、`.claude/commands/*.md` 或 `~/.super-codex/commands/`；技能放在 `.agents/skills/<name>/SKILL.md`、`.claude/skills/`、`~/.super-codex/skills/` 等目录。
- 内置命令（参照 Codex）：`/new`、`/clear`、`/compact`、`/plan`、`/goal`、`/model`、`/permissions`、`/fast`、`/status`（配置与 token 用量）、`/diff`、`/init`、`/review`、`/recap`（总结目前的对话）、`/rename`、`/fork`、`/worktree`（在新工作树里继续或开始对话）、`/side`（在分叉里问旁支问题，不影响主线）、`/copy`（复制最后一条回答）、`/export`（导出为 Markdown，`/export copy` 复制）、`/mention`、`/resume`（历史）、`/delete`、`/pwd`、`/usage`、`/mcp`、`/import`、`/settings`。

## 计划任务

「计划」页可创建定时任务（每隔 N 分钟、每天、每周、指定时间一次）。每次触发会在指定工作区新建一个会话并发送预设的提示词。需要 Super Codex 保持运行。

## 桌面版与字体渲染

桌面版是一个无边框的 Electron 窗口，详见 [docs/desktop.md](docs/desktop.md)。界面只使用系统已安装的字体（不内置 Web 字体），并默认开启让 MacType 能够渲染文字所需的 Chromium 开关；也可以在「设置 → 通用」里自定义界面字体和代码字体。

## 网络代理

设置 → 通用 → **出站代理** 默认是「跟随系统」：设置了 `HTTPS_PROXY` / `HTTP_PROXY` / `NO_PROXY` 环境变量时遵循它们；没有设置时（例如从桌面快捷方式启动，拿不到终端里的环境变量）使用操作系统的代理设置（Windows 的系统代理、macOS 的网络代理）。内置引擎的请求和已开启的外部客户端走同一条线路，设置页会显示当前生效的地址。系统代理的开关不靠定时轮询：每次有请求要发出（发消息、测试供应商）而上次查看已超过半分钟时才重新读取，所以空闲时不会有任何后台动作。每个供应商还可以单独指定「直连」或自己的代理地址。

## 资源占用

默认状态下，Super Codex 运行的只有它自己：桌面窗口（Electron 的 4 个进程）加一个服务端进程。下面是在一台 4K、200% 缩放的 Windows 10 上，窗口打开、停在一个对话里空闲时的数字（`npm run footprint` 可以在你的电脑上重测）：

| 状态 | 进程数 | 工作集 | 专用内存 |
|---|---|---|---|
| 以前，在「官方登录」页点过刷新之后（各家 CLI 全部常驻） | 21 | 1864 MB | 2090 MB |
| 以前，刚启动（每次启动都会拉起 Codex CLI） | 8 | 677 MB | 397 MB |
| 现在，窗口打开 | 6 | 约 560 MB | 约 311 MB |
| 现在，收进托盘一分钟后 | 5 | 约 439 MB | 约 266 MB |

第一行是实测到的真实情况：点过一次刷新，Codex、Gemini CLI、Kimi Code、opencode、Qwen Code 的进程就一直留着，光它们就占了约 1.27 GB 工作集。现在默认不会启动其中任何一个。

做了哪些事：

- **不再默认启动任何外部客户端**，开启的客户端也只在使用时运行、空闲即停（见上文「外部客户端」）。
- **服务端预先构建**成 JavaScript（`server-dist`），不再在每次启动时现场转换两百个 TypeScript 文件；Anthropic SDK、MCP 协议库、二维码绘制这些只有部分人用得到的包，改为第一次用到时才加载。服务端进程从约 118 MB 降到约 73 MB（专用内存）。
- **收进托盘时释放窗口**：开启「关闭到托盘」后，窗口隐藏一分钟就会被释放（服务端照常运行，手机照常连接），再次打开时重建，草稿和当前会话都在。
- **空闲时不做后台工作**：不再每分钟启动一个程序去查询系统代理；窗口空闲时没有任何持续运行的动画。

剩下的占用主要是 Electron / Chromium 自身（窗口、图形、网络三个进程，在 4K 屏上图形进程约 100 MB）。想再省，可以不用桌面窗口：`npm start` 后在已经开着的浏览器里打开 <http://localhost:4680>，这时只多一个服务端进程。

## 数据与安全

- 所有数据保存在 `~/.super-codex`（会话、设置、供应商配置、用量记录）。API Key 以明文保存在本机的 `providers.json` 中。
- 没有操作系统级沙箱：权限模式是在 Harness 层面拦截与确认。请把 **Full access** 留给你信任的任务。
- 非本机访问必须先配对；所有接口校验 `Host` 与 `Origin`，以防止 DNS 重绑定和跨站请求。
- 对 Anthropic 官方端点，较新的 Claude 模型默认启用服务端的拒答回退（`fallbacks`）；可在供应商的高级选项中关闭。

## 开发

```bash
npm run dev
```

同时启动服务端（改动自动重启）和 Vite 开发服务器。

```bash
npm test
```

```bash
npm run typecheck
```

只构建服务端（`server-dist`），或查看桌面版当前的资源占用（会启动一个桌面窗口，测完自动关闭；加 `--home <目录>` 可以用独立的数据目录）：

```bash
npm run build:server
```

```bash
npm run footprint
```

没有 API Key 时可以用脚本化的模拟供应商体验完整流程：

```bash
node scripts/mock-provider.ts --port 4999
```

然后添加一个指向 `http://127.0.0.1:4999/v1` 的供应商（任意 Key）。

Google 的 generateContent 接口和 xAI 的接口会先校验请求体再校验密钥，所以不需要账号就能检查内置引擎发出的请求结构是否被它们接受（不会产生任何用量）：

```bash
node scripts/check-live-schema.ts
```

手机端流程（配对、看对话、发消息、停止）可以在手机真正使用的浏览器内核里自动跑一遍——WebKit（iPhone 上所有浏览器）和 Gecko（Android 版 Firefox），用法见脚本开头的说明：

```bash
node scripts/phone-check.mjs --url http://<本机局域网地址>:4680 --code <配对码> --engine webkit
```

排查某个中转或某个 CLI 的兼容问题时，可以把往来的原始数据记到文件里（都不会写入请求头和密钥）：

| 环境变量 | 记录内容 |
|---|---|
| `SUPER_CODEX_API_TRACE=<文件>` | 内置引擎发给供应商的请求（地址与缩短后的请求体）和收到的每个流式事件 |
| `SUPER_CODEX_RPC_TRACE=<文件>` | 与外部客户端（Codex、ACP 类 CLI）之间的每条 JSON-RPC 消息 |
| `SUPER_CODEX_SERVER=sources` | 强制直接运行 TypeScript 源码而不是构建产物（`built` 则相反） |

## 已知限制

- ChatGPT 套餐直连使用官方 Responses API 预览，目前支持流式调用和本地工具。账户可用性和额度由 ChatGPT 决定。 [预览限制](https://developers.openai.com/siwc/token-sharing-open-source/preview-limitations)
- 外部客户端依赖各 CLI 自身的协议，CLI 升级后可能需要跟进。已对照实际运行过的版本：Codex 0.170、Claude Code 2.1、Kimi Code 2.7、opencode 2.2、Gemini CLI 0.70、Qwen Code 0.28。
- Gemini CLI 在它不信任的文件夹里拒绝切换到自动批准模式；此时它仍会逐步询问，Super Codex 在「Full access / Auto」下替你作答，效果相同。
- 跨 Agent 继续对话时，如果无法原生续接（不同厂商之间，或原会话已不在），新模型拿到的是之前对话的文字记录而不是它自己的「记忆」，很长的对话只保留最近的部分。
- 远程 MCP 服务器目前只支持请求头方式的认证，不支持 OAuth 登录流程。
- 语音输入需要安全上下文（localhost 或 HTTPS）。浏览器自带语音识别时直接使用；桌面版等没有该能力的环境会录音后交给已配置的 OpenAI 兼容供应商转写（`/audio/transcriptions`），可在设置中指定供应商和模型。
- Shell 工具不是完整的交互式终端：命令的标准输入是关闭的，需要长时间运行的程序请让 Agent 以后台方式启动。
