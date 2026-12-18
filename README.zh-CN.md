# agear

[English](README.md) | 简体中文

**基于 Git 的多机同步与声明式宿主投影工具，用于管理 Agent Skills 与 Extensions**（Claude Code、Codex、Cursor、OpenCode、OMP、Pi、DSH-TUI、OpenClaw）。

## 快速开始

需要 **Node.js >= 20** 与 **git**（零外部 npm 运行时依赖）。

### 从 npm 全局安装

```sh
npm install -g @salveandtango/agear
```

### 或使用 `npx` 直接运行

```sh
npx @salveandtango/agear --help
npx @salveandtango/agear doctor
```

### 交互式 TUI 与引导初始化（最简单）

在任意交互式终端无参数运行 `agear`，即可打开实时控制中心面板：

```sh
agear            # 打开交互式 TUI（新机器会自动进入两步引导设置）
agear onboard    # 随时重新运行两步引导向导（别名：agear setup）
```

TUI 中的每一个写操作（同步、应用、导入、移除或修改配置）都会先展示预览、等确认后再执行；只读检查立即执行。非交互 / 脚本调用（`agear sync`、`agear status` 或 `-j` JSON 输出）绝不会阻塞在 TTY 提示上。

### 初始化并跨机器同步（直接 CLI）

```sh
# 1. 在第一台机器上（支持 owner/repo 简写、GitHub/Gitea/SSH 或本地裸仓库；
#    自动启用已识别的 AI 工具，GitHub 认证需要时会触发内联 `gh auth login`）
agear init <owner/repo | git-url>
agear add agear                  # 可选：为 AI Agent 安装内置的 agear companion skill
agear sync                       # 自动纳入 ~/.agents/skills 及其他 skillTargets 中已有的技能
agear project add .              # 可选：从一个路径声明当前项目

# 2. 在其他机器上（一条命令克隆并应用）
agear init <owner/repo | git-url>

# 3. 日常工作流
agear add <github-url | "npx skills add ..." | ./local-skill | ./my-app>
agear status                     # 预览待纳入的新技能、本地删除与上游更新
agear sync                       # 纳入新技能、确认删除、同步并应用
```

### 新技能会自动纳入

agear 不扫描整块硬盘，只关注你已交给它管理的目录。任何出现在已配置 `skillTargets` 目录中的新技能文件夹（包含 `SKILL.md`，例如 `npx skills add ...` 之后，或 AI Agent 写入 `~/.claude/skills/<id>/` 之后），以及绑定项目技能目录中的新技能（如 `<project>/.agents/skills/<id>/`），都会在下一次 `agear sync` 时自动纳入：

- 该文件夹会被复制到 `<repo>/skills/<id>/`（或 `<repo>/projects/<name>/skills/<id>/`），像普通提交一样先做密钥扫描（发现敏感内容会在移动任何文件前以退出码 `3` 阻断同步），随后本地副本会被替换为受管符号链接 / 受管副本；
- `npx skills` 记录在 `~/.agents/.skill-lock.json` 中的 GitHub 来源会写入 `upstreams.json`，让 `agear update` 持续追踪；
- 仓库中已存在的同名 id 绝不会被覆盖（内容相同的副本会由 `apply --adopt` 建立链接，内容不同的走正常冲突流程），同一个 id 在两个受管目录中内容不同时会报出并跳过；
- `agear status`（以及 TUI 同步预览）会列出即将自动纳入的内容；`agear sync --no-adopt-new` 可跳过本次自动纳入。

如果某个技能只想保留在当前机器，把它加入本机忽略列表即可（保存在 `~/.config/agear/v2-config.json` 的 `ignoredSkills` 中，永不提交）：`agear ignore <id>`（所有受管目录）或 `agear ignore project/<name>/<id>`（单个项目），配合 `agear ignore --list`、`agear unignore <id>` 使用。被忽略的技能不会再被 `status`、`doctor` 或 TUI 报告为未跟踪。唯一同步预览中列出的本地删除可用 `agear sync --restore-removed` 恢复；在预览页按 Enter 一次即执行同步，按 Esc 取消且不产生副作用。

### 声明项目只需一个路径

