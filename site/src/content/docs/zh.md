> **导读**：Agear 用一个 Git 仓库管理你跨机器的 AI Agent Skills、扩展与绑定项目，并自动链接到本机各工具。本文档分两部分，分别介绍**人工操作指南**与 **AI Agent 支持契约**。


---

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

---

## 第一篇：人工操作指南（For Humans）

### 1. 运行环境与安装

运行 Agear 仅需 **Node.js >= 20** 与 **Git**，零外部 npm 运行时依赖。

```sh
{{INSTALL_CMD_PRIMARY}}
```

也可不全局安装，直接运行：

```sh
{{INSTALL_CMD_ALT}}
```

随时检查本机环境健康状态：

```sh
agear doctor
```

`agear doctor` 会检查 Node.js 版本、Git/GitHub 连通性、已识别的 AI 工具、技能目标目录、绑定项目与本地环境变量配置。

---

### 2. 交互式 TUI 与引导初始化

在任意交互式终端无参数运行 `agear`，即可打开实时 TUI 控制面板：

```sh
agear
```

- **首次使用**：自动进入两步引导流程（随时可用 `agear onboard` 或 `agear setup` 重跑）——先连上你的 Git 仓库（支持 `owner/repo` 简写或任意 Git URL，需要时可引导 `gh auth login`），再确认检测到的 AI 工具并完成首次链接。
- **日常控制面板**：查看同步状态、搜索与浏览 Skills / 扩展 / 绑定项目，直接发起同步、导入或移除操作。
- **变更先预览再确认**：TUI 中所有写操作都会先给出清晰预览（同步前直接展示 code diff），确认后才执行；只读检查立即生效。

#### TUI 快捷键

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
| `1` / `2` / `3` / `e` | 交互式冲突解决器内：保留本地（`1`）、采用远端（`2`）、预览并保留两边（`3`），或用 `$VISUAL` / `$EDITOR` 手动编辑（`e`） |

每个界面底部都会显示当前可用的按键提示。在唯一的同步预览页中，`Enter` 执行同步，`Esc` 取消；在交互式冲突解决器中，`Esc` 返回且不暂存或提交，`Abort` 确认框默认选中安全的 `Cancel`。

---

### 3. 目录模型与本地文件

Agear 用一个可随时编辑的本地 Git 工作区作为唯一事实源（默认 `~/.local/state/agear/repo`）：

```text
~/.local/state/agear/repo/
├── skills/<id>/              # 共享 Skills，以符号链接挂到各工具目录
├── extensions/<host>/<id>/   # 各工具专属扩展（omp、pi、dsh-tui、codex、opencode）
├── projects/<name>/          # 绑定项目的专属技能与文件（双向同步）
├── upstreams.json            # 记录上游 GitHub 来源，供 `agear update` 检查更新
└── sync.json                 # 共享同步配置（如已验证文档示例的 allowSecrets）
```

仅保留在当前机器的文件（永不提交到 Git）：

| 路径 | 用途 | 环境变量覆盖 |
| --- | --- | --- |
| `~/.local/state/agear/repo` | 本地 Git 同步仓库 | `AGEAR_REPO` |
| `~/.agents/skills` | 默认主技能目录 | `AGEAR_SKILLS_DIR` |
| `~/.config/agear/v2-config.json` | 本机工具列表、目标目录与单机 `ignoredSkills` | — |
| `~/.config/agear/secrets.env` | 本机密钥存储（`0700` 目录内 `0600` 文件） | `AGEAR_SECRETS_FILE` |

---

### 4. 日常 CLI 速查

#### 初始化与同步

| 命令 | 说明 |
| --- | --- |
| `agear init <owner/repo \| git-url>` | 初始化或克隆同步仓库，自动识别已安装工具并完成本机链接。 |
| `agear status [--no-fetch]` | 查看 Git 同步状态、待自动纳入的新技能、本地删除、绑定项目与上游更新。 |
| `agear diff [filter]` | 查看仓库未提交修改与绑定项目的统一 diff。 |
| `agear sync` | 自动纳入受管目录新技能、同步回绑定项目修改、执行密钥扫描、提交合并推送并更新本机链接。 |
| `agear resolve [<id> [local\|repo\|<file>\|-]]` | 无参数在 TTY 下打开两层嵌套交互式冲突解决器；传入 `<id>` 或 `-j` 则保留可脚本化的 CLI / Agent JSON 协议。 |
| `agear apply [--dry-run]` | 离线重新把仓库中的技能、扩展与项目配置链接到本机。 |

#### 技能、上游更新与忽略列表

