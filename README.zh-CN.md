# agear

[English](README.md) | 简体中文

**基于 Git 的多机同步工具，管理 AI Agent 的 Skills、Extensions 与项目配置。** 这些内容全部放在你自己的一个 Git 仓库里，再自动链接到 Claude Code、Codex、Cursor、OpenCode、OMP、Pi、DSH-TUI 与 OpenClaw。

需要 **Node.js >= 20** 与 **Git** · 零外部运行时依赖 · [官网](https://agear.cc/zh/) · [中文文档](https://agear.cc/zh/docs) · [English docs](https://agear.cc/docs)

## 安装

```sh
npm install -g @salveandtango/agear
```

或者不安装直接运行：

```sh
npx @salveandtango/agear --help
npx @salveandtango/agear doctor
```

## 什么时候适合用 Agear

| 如果你的情况是…… | Agear 提供什么 |
| --- | --- |
| 同时使用多个 AI 编码 Agent | 共享同一套 Skills 与扩展，自动链接到每个工具目录 |
| 在多台机器之间切换工作 | 通过你自己的 Git 仓库，用 `agear init` + `agear sync` 同步配置 |
| 已经在 `~/.agents/skills` 或 `~/.claude/skills` 攒了不少技能 | 自动纳入新技能，追踪上游更新，并保护你的本地修改 |
| 需要按项目维护专属技能 | 绑定项目，双向同步项目技能与文件，冲突先看 diff |
| 技能需要 API Key 或 Token | 密钥只保存在本机 `0600` 文件里，运行时按需注入，提交前拦截泄露 |
| 希望 AI Agent 也能安全管理技能 | 内置 companion skill、结构化 `-j` JSON 输出与语义化退出码 |

如果你只在单台机器上使用单个 Agent，只维护少量固定技能，手动软链接就足够了。Agear 面向配置已经超出单机或单工具的场景。

## 快速开始

```sh
# 1. 第一台机器：连上你的 Git 仓库（支持 owner/repo、HTTPS、SSH 或本地裸仓库）
agear init <owner/repo | git-url>
agear sync                    # 自动纳入受管目录中已有的技能
agear project add .           # 可选：绑定当前项目

# 2. 其他机器：一条命令克隆并应用
agear init <owner/repo | git-url>

# 3. 日常工作流
agear add <github-url | "npx skills add ..." | ./local-skill>
agear status                  # 预览待纳入、待删除与上游更新
agear sync                    # 纳入、确认、同步并应用
```

想要可视化界面，不带参数运行 `agear` 即可打开交互式 TUI。在新机器上会自动进入两步引导，完成后它就是你的控制中心；所有写操作都会先显示预览（同步前直接给出完整 code diff），确认一次后再执行。

## TUI 快捷键

| 按键 | 作用 |
| --- | --- |
| `↑` / `↓` | 移动选中项；在列表和查看器中滚动 |
| `←` / `→` / `Tab` | 切换选项或分类标签（确认对话框、浏览器分类） |
| `Enter` | 选中、确认，或应用当前预览 |
| `Esc` | 返回、取消当前操作（不产生副作用），或退出面板 |
| `Ctrl+C` | 立即退出 |
| `/`（或直接输入字符） | 在可搜索界面实时过滤当前列表 |
| `Backspace` | 搜索时删除字符，或编辑输入内容 |
| `Space` | 切换标记状态，用于批量操作（技能、扩展、项目、环境变量配置） |
| `a` | 标记当前可见的全部条目 |
| `u` | 取消全部标记 |
| `PageUp` / `PageDown` | 滚动较长的输出查看器 |
| `1` / `2` / `3` / `e` | 交互式冲突解决器内：保留本地（`1`）、采用远端（`2`）、预览并保留两边（`3`），或用 `$VISUAL` / `$EDITOR` 手动编辑（`e`） |

每个界面底部都会显示当前可用的按键提示。在单页同步预览中，`Enter` 执行同步，`Esc` 取消；在交互式冲突解决器中，`Esc` 返回且不暂存或提交，`Abort` 确认框默认选中安全的 `Cancel`。

## 工作原理

1. **一个可编辑的 Git 工作区**（默认 `~/.local/state/agear/repo`）是所有配置的唯一来源：`skills/<id>/` 通过符号链接挂到各工具的技能目录，`extensions/<host>/<id>/` 存放各工具专属扩展，`projects/<name>/` 存放项目专属技能与文件。
2. **`agear sync`** 会自动纳入受管目录中的新技能、双向回采绑定项目的修改，提交前扫描密钥，再提交、合并、推送并在本机应用。遇到冲突或本地删除时会暂停并给出清晰的 diff，绝不静默覆盖或复活。
3. **`agear resolve`** 用同一套流程查看和解决 Git 合并冲突及未受管的本地投影分歧：在交互式 TTY 中打开两层嵌套冲突解决器，在脚本与 AI Agent 场景下保持严格的 `-j` JSON 输出与非交互契约。
4. **密钥只留在本地。** 用 `agear env add <skill> KEY1 'KEY2?'` 声明变量名；真实值只保存在本机 `~/.config/agear/secrets.env`（`0600` 权限，永不提交）。技能脚本只读取标准环境变量，通过 `agear run --skill <skill-id> -- <cmd>` 运行。`agear run` 按 profile 或按技能注入环境变量，目的是缩小凭证的意外暴露面（日志、崩溃转储、无关子进程）；对于已经能执行任意 Shell 命令的 Agent，它并不是权限隔离沙箱。提交、自动纳入与冲突解决前都会扫描并拦截明文 Token、`.env`、私钥与凭证文件（已核实的示例可用 `agear:allow-secret` 显式放行）。
5. **同样为 AI Agent 设计。** 全新 `agear init` 默认安装内置 `agear` companion skill（传入 `--no-agear-skill` 可跳过，之后也可随时移除或忽略，且不会复活）；如果已有仓库缺少该技能，`agear status` 会显示一条非阻塞提示，引导运行 `agear add agear`。核心命令支持 `-j / --json`（`schema_version: 1`）与语义化退出码：`0` 成功，`1` 错误，`2` 需要处理，`3` 密钥拦截，`4` 未初始化。非交互调用绝不会因等待 TTY 确认提示而阻塞。

### 交互式冲突解决器

在交互式 TTY 中，当 `agear sync` 遇到冲突、不带参数运行 `agear resolve`，或从 TUI 控制面板进入冲突项时，会自动打开**两层嵌套冲突解决器**：

- **冲突文件列表 → 逐 hunk 对比解决**：选中冲突文件后，可逐块对比 `│ Local` 与 `│ Remote`：按 `[1]` 保留本地、`[2]` 采用远端（GitHub）、`[3]` 保留两边（先展示合并预览，检测到同键不同值或 JSON 语法风险时会告警），或按 `[e]` 调用 `$VISUAL` / `$EDITOR` 手动编辑（保存退出后立即校验，拦截残留冲突标记与明文密钥）。该文件的所有 hunk 解决后，会自动暂存并返回文件列表。
- **单步完成与安全默认值**：全部冲突解决后，可先查看 `Preview merged diff`，再一步执行 `Commit merge & push`（纯本地投影冲突对应 `Apply projections`，无远端或传入 `--no-push` 时对应 `Commit merge (local only)`）。删改冲突只提供两个选项（不提供 `Keep both`），`Esc` 返回且不提交，`Abort` 确认框默认选中安全的 `Cancel`。
- **保持 Agent 与非交互契约不变**：传入 `-j` / `--json`、处于非 TTY 环境、带有 `--dry-run` / `--abort`，或显式指定 `<id>`（`agear resolve <id> ...`）时，不会进入交互界面，原有的 Agent JSON 协议与命令行行为保持不变。

### Windows 链接投影

在 Windows 上，`agear` 使用 NTFS junction（`fs.symlink(..., 'junction')`）投影技能目录与 OMP agent 目录扩展，普通用户无需管理员权限，也不用开启 Windows 开发者模式，就能运行 `agear sync`。如果创建 junction 仍然失败（例如位于 FAT/exFAT 分区或受限目录），`agear` 会发出警告并回退为由本地账本（ledger）追踪的受管副本（managed copy，`mode: 'copy'`）：副本会持续与仓库保持同步，本地修改会作为冲突保留，不会静默覆盖，`agear remove` 与 `agear apply --prune` 也能正常清理。受管副本只是临时回退：后续运行 `agear apply` 时，如果创建 junction 的条件恢复（例如将工作区移回 NTFS 或开启开发者模式），未修改的受管副本会自动重新升级为 junction（`relink`）；已有本地修改的副本则不会被覆盖。`agear status` 与 `agear doctor` 会显示当前的受管副本数量。macOS 与 Linux 继续使用常规符号链接。

完整指南：[中文文档](https://agear.cc/zh/docs) · [English docs](https://agear.cc/docs)

## 常用命令

| 命令 | 作用 |
| --- | --- |
| `agear` / `agear tui` | 打开交互式 TUI 控制面板 |
| `agear init [owner/repo \| git-url] [--no-agear-skill]` | 初始化或克隆同步仓库，识别本机 AI 工具，并在全新初始化时安装内置 `agear` 技能 |
| `agear status [-j]` | 预览 Git 状态、待纳入技能、本地删除、绑定项目与上游更新 |
| `agear diff [filter]` | 查看工作区与绑定项目的统一 diff |
| `agear sync` | 自动纳入、回采、扫描密钥、提交、合并、推送，并在本机应用 |
| `agear apply [--dry-run]` | 把仓库中的技能、扩展与项目重新链接到本机 |
| `agear resolve [<id> [local\|repo\|<file>\|-]]` | 在 TTY 下不带参数运行时打开交互式冲突解决器；传入 `<id>` 或 `-j` 则以非交互方式查看并解决冲突 |
| `agear add <url \| owner/repo \| path \| agear>` | 从 Git、`npx skills add ...` 命令或本地目录添加技能；或安装内置 companion skill |
| `agear update [--check \| --sync \| --force] [id...]` | 检查或拉取上游更新；默认保护本地修改，`--force` 才会覆盖 |
| `agear list [skills\|extensions\|projects] [query]` | 列出或过滤受管条目（也可用 `search` / `find`） |
| `agear remove [skill\|extension\|project\|env] <id>` | 从仓库、上游记录、本机宿主或 `secrets.env` 中彻底移除 |
| `agear import skills\|extension ...` | 高级用法：把任意目录中的本地技能或宿主扩展复制进仓库 |
| `agear project [list\|add\|bind\|targets\|import\|rename\|unbind\|remove]` | 管理绑定项目与项目内技能目录 |
| `agear ignore <id \| project/<name>/<id>>` | 将技能永久保留在本机（配合 `ignore --list`、`unignore`） |
| `agear upstream [list\|import-lock\|pin\|remove]` | 查看或管理已追踪的上游来源 |
| `agear env [list\|add\|check\|setup\|set\|unset\|remove]` | 声明、检查并存储本机密钥变量 |
| `agear run -p <profile> -- <cmd>` | 按 profile 注入环境变量后执行命令 |
| `agear config [list\|get\|set]` | 配置工具目标、宿主、远端与忽略技能 |
| `agear path` | 输出同步工作区目录路径 |
| `agear doctor [--no-fetch]` | 诊断 Node.js、Git/`gh`、目标目录、绑定项目与凭证 |
| `agear self-update [--check]` | 检查或安装最新 CLI（别名：`agear upgrade`） |
| `agear onboard` | 重新运行两步引导（别名：`agear setup`） |

各命令的参数与示例可用 `agear <command> --help` 查看。

## 支持的工具

Claude Code、Codex、Cursor、OpenCode、OMP、Pi、DSH-TUI、OpenClaw，以及自定义路径。用 `agear config set tools claude,codex,opencode,cursor,omp,pi,dsh-tui,openclaw` 选一次工具，Agear 会自动推导全局技能目录、项目子目录与扩展宿主。

## 链接

- 官网：[agear.cc/zh/](https://agear.cc/zh/) · [English](https://agear.cc/)
- 文档：[中文](https://agear.cc/zh/docs) · [English](https://agear.cc/docs)
- Issues：[github.com/salveandtango/agear/issues](https://github.com/salveandtango/agear/issues)
- [MIT License](LICENSE)