```sh
agear project add .                          # 项目根目录：名称取文件夹名，自动识别已有的 .agents/.claude/.opencode/.cursor 技能目录
agear project add ~/code/app/.claude/skills  # 技能目录：自动推断根目录，并把该目录注册为技能目录
agear project add ~/code/app/docs/ai-skills  # 自定义技能目录：根目录为最近的 .git 所在目录（或已绑定项目）
```

技能目录（或单个技能文件夹）的根目录推断顺序为：`.<tool>/skills` 的父目录；否则向上找最近的已绑定项目；否则向上找最近的包含 `.git` 的目录。未识别到技能目录时，项目使用默认的 `.agents/skills`（使用 Claude Code 时附加 `.claude/skills`）。对已绑定项目重复执行只会添加新的技能目录并重新导入（幂等）。`--name` 与 `--targets` 可覆盖推断结果；之后可用 `agear project rename <old> <new>` 重命名。

## 核心模型

1. **一个可随时编辑的 Git 工作区**（默认 `~/.local/state/agear/repo`）作为唯一事实源：
   - `skills/<id>/` — 共享 Skills，以符号链接投影到已配置的 `skillTargets`（默认 `~/.agents/skills/<id>`，以及可选的 `claude`、`opencode`、`openclaw` 目标或自定义目录）。
   - `extensions/<host>/<id>/` — 宿主专属 Extensions，支持 `omp`、`pi`、`dsh-tui`、`codex` 与 `opencode`。
   - `projects/<name>/` — 项目专属技能、OMP 扩展与根文件，作为工作区内副本投影到绑定的本地仓库。
2. **`agear sync`** 负责双向多机 Git 同步：
   - 把绑定的项目目录中安全、单侧的本地修改回采到 `<repo>/projects/<name>/`。
   - 提交前扫描变更文件中的意外密钥/凭证（跳过二进制文件，报告 `file:line [rule]`，支持行内 `agear:allow-secret` 与 `<repo>/sync.json` 的 `allowSecrets`）。
   - 提交本地修改、拉取并合并（对非重叠修改使用 `diff3` 自动合并）。
   - 遇到重叠冲突时，`agear sync` 立即暂停（退出码 `2`），不会嵌套启动 AI 子进程；可用 `agear resolve` 解决，或手动编辑冲突文件后重新运行 `agear sync`，自动暂存并完成合并。
   - 推送到远端并执行 `agear apply`。
3. **`agear resolve`** 把 Git 合并冲突与未受管的本地投影冲突（`skill:*` 与 `project:*`）统一到同一套查看/解决接口（`local`、`repo`、`<file>` 或 `-`），落盘前强制执行冲突标记与密钥扫描检查。
4. **`agear add <anything>`** 自动识别 GitHub 仓库/文件夹链接（`/tree/<ref>/<subpath>`）、粘贴的 `npx skills add ...` 命令、本地技能目录、技能目录集合、本地项目根目录，以及 `--project <name>` 目标。
5. **`agear config set tools <claude,codex,opencode,cursor,omp>`** 让你一次选定常用 AI 工具，自动推导全局技能目录、项目技能子目录与扩展宿主。
6. **本地删除感知**：删除一个之前已应用的本地技能后，`agear sync` 不会再悄悄把它复活——`sync` 会暂停/提示，由你选择从仓库中移除（`--delete-removed`）还是在本地恢复（`--restore-removed`）。
7. **结构化 `-j / --json` 与退出码**：
   - 核心命令支持 `-j` / `--json`，返回 `"schema_version": 1` 的负载。
   - 退出码：`0` 成功，`1` 错误（或 `doctor` 检查未通过），`2` 冲突、待处理的本地删除或缺失必填环境变量，`3` 密钥扫描拦截，`4` 工作区未初始化。

## 技能凭证与 `agear run`