| 命令 | 说明 |
| --- | --- |
| `agear add <url \| owner/repo \| "npx skills add ..." \| path \| agear>` | 统一添加入口：支持 GitHub 仓库/子目录链接、社区 `npx skills add` 命令、本地目录，或输入 `agear` 安装内置 companion skill。 |
| `agear update [--check \| --sync \| --force] [id...]` | 检查或拉取上游更新；默认保护你改过的本地技能，除非显式传入 `--force`。 |
| `agear upstream [list \| import-lock \| pin <id> [commit] \| remove <id>]` | 查看上游追踪、导入 `~/.agents/.skill-lock.json`，或固定合并后的上游版本。 |
| `agear list [skills\|extensions\|projects] [query]` | 列出或按关键词检索资产（别名：`ls`、`search`、`find`）。 |
| `agear ignore <id \| project/<name>/<id>>` | 将指定技能永久保留在单机、永不自动纳入（`ignore --list`、`unignore <id>`）。 |
| `agear remove <skill/<id> \| extension/<host>/<id> \| project/<name>[/<id>]> [--dry-run]` | 从仓库、上游记录与本机工具中干净移除（别名：`rm`）。 |

#### 项目绑定与配置维护

| 命令 | 说明 |
| --- | --- |
| `agear project add <path>` | 从单个路径声明绑定项目（如 `agear project add .`），自动识别 `.agents/.claude/.opencode/.cursor` 技能目录。 |
| `agear project [list \| targets \| rename \| unbind]` | 查看绑定项目、自定义项目内技能子目录、重命名或解绑。 |
| `agear config set tools <list>` | 选一次你在用的工具（`claude,codex,opencode,cursor,omp,pi,dsh-tui,openclaw`），自动推导全局与项目路径。 |
| `agear doctor [--no-fetch]` | 诊断 Node.js、Git/`gh`、工具目录、本地技能卫生、绑定项目与密钥配置。 |
| `agear path` | 输出同步仓库真实路径（如 `cd "$(agear path)"`）。 |
| `agear upgrade [--check]` | 检查或升级 Agear CLI（别名：`self-update`）。 |

---

### 5. 本地密钥管理与安全边界

1. **声明变量名（可安全提交进仓库）**：
   ```sh
   agear env add db-report DB_USER DB_PASSWORD
   agear env add ssh-health SSH_HOST SSH_PASSWORD
   ```
   可选变量可在变量名后加 `?` 并用引号包裹（如 `agear env add db-report DB_USER DB_PASSWORD 'DB_PORT?'`），也可以直接在技能的 `SKILL.md` frontmatter 中声明 `env: [DB_USER, DB_PASSWORD]`。

2. **在本机录入真实密钥（永不入库）**：
   ```sh
   agear env setup db-report
   agear env setup ssh-health
   ```
   在终端隐蔽输入后写入 `~/.config/agear/secrets.env`（`0600` 权限）。`agear env set <KEY>` 明确拒绝从命令行位置参数读取密钥值（CI 场景请通过 `--stdin` 传入）。

3. **检查就绪状态（绝不打印密钥值）**：
   ```sh
   agear env check --skill db-report
   agear env check --skill ssh-health
   ```
   也可用 `agear env list` 查看全部 profile，或用 `agear env check <profile>` 按 profile 名称检查。

4. **运行时按需注入**：
   ```sh
   agear run --skill db-report -- ./run-report.sh
   agear run --skill ssh-health -- ./check-host.sh
   ```
   每个技能只会注入它自己声明的变量；技能脚本只需读取标准环境变量（`process.env` / `os.environ`），完全不依赖 Agear SDK。Agear 自身诊断信息统一输出到 `stderr`，保证子进程 `stdout` 纯净。

5. **提交前密钥扫描**：
   在提交、自动纳入与冲突解决前自动扫描变更文件，命中敏感文件名（`.env`、`.env.*`、`id_rsa`、`id_ed25519`、`credentials.json`、`device.json`、`*.pem`、`*.key`、`*.p12`、`*.pfx`）或常见密钥/Token 模式（GitHub、OpenAI、AWS、Slack、Google、npm、私钥块、URL 凭据、硬编码密钥）立即拦截并返回退出码 `3`。已核实的文档占位示例可通过行内 `agear:allow-secret` 或 `sync.json` 显式放行。

6. **诚实的安全边界**：
   按 profile 执行 `agear run` 能显著收窄意外泄露面（防误提交进 Git、防日志与 Shell 历史泄露、避免暴露给无关子进程），但它**不是**针对可执行任意 Shell 命令的 Agent 的权限隔离沙箱；如需执行层隔离，请配合容器或操作系统沙箱。

---

### 6. 交互式冲突解决器

在交互式 TTY 中遇到冲突时——无论是 `agear sync` 触发、无参数运行 `agear resolve`，还是从 `agear` TUI 控制面板进入冲突项——Agear 会启动**两层嵌套交互式冲突解决器**：

