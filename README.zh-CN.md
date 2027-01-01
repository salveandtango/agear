# agear

[English](README.md) | 简体中文

[![npm version](https://img.shields.io/npm/v/@salveandtango/agear)](https://www.npmjs.com/package/@salveandtango/agear) [![CI](https://github.com/salveandtango/agear/actions/workflows/ci.yml/badge.svg)](https://github.com/salveandtango/agear/actions/workflows/ci.yml) [![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

**换一台电脑，不该意味着把 AI 编码环境从头搭一遍。** Agear 把你的 Claude Code、Codex、Cursor 技能和项目配置放进一个属于你自己的 Git 仓库，一条命令就能恢复。真实凭据只留在本机（`0600`，永不提交），明文密钥和 `.env` 文件在进入 Git 之前就会被拦下。

基于 Git 的 AI Agent 技能、扩展与项目配置同步工具——一个仓库，自动投影到各个 Agent 的技能、扩展与项目目录。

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

已有安装可随时运行 `agear upgrade`（别名：`agear self-update`）升级。

<p align="center">
  <img src="https://agear.cc/media/readme-tui-demo.gif" alt="Agear CLI 演示：8 款工具同步投影、TUI 逐块冲突解决与提交前密钥拦截" width="920" />
</p>

## 为什么不直接用 GNU Stow / chezmoi / 手动软链接？

GNU Stow、chezmoi 和手写软链接都是同步普通 dotfiles 与终端配置的可靠方案。如果你只需要这些，它们更轻，继续用就好。Agear 面向的是一个更窄、但也更拥挤的场景：同时用好几个 AI 编码 Agent、按项目管理技能、跟进上游技能更新，以及把凭据挡在 Git 之外。

| 需求 | Stow / chezmoi / 手动软链接 | Agear |
| --- | --- | --- |
| 普通 dotfiles | 专门为此设计，通常更简单 | 不是通用 dotfiles 管理器 |
| 多个 Agent 与项目 | 每个链接或模板都需要自己维护 | 识别 Claude Code、Codex、Cursor、OpenCode、OMP、Pi、DSH-TUI、OpenClaw、Cline、GitHub Copilot、Roo Code 与 CodeBuddy 的目录以及绑定项目，自动把技能、扩展和项目文件投影到对应位置 |
| 上游技能更新 | 依赖你自己的 Git 流程 | 追踪上游提交；本地改过的技能不会被覆盖，而是以 `UPSTREAM_LOCAL_MODIFIED`（退出码 2）跳过，由你决定用 `agear update --force` 还是 `agear upstream pin` |
| Windows 免管理员 | 链接方式要自己选；原生符号链接可能需要开发者模式或管理员权限 | 用 NTFS junction 投影；链接不可用时回退到由本地账本追踪的受管副本，条件恢复后自动升级回链接 |
| 本机凭据 | 需要另配 env 文件、模板或密钥管理工具 | 用 `agear env add` 声明变量名，真实值保存在 `~/.config/agear/secrets.env`（`0600`），通过 `agear run --skill` 按技能注入；提交前拦截明文密钥，返回 `SECRET_DETECTED`（退出码 3） |
| 冲突处理 | 靠 Git 加编辑器或脚本 | TUI 逐块冲突解决器（保留本地、采用远端、保留两边、手动编辑），同时提供版本化的 `-j / --json` 协议（`schema_version: 1`）与语义化退出码给 Agent 使用 |

如果你只在单台机器上用一个工具、手写几个静态链接，Stow 或手动软链接完全够用。Agear 面向的是配置已经超出单机或单工具的场景。

## 什么时候适合用 Agear

| 如果你的情况是…… | Agear 提供什么 |
| --- | --- |
| 同时使用多个 AI 编码 Agent | 共享同一套 Skills 与扩展，自动链接到每个工具目录 |
| 在多台机器之间切换工作 | 通过你自己的 Git 仓库，用 `agear init` + `agear sync` 同步配置 |
| 已经在 `~/.agents/skills` 或 `~/.claude/skills` 攒了不少技能 | 自动纳入新技能，追踪上游更新，并保护你的本地修改 |
| 需要按项目维护专属技能 | 绑定项目，双向同步项目技能与文件，冲突先看 diff |
| 技能需要 API Key 或 Token | 密钥只保存在本机 `0600` 文件里，运行时按需注入，提交前拦截泄露 |
| 希望 AI Agent 也能安全管理技能 | 内置 companion skill、结构化 `-j` JSON 输出与语义化退出码 |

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
| `a` | 冲突或密钥拦截界面：调用本机 AI CLI 协助合并冲突或重构密钥（先显式确认，详见下文）；Skills 装备库默认态为添加技能，进入 `Space` 多选态后为全选 |

每个界面底部都会显示当前可用的按键提示。在单页同步预览中，`Enter` 执行同步，`Esc` 取消；在交互式冲突解决器中，`Esc` 返回且不暂存或提交，`Abort` 确认框默认选中安全的 `Cancel`。

**v0.3.0 新版 TUI。** 机器尚未初始化时，面板首屏是零写盘体检（运行 `doctor` 但不触碰磁盘），随后进入紧凑的 `80×24` 主页。Skills 装备库新增单键操作：`a` 添加技能（`Space` 多选态下为全选）、`e` 用 `$EDITOR` 编辑、`o` 打开、`m` 在全局与项目间移动（`u` 取消全部标记）。新增 MCP 看板与 Settings 界面，无需离开 TUI 即可管理 `mcp/*.json` 模板与本机配置（含 `preferredCli`）。

## 工作原理

1. **一个可编辑的 Git 工作区**（默认 `~/.local/state/agear/repo`）是所有配置的唯一来源：`skills/<id>/` 通过符号链接挂到各工具的技能目录，`extensions/<host>/<id>/` 存放各工具专属扩展，`projects/<name>/` 存放项目专属技能与文件。
2. **`agear sync`** 会自动纳入受管目录中的新技能、双向回采绑定项目的修改，提交前扫描密钥，再提交、合并、推送并在本机应用。遇到冲突或本地删除时会暂停并给出清晰的 diff，绝不静默覆盖或复活。
3. **`agear resolve`** 用同一套流程查看和解决 Git 合并冲突及未受管的本地投影分歧：在交互式 TTY 中打开两层嵌套冲突解决器，在脚本与 AI Agent 场景下保持严格的 `-j` JSON 输出与非交互契约。
4. **密钥只留在本地。** 用 `agear env add <skill> KEY1 'KEY2?'` 声明变量名；真实值只保存在本机 `~/.config/agear/secrets.env`（`0600` 权限，永不提交）。技能脚本只读取标准环境变量，通过 `agear run --skill <skill-id> -- <cmd>` 运行。`agear run` 按 profile 或按技能注入环境变量，目的是缩小凭证的意外暴露面（日志、崩溃转储、无关子进程）；对于已经能执行任意 Shell 命令的 Agent，它并不是权限隔离沙箱。提交、自动纳入与冲突解决前都会扫描并拦截明文 Token、`.env`、私钥与凭证文件（已核实的示例可用 `agear:allow-secret` 显式放行）。
5. **同样为 AI Agent 设计。** 全新 `agear init` 默认安装内置 `agear` companion skill（传入 `--no-agear-skill` 可跳过，之后也可随时移除或忽略，且不会复活）；如果已有仓库缺少该技能，`agear status` 会显示一条非阻塞提示，引导运行 `agear add agear`。核心命令支持 `-j / --json`（`schema_version: 1`）与语义化退出码：`0` 成功，`1` 错误，`2` 需要处理，`3` 密钥拦截，`4` 未初始化。非交互调用绝不会因等待 TTY 确认提示而阻塞。
6. **无损退出（随时下车）。** 想把单个技能撤出同步但保留本机目录时，运行 `agear remove <id> --keep-local`（项目技能用 `agear remove project <proj>/<id> --keep-local`）：先将软链接/Junction 还原为独立实体目录，再移除仓库条目并自动写入本机 `ignoredSkills`。想让整台机器无损退出时，运行 `agear eject --restore-copies`（别名：`agear unlink`），把全部受管软链接/Junction 还原为独立普通目录并清理本机状态账本 `v2-applied.json`，默认保留 Git 同步仓库供你自行决定去留。

### 交互式冲突解决器

在交互式 TTY 中，当 `agear sync` 遇到冲突、不带参数运行 `agear resolve`，或从 TUI 控制面板进入冲突项时，会自动打开**两层嵌套冲突解决器**：

- **冲突文件列表 → 逐 hunk 对比解决**：选中冲突文件后，可逐块对比 `│ Local` 与 `│ Remote`：按 `[1]` 保留本地、`[2]` 采用远端（GitHub）、`[3]` 保留两边（先展示合并预览，检测到同键不同值或 JSON 语法风险时会告警），或按 `[e]` 调用 `$VISUAL` / `$EDITOR` 手动编辑（保存退出后立即校验，拦截残留冲突标记与明文密钥）。该文件的所有 hunk 解决后，会自动暂存并返回文件列表。
- **单步完成与安全默认值**：全部冲突解决后，可先查看 `Preview merged diff`，再一步执行 `Commit merge & push`（纯本地投影冲突对应 `Apply projections`，无远端或传入 `--no-push` 时对应 `Commit merge (local only)`）。删改冲突只提供两个选项（不提供 `Keep both`），`Esc` 返回且不提交，`Abort` 确认框默认选中安全的 `Cancel`。
- **保持 Agent 与非交互契约不变**：传入 `-j` / `--json`、处于非 TTY 环境、带有 `--dry-run` / `--abort`，或显式指定 `<id>`（`agear resolve <id> ...`）时，不会进入交互界面，原有的 Agent JSON 协议与命令行行为保持不变。
- **本机 AI CLI 协助（`[a]`）**：在冲突列表或被拦截密钥界面按 `[a]`，调用本机 AI CLI（Claude、Codex、Gemini、OpenCode 或 Pi——用 `agear config set preferredCli` 选择）合并冲突文件或重构密钥。始终先显式确认，结果须通过三道确定性校验才会被 Agear 接受：零残留冲突标记、合法 `SKILL.md` frontmatter（技能文件）、零密钥命中。

### 零出境密钥重构（v0.3.0）

当 `agear sync` 拦截明文密钥（`SECRET_DETECTED`，退出码 `3`）时，TUI 提供 `[a]` 用本机 AI CLI 重构，**真实值绝不离开本机**：Node 在本地内存中把每个密钥替换为 `<SECRET_PLACEHOLDER_N>` 占位符，只把脱敏片段发给 CLI，让其把硬编码密钥改写为环境变量引用；真实值只写入本机 `0600` 的 `~/.config/agear/secrets.env` 与 `env-profiles.json`，绝不会写回同步仓库的技能文件。PEM 私钥会被拦截并转手动处理，不发给 CLI。

### Windows 链接投影

在 Windows 上，`agear` 使用 NTFS junction（`fs.symlink(..., 'junction')`）投影技能目录与 OMP agent 目录扩展，普通用户无需管理员权限，也不用开启 Windows 开发者模式，就能运行 `agear sync`。如果创建 junction 仍然失败（例如位于 FAT/exFAT 分区或受限目录），`agear` 会发出警告并回退为由本地账本（ledger）追踪的受管副本（managed copy，`mode: 'copy'`）：副本会持续与仓库保持同步，本地修改会作为冲突保留，不会静默覆盖，`agear remove` 与 `agear apply --prune` 也能正常清理。受管副本只是临时回退：后续运行 `agear apply` 时，如果创建 junction 的条件恢复（例如将工作区移回 NTFS 或开启开发者模式），未修改的受管副本会自动重新升级为 junction（`relink`）；已有本地修改的副本则不会被覆盖。`agear status` 与 `agear doctor` 会显示当前的受管副本数量。macOS 与 Linux 继续使用常规符号链接。

完整指南：[中文文档](https://agear.cc/zh/docs) · [English docs](https://agear.cc/docs)

## 常用命令

| 命令 | 作用 |
| --- | --- |
| `agear` / `agear tui` | 打开交互式 TUI 控制面板 |
| `agear init [owner/repo \| git-url] [--read-only] [--no-agear-skill]` | 初始化或克隆同步仓库，识别本机 AI 工具，可选保存 `read-only` 只读模式，并在全新初始化时安装内置 `agear` 技能 |
| `agear status [-j]` | 预览 Git 状态、同步模式（`read-only`）、待纳入技能、本地删除、绑定项目、工作区同名技能提醒与上游更新 |
| `agear diff [filter]` | 查看工作区与绑定项目的统一 diff |
| `agear sync [--pull-only]` | 自动纳入、回采、扫描密钥、提交、合并、推送并在本机应用（传入 `--pull-only` 仅执行一次性拉取与应用） |
| `agear apply [--dry-run]` | 把仓库中的技能、扩展与项目重新链接到本机 |
| `agear resolve [<id> [local\|repo\|<file>\|-]]` | 在 TTY 下不带参数运行时打开交互式冲突解决器；传入 `<id>` 或 `-j` 则以非交互方式查看并解决冲突 |
| `agear add <url \| owner/repo \| path \| agear>` | 从 Git、`npx skills add ...` 命令或本地目录添加技能；或安装内置 companion skill |
| `agear update [--check \| --sync \| --force] [id...]` | 检查或拉取上游更新；默认保护本地修改，`--force` 才会覆盖 |
| `agear list [skills\|extensions\|projects] [query]` | 列出或过滤受管条目（也可用 `agear search` / `agear find`） |
| `agear remove [skill\|extension\|project\|env] <id> [--keep-local]` | 从仓库、上游记录、本机宿主或 `secrets.env` 中彻底移除；技能支持 `--keep-local` 保留独立实体目录并加入本机忽略列表（别名：`agear rm`） |
| `agear eject [--restore-copies] [--dry-run] [-j]` | 将本机所有受管技能软链接/Junction 无损还原为独立实体目录并清理本机状态账本（默认保留同步仓库；别名：`agear unlink`） |
| `agear join <repo-url> [--project [dir]] [--read-write] [-b <branch>] [-j]` | 加入共享/团队或独立项目技能仓库，无需先执行 `agear init`（默认只读消费模式） |
| `agear leave <source-id\|repo\|project> [-j]` | 退出已加入的外部源，仅清理未修改的受管投影与 `.git/info/exclude` 条目 |
| `agear share [create\|push\|pull\|list\|remove]` | 将全局或项目的精选子集技能发布到外部 Git 仓库（推送前秘密扫描、支持弃用墓碑，可直接 `agear join`） |
| `agear project detach <project> <repo-url> [--read-only] [--no-pointer] [-b <branch>] [--dry-run] [-j]` | 将内嵌项目拆分到独立 Git 仓库（先推送外部仓库，写入 `source.json` 迁移指针） |
| `agear import skills\|extension ...` | 高级用法：把任意目录中的本地技能或宿主扩展复制进仓库 |
| `agear project [list\|add\|bind\|targets\|import\|move\|rename\|unbind\|remove]` | 管理绑定项目、项目内技能目录，以及技能在全局与项目间的双向无损迁移 |
| `agear mcp [list\|add\|remove\|apply\|import --dry-run]` | 管理仓库 `mcp/<id>.json` 模板并无损投影到 Claude Code、Cursor 与 OpenCode |
| `agear ignore <id \| project/<name>/<id>>` | 将技能永久保留在本机（配合 `ignore --list`、`unignore`） |
| `agear upstream [list\|import-lock\|pin\|remove]` | 查看或管理已追踪的上游来源 |
| `agear env [list\|add\|check\|setup\|set\|unset\|remove]` | 声明、检查并存储本机密钥变量 |
| `agear run -p <profile> -- <cmd>` | 按 profile 注入环境变量后执行命令 |
| `agear config [list\|get\|set]` | 配置工具目标、宿主、远端、`syncMode`、忽略技能与 `preferredCli`（`agear config set preferredCli <claude\|codex\|gemini\|opencode\|pi\|auto>`） |
| `agear path` | 输出同步工作区目录路径 |
| `agear completion <bash\|zsh\|fish\|powershell>` | 生成动态 Shell Tab 补全脚本 |
| `agear doctor [--no-fetch]` | 诊断 Node.js、Git/`gh`、目标目录、绑定项目与凭证 |
| `agear self-update [--check]` | 检查或安装最新 CLI（别名：`agear upgrade`） |
| `agear onboard` | 重新运行两步引导（别名：`agear setup`） |

各命令的参数与示例可用 `agear <command> --help` 查看。

### 体检、常驻 Token 预估与上游更新保护

- **零写入与未初始化全盘盘点**：`doctor` 会跳过后台更新检查，即使在空 `HOME`、未初始化且处于交互式终端时也零文件写入；未初始化运行 `agear doctor` 会合并扫描所有已配置与已检测的全局技能目录（按物理路径去重避免软链双计数），在 `-j` 中输出 `skillInventory` 与 `skillsTokenEstimate`，且 `Remediation` 仅引导 `agear init <git-remote-url>`，不再误导执行 `agear sync`。
- **常驻元数据 Token 预估**：`agear doctor` 与 `agear status` 仅基于每个全局唯一 Skill 的 frontmatter `name`（或 ID）、`description` 及固定 20 Token 包装开销估算每会话常驻提示词消耗（区分 CJK 与 ASCII，不算 `SKILL.md` 正文），在 `-j` 中分别输出 `skillsTokenEstimate`（`doctor`）与 `skills_token_estimate`（`status`），并在超过阈值时列出 `top_heavy_skills` 与项目化拆分建议。
- **已绑定项目同名提醒（`shadowedGlobalSkills`）**：当已绑定项目 `<repo>/projects/<p>/skills/<id>` 与全局 `<repo>/skills/<id>` 同名时，`doctor`（`shadowedGlobalSkills`）与 `status`（`shadowed_global_skills`）仅作温和提示，不改变退出码，也不进入 `next_actions`。
- **上游更新前置回采**：非 `--check` 的 `agear update` 与 `agear update --sync` 在检查/覆盖上游前先对绑定项目执行回采（命中密钥立即以 `SECRET_DETECTED` 退出码 `3` 阻断），确保尚未执行 `agear sync` 的本地项目魔改也能被 `UPSTREAM_LOCAL_MODIFIED`（退出码 `2`）精准保护，同时正常更新同批其他未改动的项目与全局 Skill。
- **项目级标准 lockfile 上游继承**：导入或自动纳管项目 Skill 时，仅检查标准 `<projectRoot>/skills-lock.json` 与 `<projectRoot>/.agents/.skill-lock.json`（或手动运行 `agear upstream import-lock --project <name>`），自动将 GitHub 上游写入 `upstreams.json` 的 `project/<name>/<id>` 条目。

### Shell Tab 补全

启用动态 Tab 补全，覆盖命令、参数、全局/项目技能、绑定项目、MCP 服务、env profile 与配置项（由零子进程的 `agear __complete` 极速通道驱动）：

```sh
# Bash（写入 ~/.bashrc，macOS 可写入 ~/.bash_profile）
eval "$(agear completion bash)"

# Zsh（写入 ~/.zshrc，位于 compinit 之后）
eval "$(agear completion zsh)"

# Fish
agear completion fish > ~/.config/fish/completions/agear.fish

# PowerShell 5.1 / pwsh 7（写入 $PROFILE）
agear completion powershell | Out-String | Invoke-Expression
```

### 只读同步与协作者共享

对于只需拉取共享仓库更新的机器或协作者，可以把本机 `syncMode` 设为 `read-only`（仅保存在本机 `v2-config.json`，永不进 Git）：

```sh
agear init <owner/repo> --read-only     # 直接以只读模式克隆（不写入仓库）
agear config set syncMode read-only     # 将当前机器切换为只读模式
agear config set syncMode read-write    # 切回正常读写同步
agear sync --pull-only                  # 一次性只读拉取并应用（不修改已保存的 syncMode）
```

- 在 `read-only` 模式或传入 `--pull-only` 时，`agear sync` 仅执行 fetch、干净基线的 fast-forward 对齐和本地应用：不 adopt、不 commit、不 push、不更新上游、不删除技能；若受管文件存在本机修改，则以退出码 `2`（`READ_ONLY_LOCAL_CHANGES`）跳过且绝不覆盖。
- `--pull-only` 与写操作专属参数（`-m/--message`、`--with-updates`、`--delete-removed`、`--restore-removed`、`--no-push`）组合时会报 `UNSUPPORTED_OPTION`。
- 遇到远端错误绝不删本地文件：分支保护拒推（`PUSH_PROTECTED`）、推送 403（`PUSH_FORBIDDEN`）、拉取 401（`REMOTE_AUTH_FAILED`）、拉取 403（`REMOTE_ACCESS_DENIED`）、拉取 404（`REMOTE_NOT_FOUND`）及断网/超时都会保留本地提交且绝不移除本机受管技能。账号权限边界始终留在你的 Git 托管平台上。
- 未绑定工作区同名技能提醒：运行 `agear status`、`agear doctor`、`agear sync` 时，若当前目录存在未绑定到 Agear 且与全局同名的 Skill（扫描 `.agents/skills`、`.claude/skills`、`.opencode/skills`、`.cursor/skills`、`.cline/skills`、`.github/skills`、`.roo/skills`、`.codebuddy/skills`），会以只读方式提醒并计算原始字节 SHA-256（`-j` 输出中的 `duplicateWorkspaceSkills` 与 `warnings`，绝不放进 `next_actions`，也不改变原有退出码）。每条记录还附带 ISO-8601 UTC 的 `local_mtime`（目录树最新文件时间）、`global_mtime` 与 `global_mtime_source`（`"git"` 或 `"fs"`），终端对内容不一致项弱化显示简短日期。

### MCP 配置模板同步（v1）

Agear 支持在仓库 `<repo>/mcp/<id>.json`（每 server 一文件，`schema_version: 1`，支持 `stdio` 与 `http`）维护规范模板，并外科手术式合并到 **Claude Code**（`~/.claude.json`）、**Cursor**（`~/.cursor/mcp.json`）与 **OpenCode**（`~/.config/opencode/opencode.json`）：

```sh
# stdio server：使用绝对 Node 路径 + agear run -p mcp-<id> 注入本地密钥，stdout 纯净
agear mcp add github --command npx --arg -y --arg @modelcontextprotocol/server-github --env GITHUB_TOKEN

# http server：按宿主原生占位符语法转写 ${VAR}，绝不落盘明文密钥
agear mcp add docs --url https://mcp.example.com/mcp --header 'Authorization=Bearer ${DOCS_TOKEN}'

# 查看状态、只读预览本机已有配置（脱敏且建议变量名）或安全移除
agear mcp list -j
agear mcp import --dry-run
agear mcp remove github
```

- **非侵入合并与冲突保护**：保留宿主配置中的无关字段（如 `~/.claude.json` 的账号、历史、UI 状态以及用户手写的非受管 MCP），保留原缩进与换行符，首次写入前保存一次性 `.agear.bak` 备份，并在本机 `v2-applied.json` 的 `mcp` 分区追踪哈希。本地改过的条目会标为 `mcp-modified` 并受保护，除非显式传入 `agear mcp apply --force` 或 `agear apply --force-mcp`。
- **JSONC 安全跳过**：若 OpenCode 仅存在 `opencode.jsonc` 或配置文件包含注释/尾逗号无法用纯 `JSON.parse` 解析，Agear 会安全跳过且绝不覆盖，并输出警告（`Skipped opencode MCP config (JSONC comments unsupported in v1; use plain JSON): ...`）。
- **密钥拦截与 GUI 兼容**：提交前扫描会拦截 `mcp/*.json` 中 `headers`、`env`、URL 查询参数或敏感 CLI 参数里的明文密钥（`SECRET_DETECTED`，退出码 `3`）。包装后的 `stdio` 命令使用绝对 `process.execPath` 与绝对 `bin/agear.mjs`，免受 GUI 宿主 `PATH` 缺失及 Windows `.cmd` shim 影响。
- **主链路集成与只读限制**：`agear apply`、`agear sync`、`agear status`、`agear doctor` 自动包含 MCP 投影、冲突、JSONC 跳过警告与缺失环境变量名；`read-only` 模式下 `agear mcp add` / `remove` 会返回 `READ_ONLY_MODE`（退出码 `2`）。v1 的 `agear mcp import` 仅支持 `--dry-run` 只读预览。

## 支持的工具

Claude Code、Codex、Cursor、OpenCode、OMP、Pi、DSH-TUI、OpenClaw、Cline、GitHub Copilot、Roo Code、CodeBuddy，以及自定义路径。用 `agear config set tools claude,codex,opencode,cursor,omp,pi,dsh-tui,openclaw,cline,copilot,roo,codebuddy` 选一次工具，Agear 会自动推导全局技能目录、项目子目录与扩展宿主。

说明：GitHub Copilot（`~/.copilot/skills`、`.github/skills`）与 Roo Code（`~/.roo/skills`、`.roo/skills`）同样原生兼容读取 `~/.agents/skills` 与 `.agents/skills`，因此既可以使用专属预设，也可以仅启用 `~/.agents/skills` 且不会产生重复冲突（项目级 Copilot 检测仅检查 `.github/skills`，绝不将普通 `.github/` 目录误判为技能目录）。`skillTargets` 仅管理 `SKILL.md` 规范的技能目录，各工具专属的 Rules、Workflows、Instructions 与 Roo `skills-<mode>/` 目录不在本范围内。

## 链接

- 官网：[agear.cc/zh/](https://agear.cc/zh/) · [English](https://agear.cc/)
- 文档：[中文](https://agear.cc/zh/docs) · [English](https://agear.cc/docs)
- Issues：[github.com/salveandtango/agear/issues](https://github.com/salveandtango/agear/issues)
- 贡献指南：[CONTRIBUTING.md](CONTRIBUTING.md)
- 安全策略：[SECURITY.md](SECURITY.md)
- [MIT License](LICENSE)