- **与技能代码零耦合**：技能脚本只读取标准环境变量（`process.env` / `os.environ`），永远不需要 `agear` 专属导入或 `secrets.env` 路径。
- **零仪式声明**：通过 `agear env add <skill> KEY1 'KEY2?'` 声明技能的变量名（profile 名默认取技能 ID），或直接写在 `SKILL.md` frontmatter（`env: [KEY1, KEY2?]`），也可以在 `env-profiles.json` 中让多个技能共享 profile。
- **本地 `0600` 存储**：变量值保存在本机 `~/.config/agear/secrets.env`（在 `0700` 目录内原子创建 `0600` 文件，并对文件与目录执行 `fsync`），永不提交到 Git。权限过宽（`>0600`）会在 `stderr` 输出警告。
- **不接受位置参数传密钥**：`agear env set <KEY>` 始终拒绝从 argv 读取值；人类用户通过掩码 TTY 输入，CI/脚本可通过 `--stdin` 管道传入。
- **运行时注入**：通过 `agear run --skill <skill-id> -- <cmd...>` 或 `agear run -p <profile> -- <cmd...>` 显式执行命令。在交互式 TTY 中，缺失必填变量会直接以掩码输入提示并保存到 `secrets.env` 后再启动命令（非 TTY / CI 快速失败，退出码 `2`）。所有 `agear` 诊断信息都输出到 `stderr`，保持子进程 `stdout` 纯净。
- **诚实的安全边界**：按 profile 的 `agear run` 注入能减少意外暴露面（日志、崩溃转储、子进程遥测），并明确配置边界——但它**不是**针对已能执行任意 Shell 命令的 Agent 的权限隔离沙箱。会话级包装（如 `agear run -p foo -- claude`）技术上可通过子进程继承生效，但会把密钥暴露给该会话的每个子进程，不建议作为主要粒度；在 `.zshrc` / `.bashrc` 中全局 `source secrets.env` 同样不推荐。

## 命令

### 交互与引导初始化

- `agear` / `agear tui` — 打开交互式 TUI 面板：实时状态、推荐的下一步操作、可搜索的技能/扩展/项目技能浏览器、项目文件夹管理，以及先预览后确认的操作流。
- `agear onboard`（别名 `agear setup`）— 可重复执行的两步设置与重配置向导（Git 远端 + 内联 `gh auth login`，随后检测 AI 工具并自动应用）。

### 初始化、同步与冲突

- `agear init [owner/repo | remote-url]` — 初始化新的同步工作区或克隆已有工作区（`--path <dir>`、`--branch <name>`）；全新设置时自动启用检测到的 AI 工具。
- `agear status [-j]` — 显示 Git 同步状态、`cwd` 匹配的 `current_project`、`dangling_skills` 校验、本地投影、卫生检查，以及下次同步将纳入的技能（JSON 中为 `will_adopt[]`）（`--no-fetch`、`--host <host>`）。
- `agear diff [filter] [-j]` — 显示工作区未提交修改与绑定项目本地修改/冲突的统一 diff。
- `agear path` — 输出同步工作区原始路径，便于 shell 替换（如 `cd "$(agear path)"`）。
- `agear sync [-j]` — 从受管目录纳入新技能、回采绑定项目修改、扫描密钥、提交、拉取/合并（自动继续已解决的合并）、推送并应用（`-m`、`--no-push`、`--no-apply`、`--no-adopt-new`、`--adopt`、`--no-prune`、`--host`、`--continue`、`--abort`）。JSON 输出包含 `adopted[]`（存在时还包括 `adopt_conflicts[]` / `adopt_skipped[]` / `inherited_upstreams[]`）。
- `agear resolve [<id> [local|repo|<file>|-]] [-j]` — 列出、查看或解决 Git 合并冲突与未受管的本地投影冲突。
- `agear apply [-j]` — 把仓库中的技能、扩展与绑定项目资产投影到本机（`--dry-run`、`--host`、`--adopt`、`--no-prune`）。

### 技能、扩展与项目