1. **第一层——冲突文件列表**：列出所有 Git 合并冲突与未受管本地投影冲突，并展示状态徽标（`N hunks · unresolved`、`deleted locally` / `deleted remotely` / `deleted on both sides`、`binary · unresolved`、`unmanaged skill` / `unmanaged project`、`✓ staged` / `✓ applied`）。已暂存的 Git 条目在提交前仍可重新打开调整；已应用的投影条目会禁用重复进入，以保护同步后的副本。
2. **第二层——逐 hunk 对比解决**：对于可解析的文本合并冲突，逐块展示上下文以及 `│ Local` 与 `│ Remote` 区块：
   - `[1]`（`1` / `l`）：**Keep local** — 保留当前机器的本地版本。
   - `[2]`（`2` / `r`）：**Use remote (GitHub)** — 采用远端版本。
   - `[3]`（`3` / `b`）：**Keep both (preview merge)** — 先展示合并预览；若检测到两边修改了同一个配置键的不同值，或两段 JSON 拼接后会失效，会弹出风险提示。
   - `[e]`：**Edit manually** — 退出 raw mode 并调用 `$VISUAL` 或 `$EDITOR` 手动编辑；保存退出后立即校验，拒绝残留冲突标记（`<<<<<<<` / `=======` / `>>>>>>>`）与明文密钥。
   - `Esc`：返回冲突文件列表，不暂存当前文件。
   当该文件的所有 hunk 都已解决后，会自动暂存并将光标移至下一个未解决项。

- **特殊冲突类型**：删改冲突（`deleted-locally`、`deleted-remotely`）仅提供两个选项（不提供 `Keep both`），`both-deleted` 提供 `Accept deletion`，二进制冲突仅提供整文件 `[1]` / `[2]`，未受管投影冲突（`skill-unmanaged`、`project-unmanaged`）提供 `[1]` 保留本地 / `[2]` 采用仓库版本。
- **单步完成与安全默认值**：全部冲突就绪后，可先查看 **`Preview merged diff`**，再单步执行 **`Commit merge & push`**（有远端的 Git 合并）、**`Commit merge (local only)`**（无远端或传入 `--no-push`）或 **`Apply projections`**（纯投影冲突）。选择 **`Abort in-progress merge (--abort)`** 时，确认框默认选中安全的 **`Cancel`**。
- **与第二篇 Agent `-j` 协议的边界**：交互式解决器仅面向人工 TTY 会话。传入 `-j` / `--json`、处于非 TTY 环境（CI、管道或 Agent Shell）、带有 `--dry-run` / `--abort`，或显式指定 `<id>`（`agear resolve <id> [local|repo|<file>|-]`）时，会跳过交互界面并严格保持**第二篇：Agent 支持（For AI Agents）**中的 JSON 协议与退出码契约。

---

### 7. Windows 链接投影与受管副本回退/恢复

在 Windows 上，Agear 使用 NTFS **junction**（`fs.symlink(..., 'junction')`）投影技能目录与 OMP agent 目录扩展，普通用户无需管理员权限也无需开启 Windows 开发者模式即可运行 `agear sync`。

- **受管副本回退**：如果创建 junction 仍因链接不可用错误失败（例如位于 FAT/exFAT 分区或受限目录），Agear 会发出警告并回退为由本地账本追踪的**受管副本（managed copy，`mode: 'copy'`）**。副本会持续与仓库保持同步，本地修改会被保护为冲突而不会静默覆盖，`agear remove` 与 `agear apply --prune` 仍能正常清理未修改的副本。
- **自动恢复为 junction**：受管副本只是临时回退。当后续 `agear apply` 发现未修改的受管副本且 junction 创建重新可用（例如将工作区移回 NTFS 或开启开发者模式）时，会自动将其升级回 junction（技能为 `relink`，OMP 扩展为 `relink-dir`）。已被本地修改的副本不会被覆盖。
- **状态可见性与平台差异**：`agear status` 与 `agear doctor` 会显示当前的受管副本数量；macOS 与 Linux 继续使用常规符号链接。

---

## 第二篇：Agent 支持（For AI Agents）

Agear 原生为编码 Agent 的可靠调用而设计，无需脆弱的文本解析，也避免 Agent 误改符号链接或把明文密钥带进对话和仓库。

### 1. 安装内置 Companion Skill

一条命令离线安装内置的 `agear` 配套技能：

```sh
agear add agear
```

安装后，支持 Skills 的 AI Agent 会直接掌握 Agear 的完整调用规范：何时加 `-j`、如何根据退出码分支处理、如何安全解冲突，以及如何在不接触明文密钥的前提下重构被拦截的凭证。

