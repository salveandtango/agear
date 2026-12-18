# agear

[English](README.md) | 简体中文

**基于 Git 的多机同步工具，管理 AI Agent 的 Skills、Extensions 与项目配置。** 所有资产放在一个归你所有的 Git 仓库里，再自动链接到 Claude Code、Codex、Cursor、OpenCode、OMP、Pi、DSH-TUI 与 OpenClaw。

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
| 在多台机器之间切换工作 | 通过你自己的 Git 仓库 `agear init` + `agear sync` 同步配置 |
| 已经在 `~/.agents/skills` 或 `~/.claude/skills` 攒了不少技能 | 自动纳入新技能，追踪上游更新，并保护你的本地修改 |
| 需要按项目维护专属技能 | 绑定项目，双向同步项目技能与文件，冲突先看 diff |
| 技能需要 API Key 或 Token | 密钥只存在本机 `0600` 文件，运行时按需注入，提交前拦截泄露 |
| 希望 AI Agent 也能安全管理技能 | 内置 companion skill、结构化 `-j` JSON 输出与语义化退出码 |

如果你只在单台机器上使用单个 Agent，只维护少量固定技能，手动软链接就足够了。Agear 是为"配置已经超出单机或单工具"的场景设计的。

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

喜欢可视化界面？无参数运行 `agear` 打开交互式 TUI。新机器会自动进入两步引导，之后它就是你的控制中心；所有写操作都会先展示预览（同步前直接展示完整 code diff），确认一次后执行。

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
| `Space` | 切换/标记条目以批量操作（技能、扩展、项目、环境变量配置） |
| `a` | 标记当前可见的全部条目 |
| `u` | 取消全部标记 |
| `PageUp` / `PageDown` | 滚动较长的输出查看器 |

每个界面底部都会显示当前可用的按键提示。在唯一的同步预览页中，`Enter` 执行同步，`Esc` 取消。

## 工作原理

1. **一个可编辑的 Git 工作区**（默认 `~/.local/state/agear/repo`）作为唯一事实源：`skills/<id>/` 以符号链接挂到各工具技能目录，`extensions/<host>/<id>/` 存放各工具专属扩展，`projects/<name>/` 存放项目专属技能与文件。
2. **`agear sync`** 自动纳入受管目录中的新技能、双向回采绑定项目的修改、提交前执行密钥扫描，然后提交/合并/推送并在本机应用。遇到冲突或本地删除时会暂停并展示清晰 diff——绝不静默覆盖或复活。
3. **`agear resolve`** 把 Git 合并冲突与未受管的本地文件分歧统一到同一个查看/解决流程。
4. **密钥只留在本地。** 用 `agear env add <skill> KEY1 'KEY2?'` 声明变量名；真实值只存于本机 `~/.config/agear/secrets.env`（`0600` 权限，永不提交）。技能脚本只读标准环境变量，通过 `agear run --skill <skill-id> -- <cmd>` 运行。提交、自动纳入与冲突解决前都会扫描并拦截明文 Token、`.env`、私钥与凭证文件（已核实的示例可用 `agear:allow-secret` 显式放行）。
5. **同样为 AI Agent 设计。** `agear add agear` 安装内置 companion skill；核心命令支持 `-j / --json`（`schema_version: 1`）与语义化退出码：`0` 成功，`1` 错误，`2` 需要处理，`3` 密钥拦截，`4` 未初始化。非交互调用永不阻塞在 TTY 确认提示上。

完整指南：[中文文档](https://agear.cc/zh/docs) · [English docs](https://agear.cc/docs)

## 常用命令

| 命令 | 作用 |
| --- | --- |
| `agear` / `agear tui` | 打开交互式 TUI 控制面板 |
| `agear init [owner/repo \| git-url]` | 初始化或克隆同步仓库，识别并启用本机已安装的 AI 工具 |
| `agear status [-j]` | 预览 Git 状态、待纳入技能、本地删除、绑定项目与上游更新 |
| `agear diff [filter]` | 查看工作区与绑定项目的统一 diff |
| `agear sync` | 自动纳入、回采、密钥扫描、提交、合并、推送并在本机应用 |
| `agear apply [--dry-run]` | 把仓库中的技能、扩展与项目重新链接到本机 |
| `agear resolve [<id> [local\|repo\|<file>\|-]]` | 查看并解决合并冲突或本地投影冲突 |
| `agear add <url \| owner/repo \| path \| agear>` | 从 Git、`npx skills add ...` 命令或本地目录添加技能；或安装内置 companion skill |
| `agear update [--check \| --sync \| --force] [id...]` | 检查或拉取上游更新；默认保护本地修改，`--force` 才会覆盖 |
| `agear list [skills\|extensions\|projects] [query]` | 列出或过滤受管资产（也可用 `search` / `find`） |
| `agear remove [skill\|extension\|project\|env] <id>` | 从仓库、上游记录、本机宿主或 `secrets.env` 干净移除 |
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
| `agear onboard` | 重新运行两步引导向导（别名：`agear setup`） |

各命令的参数与示例可用 `agear <command> --help` 查看。

## 支持的工具

Claude Code、Codex、Cursor、OpenCode、OMP、Pi、DSH-TUI、OpenClaw，以及自定义路径。用 `agear config set tools claude,codex,opencode,cursor,omp,pi,dsh-tui,openclaw` 选一次工具，Agear 会自动推导全局技能目录、项目子目录与扩展宿主。

## 链接

- 官网：[agear.cc/zh/](https://agear.cc/zh/) · [English](https://agear.cc/)
- 文档：[中文](https://agear.cc/zh/docs) · [English](https://agear.cc/docs)
- Issues：[github.com/salveandtango/agear/issues](https://github.com/salveandtango/agear/issues)
- [MIT License](LICENSE)