- `agear import skills [source-dir]` — 高级用法：把任意目录（默认 `~/.agents/skills`）中的本地技能复制进 `<repo>/skills/`，或传入 `--project <name>` 导入到 `<repo>/projects/<name>/skills/`（`--overwrite`、`--link`）。受管目录会被 `agear sync` 自动纳入；`~/.agents/.skill-lock.json` 中的 GitHub 来源会记录到 `upstreams.json`。
- `agear ignore <id | project/<name>/<id>...>` / `agear ignore --list` / `agear unignore <id...>` — 管理本机的 `ignoredSkills` 列表（永不提交；支持 `-j`）。
- `agear import extension <host> <source-dir>` — 把本地宿主扩展（`omp|pi|dsh-tui|codex|opencode`）复制到 `<repo>/extensions/<host>/`（`--overwrite`）。
- `agear add <owner/repo | git-url | agear>` — 从 GitHub/Git 安装技能（或传入 `agear` / `builtin:agear` 离线安装内置的 `agear` companion skill 供 AI Agent 使用），并记录到 `upstreams.json` 追踪（`--subpath`、`--name`、`--ref`、`--exclude`、`--no-apply`）。
- `agear update [skill-id...]` — 并发检查或拉取已追踪技能的上游更新；默认保护本地定制过的技能，除非传入 `--force`（`--check`、`--sync`、`--force`、`--host`）。
- `agear upstream [list|import-lock|pin|remove]` — 查看上游追踪、从 `~/.agents/.skill-lock.json` 导入、固定已合并的本地定制（`pin <id> [commit]`），或取消追踪 `upstreams.json` 中的来源。
- `agear remove [skill|extension|project|env] <id>` — 干净地移除技能、整个项目、项目技能、宿主扩展或 env profile（同时清理仓库、`upstreams.json` 与本机宿主 / `secrets.env`；别名 `agear rm`，支持 `--project <name>`、`--dry-run`、`--force`）。
- `agear list [skills|extensions|projects] [query]` — 列出或过滤受管技能、扩展与项目技能（`--host`、`--project`、`--issues`、`-j/--json`，别名 `agear ls`）。
- `agear search [skills|extensions|projects] <query>` — 跨 ID、描述、宿主、项目与上游来源的多关键词检索（`--host`、`--project`、`--issues`、`-j/--json`，别名 `agear find`）。
- `agear project [list|add|bind|targets|import|rename|unbind|remove]` — 从一个路径声明项目（`project add <path>` / `project add .`，`--name`、`--targets`），自定义项目内技能子目录（`agents`、`claude`、`opencode`、`cursor` 或相对路径），导入本地项目技能，重命名或移除项目，并绑定 `<repo>/projects/<name>/` 以进行双向同步。

### 凭证、运行时与配置

- `agear env [list|add|check|setup|set|unset|remove] [-j]` — 检查 profile 就绪状态（支持 `--skill <id>`，就绪时返回 `retry_prefix`）、检测 `dangling_skills`、移除过期/未使用的 profile（`remove`），以及通过掩码 TTY 输入或 CI `--stdin` 安全保存本地变量。
- `agear run -p <profile> -- <cmd...>` / `agear run --skill <skill-id> -- <cmd...>` — 以显式 profile/skill 环境注入执行命令，并透明透传标准流/信号/退出码。
- `agear config [list|get|set] [-j]` — 查看或配置工作区、宿主与技能目标设置：

```sh
agear config list
agear config set skillTargets all-detected   # 或：agents,claude,opencode,openclaw / +claude / -claude
agear config set hosts omp,pi,codex,opencode # 或：auto
agear config set remote <git-url>
agear config set ignoredSkills +scratch-skill   # 本机忽略列表（等同于 `agear ignore`）
```

### 诊断与维护

- `agear doctor [--no-fetch] [-j|--json]` — 对 Node.js 运行时、Git/`gh` 远端连通性、检测到的宿主 CLI、`skillTargets`、本地技能卫生、绑定项目与 `env` 凭证运行健康诊断，并给出可操作的修复提示。
- `agear self-update [--check] [-j|--json]`（别名 `agear upgrade`）— 检查或安装最新 `agear` 版本（npm 安装使用 `npm install -g @salveandtango/agear@latest`，Git 检出使用 `git pull --ff-only` + 全局重装）。

## 环境变量覆盖

- `AGEAR_REPO` — 覆盖本地同步仓库路径。
- `AGEAR_SKILLS_DIR` — 覆盖默认主技能目标目录。
- `AGEAR_SECRETS_FILE` — 覆盖本地密钥 env 文件路径。

## 测试与许可

```sh
npm test
```

基于 [MIT License](LICENSE) 开源。