---

### 2. 结构化 JSON 协议（`-j` / `--json`）

所有核心命令（`status`、`diff`、`sync`、`resolve`、`apply`、`add`、`update`、`list`、`search`、`remove`、`env`、`config`、`doctor`、`upstream`）均支持 `-j` / `--json`。非交互调用永不阻塞在 TTY 确认提示上。

JSON 响应统一遵循 `"schema_version": 1`：

```json
{
  "schema_version": 1,
  "ok": false,
  "code": "CONFLICTS_FOUND",
  "warnings": [],
  "next_actions": [
    "Inspect conflicts with `agear resolve -j`",
    "Resolve each item, then re-run `agear sync -j`"
  ]
}
```

- 修改受管文件应直接操作 `$(agear path)`（或 JSON 返回的物理路径）并通过 `agear` 子命令同步，不要手动修改符号链接或 `~/.local/state/agear/v2-applied.json`。

---

### 3. 语义化退出码契约

| 退出码 | 常量 | 含义与 Agent 预期动作 |
| --- | --- | --- |
| `0` | `OK` | 执行成功，无阻塞项。 |
| `1` | `ERROR` | 运行报错、`doctor` 检查未通过，或需要目录级合并（`DIRECTORY_MERGE_REQUIRED`）。 |
| `2` | `ACTION_REQUIRED` | 安全暂停、等待处理或确认：未解决冲突（`CONFLICTS_FOUND`）、本地删除待确认（`LOCAL_DELETIONS_DETECTED`）、上游技能存在本地改动（`UPSTREAM_LOCAL_MODIFIED`）、多副本分歧（`PROJECT_TARGET_CONFLICT`）或缺失必填环境变量（`ENV_MISSING`）。 |
| `3` | `SECRET_BLOCKED` | 密钥扫描拦截了提交、自动纳入或冲突解决（`SECRET_DETECTED`）。读取 `details.findings[]` 并将真实密钥重构为环境变量。 |
| `4` | `NOT_INITIALIZED` | 尚未初始化同步仓库，需先执行 `agear init <remote-url>`。 |

---

### 4. 典型 Agent 工作流

#### A. 无交互状态巡检与同步
1. 离线检查状态：`agear status --no-fetch -j`。
2. 执行同步与链接：`agear sync -j`。
3. 遇到退出码 `2` 时按 `code` 分支：
   - `LOCAL_DELETIONS_DETECTED` → 先向人类确认意图，再执行 `agear sync --delete-removed -j` 或 `agear sync --restore-removed -j`。
   - `CONFLICTS_FOUND` → 用 `agear resolve -j` 获取冲突详情。兼容文本可通过 stdin 写入合并结果（`agear resolve <id> - -j`），带附属脚本的目录冲突组装到临时目录后执行 `agear resolve <id> <merged-dir> -j`；涉及删改冲突或意图矛盾时先由人决定选 `local` 还是 `repo`。全部清零后再跑 `agear sync -j`。

#### B. 更新带本地改动的上游技能
当 `agear update -j` 在 `skippedModified[]` 返回 `UPSTREAM_LOCAL_MODIFIED` 时，说明本地定制已被保护。Agent 可将上游变更安全合并到对应 `repoPath`，再通过 `agear upstream pin <id> <toCommit> -j` 记录已合并的提交并执行 `agear sync -j`；仅当用户明确要求放弃本地改动时才使用 `--force`。

#### C. 零泄露运行凭证化技能
1. 检查环境变量就绪状态（接口绝不返回真实密钥值）：
   ```sh
   agear env check --skill <skill-id> -j
   ```
2. 返回 `ok: true`（`exit 0`）后，直接用 `agear run --skill <skill-id> -- <cmd> [args...]` 执行。
3. 返回 `ENV_MISSING`（`exit 2`）时，仅汇报 `missingRequired` 中的变量名，并提示用户在交互终端运行 `agear env setup <profile>`，严禁在对话或命令行参数里传递真实密钥。
4. 遇到 `exit 3`（`SECRET_DETECTED`）时，将脚本改为读取标准环境变量，通过 `agear env add` 声明变量名，请用户在终端完成 `agear env setup` 后重新 `agear sync -j`。

---

### 5. 多工具目录自动映射

只需设置一次常用工具：

```sh
agear config set tools claude,codex,opencode,cursor,omp,pi,dsh-tui,openclaw
```

Agear 会自动推导全局技能目录（`skillTargets`）、项目级技能子目录与扩展宿主（`omp`、`pi`、`dsh-tui`、`codex`、`opencode`）。也可以随时用 `agear config set skillTargets +claude` 或自定义路径进行微调。
