import {
  INSTALL_CMD_PRIMARY,
  TUI_CMD,
  GITHUB_URL,
  ISSUES_URL,
  FOOTER_COPYRIGHT,
} from '../config';

export type DemoLineTone = 'dim' | 'ok' | 'err' | 'strong';

export interface DemoLine {
  text: string;
  tone?: DemoLineTone;
}

export interface DemoCopy {
  slug: string;
  label: string;
  caption: string;
  placeholder: DemoLine[];
}

export interface ComparisonCopy {
  leftTitle: string;
  leftTitleCode?: string;
  leftTitleAfter?: string;
  rightTitle: string;
  rightTitleCode?: string;
  rightTitleAfter?: string;
  leftLines: string[];
  rightLines: string[];
  ctaLabel: string;
  ctaHref: string;
}

export interface SectionCopy {
  id: string;
  title: string;
  paragraphs: string[];
  film?: string;
  visual?:
    | 'secretsDemo'
    | 'syncDemo'
    | 'tuiConflictDemo'
    | 'repoMap'
    | 'projectMap'
    | 'syncPipeline'
    | 'commandFlow';
}

export interface HomeCopy {
  hero: {
    h1Line1: string;
    h1Line2Before: string;
    h1Line2Strong: string;
    h1Line2After: string;
    subtitle: string;
    installNoteBefore: string;
    installNoteAfter: string;
    arch: string;
  };
  useCases: {
    heading: string;
    items: string[];
    note: string;
  };
  sections: SectionCopy[];
  faq: {
    heading: string;
    items: { q: string; a: string }[];
  };
  closing: {
    heading: string;
    sub: string;
    links: { label: string; description: string; href: string; external?: boolean }[];
    footer: string[];
  };
}

const EN: HomeCopy = {
  hero: {
    h1Line1: 'One Git repo for your agent skills,',
    h1Line2Before: 'extensions, and ',
    h1Line2Strong: 'credentials',
    h1Line2After: '.',
    subtitle:
      'Sync your setup across machines and link it to Claude Code, Codex, Cursor, OpenCode, OMP, Pi, DSH-TUI, and OpenClaw—with per-skill credential handling built in.',
    installNoteBefore: 'Or try without installing: ',
    installNoteAfter: ' · Requires Node.js >= 20 & Git · Zero dependencies',
    arch: `Your Git Repo (skills / extensions / projects)
       │
       ├── Mac · Linux · Windows
       ▼
Claude Code · Codex · Cursor · OpenCode · OMP · Pi · DSH-TUI · OpenClaw`,
  },
  useCases: {
    heading: 'When Agear is a good fit',
    items: [
      'You use more than one coding agent and want one shared set of skills and extensions.',
      'You work across multiple machines and want your setup in a Git repo you own.',
      'You already keep skills in `~/.agents/skills` or `~/.claude/skills` and want versioning, upstream updates, and safe sync.',
      'Your skills need API keys or tokens and you do not want secrets in Git.',
      'You want AI agents to inspect, troubleshoot, and sync your setup safely.',
    ],
    note: 'If you only use one agent on one machine and keep a handful of static skills, manual symlinks may be enough.',
  },
  sections: [
    {
      id: 'credentials',
      title: 'Per-skill isolated credentials, never in Git',
      visual: 'secretsDemo',
      paragraphs: [
        'Each skill declares only the variable names it needs in `env-profiles.json`—safe to commit and share across machines. Real values stay in your local `~/.config/agear/secrets.env` (`0600`) file and are never uploaded. Dropping a `.env` file or plaintext password into a skill directory triggers a pre-commit block (`exit 3`).',
        'Run `agear run --skill db-report -- ./query.sh` to inject only `DB_USER` and `DB_PASSWORD` into that child process; `ssh-health` receives only `SSH_HOST` and `SSH_PASSWORD`, and neither process can see the other’s secrets. On a second machine like Mac Studio, Agear lists the missing variable names so you can run `agear env setup` once.',
      ],
    },
    {
      id: 'sync',
      title: 'Diff-first sync, from local scan straight to GitHub',
      visual: 'syncDemo',
      paragraphs: [
        'One command runs the full chain: adopt new skills, harvest one-sided project edits, scan every outgoing file calmly for secrets, commit and merge with `diff3`, and push straight up to GitHub. Switch scenarios below to compare a clean sync, a blocked `.env` leak, and a merge conflict.',
        'As soon as the push succeeds, your local terminal returns `exit 0`—no waiting around for another machine. When you switch to Mac Studio later, run `agear sync` along the dashed path to align every installed tool.',
      ],
    },
    {
      id: 'resolve',
      title: 'Resolve merge conflicts right inside the TUI',
      visual: 'tuiConflictDemo',
      paragraphs: [
        'When both machines edit the same skill, `agear sync` pauses safely at `MERGE_HEAD` and opens a flat, keyboard-first conflict resolver inside the terminal. Drill into each file, compare Local and Remote hunk by hunk, pick `[1]`, `[2]`, `[3]`, or edit inline with `[e]`—every save validates for leftover conflict markers and plaintext secrets before staging.',
        'Click any row below, focus the terminal to use `↑/↓`, `Enter`, `1`/`2`/`3`/`e`, and `Esc`, or select “Guided Walkthrough” to watch the whole flow from the dashboard to commit and push.',
      ],
    },
    {
      id: 'machines',
      title: 'One setup across every machine and tool',
      visual: 'repoMap',
      paragraphs: [
        'Point Agear at a Git repo you own. `agear init` detects the coding agents installed on the machine and links shared skills, extensions, and bound projects into each tool’s directory.',
        'Set up a second laptop, or switch between Claude Code, Codex, Cursor, OpenCode, OMP, Pi, DSH-TUI, and OpenClaw without rebuilding anything—no cloud backend, just diffs, commits, and branches.',
      ],
    },
    {
      id: 'projects',
      title: 'Project-level skills, bound to the repo',
      visual: 'projectMap',
      paragraphs: [
        'Bind a local repository with `agear project add .`. Agear detects its skill directories (`.agents/skills`, `.claude/skills`, `.opencode/skills`, `.cursor/skills`), imports existing skills into `projects/<name>/skills/` in your sync repo, and projects them back into the workspace as copies.',
        'Project skills sync both ways: one-sided local edits are harvested back into the repo on the next `agear sync`, new local skill folders are adopted automatically, and conflicting edits pause with a clear diff. Per-project skill subdirectories can be customized with `agear project targets`.',
      ],
    },
    {
      id: 'pipeline',
      title: 'Guard rails when sync needs your decision',
      visual: 'syncPipeline',
      paragraphs: [
        'New skills in managed directories are adopted automatically, upstream updates skip locally edited skills, and deleted skills never silently resurrect.',
        'Whenever a merge conflict, a local deletion, or a locally modified upstream skill needs judgment, Agear stops with a clear diff and a semantic exit code instead of guessing.',
      ],
    },
    {
      id: 'commands',
      title: 'What runs behind each command',
      visual: 'commandFlow',
      paragraphs: [
        'Every command maps to a small, predictable set of file operations. Here is what actually happens behind the ones you will use most—and all of them accept `-j` for versioned JSON.',
      ],
    },
    {
      id: 'agents',
      title: 'A strict JSON contract for AI agents',
      film: 'agents',
      paragraphs: [
        'When an AI agent calls Agear, core commands return versioned `-j` JSON (`schema_version: 1`) with semantic exit codes and never block on terminal prompts.',
        '`agear env check --skill db-report -j` reports missing variable names (`DB_USER`, `DB_PASSWORD`) and the exact setup command without ever returning secret values.',
      ],
    },
  ],
  faq: {
    heading: 'FAQ',
    items: [
      {
        q: 'Why Git instead of a cloud sync service or background daemon?',
        a: 'Your agent setup should stay yours. Git gives you full history, diffs, branches, and offline access on any private or self-hosted remote—no account signup, no third-party server uptime, and no background process mutating files behind your back.',
      },
      {
        q: 'Which AI tools are supported?',
        a: 'Out of the box: Claude Code, Codex, Cursor, OpenCode, OMP, Pi, DSH-TUI, and OpenClaw—plus custom paths. Configure your tools once and Agear derives global skill directories, project subdirectories, and extension hosts automatically.',
      },
      {
        q: 'Is runtime env injection a security sandbox?',
        a: 'No—and we state that boundary plainly. Scoped injection shrinks accidental exposure (Git leaks, logs, shell history, unrelated child processes), but it is not a privilege sandbox against an agent that can already execute arbitrary shell commands. Use containers or OS sandboxing for execution isolation.',
      },
      {
        q: 'Can I keep a scratch skill on one machine only?',
        a: 'Yes. Add it to the machine-local ignore list (`agear ignore <id>`). Ignore rules stay on that machine, never enter Git, and stay quiet in status checks.',
      },
    ],
  },
  closing: {
    heading: 'Keep your agent setup yours.',
    sub: 'Open-source, zero runtime dependencies, backed by your own Git repository. Set it up once, use it everywhere.',
    links: [
      { label: 'Docs', description: 'Human workflows & Agent JSON contract', href: '/docs' },
      { label: 'GitHub', description: 'Browse source or open a PR', href: GITHUB_URL, external: true },
      { label: 'Issues', description: 'Report bugs or request tool targets', href: ISSUES_URL, external: true },
    ],
    footer: ['agear.cc', 'MIT License', 'Node.js >= 20 & Git', 'Zero dependencies', FOOTER_COPYRIGHT],
  },
};

const ZH: HomeCopy = {
  hero: {
    h1Line1: '一份 Git 仓库，',
    h1Line2Before: '管好你所有的 ',
    h1Line2Strong: 'Agent 配置与凭证',
    h1Line2After: '。',
    subtitle:
      '跨机器同步 Skills、扩展和项目配置，为每个 Skill 独立管理所需密钥，并自动链接到 Claude Code、Codex、Cursor、Pi 等本机工具。',
    installNoteBefore: '免安装直接体验：',
    installNoteAfter: ' · 需要 Node.js >= 20 与 Git · 零外部依赖',
    arch: `你的 Git 仓库（skills / extensions / projects）
       │
       ├── Mac · Linux · Windows
       ▼
Claude Code · Codex · Cursor · OpenCode · OMP · Pi · DSH-TUI · OpenClaw`,
  },
  useCases: {
    heading: '什么时候适合用 Agear',
    items: [
      '同时使用多个 AI 编码 Agent，希望共享同一套 Skills 与扩展。',
      '在多台机器之间切换，希望配置放在自己的 Git 仓库里。',
      '已经在 `~/.agents/skills` 或 `~/.claude/skills` 积累技能，希望有版本记录、上游更新与安全同步。',
      '技能需要 API Key 或 Token，但不想把密钥写进 Git。',
      '希望 AI Agent 也能安全地检查、排障并同步你的配置。',
    ],
    note: '如果只在单台机器上使用单个 Agent，只维护少量固定技能，手动软链接可能就够了。',
  },
  sections: [
    {
      id: 'credentials',
      title: '每个 Skill 独立隔离凭证，密码永不进 Git',
      visual: 'secretsDemo',
      paragraphs: [
        '每个 Skill 只在 `env-profiles.json` 里声明变量名，放心提交并随仓库同步；真实值只存在本机 `~/.config/agear/secrets.env`（`0600`），与 GitHub 物理隔离。误放 `.env` 或明文密码时，提交前会被直接拦下（`exit 3`）。',
        '运行 `agear run --skill db-report -- ./query.sh` 时，只给这个子进程注入 `DB_USER` 和 `DB_PASSWORD`；`ssh-health` 只拿到 `SSH_HOST` 和 `SSH_PASSWORD`，彼此互不可见。换到 Mac Studio 等新电脑时，Agear 会列出缺失的变量名，执行一次 `agear env setup` 即可补齐。',
      ],
    },
    {
      id: 'sync',
      title: '先扫描再同步，一条链路直推 GitHub',
      visual: 'syncDemo',
      paragraphs: [
        '一条 `agear sync` 串联整条流程：纳入新技能、回采项目改动、提交前逐项做敏感扫描、本地提交并与远端 `diff3` 合并，然后直推顶部 GitHub。你可以直接切换三种场景，看清正常同步、拦下 `.env` 密钥和合并冲突各自怎么走。',
        '推送完成后本机终端立刻返回 `exit 0`，不用等待其他电脑同步。下次切到 Mac Studio 时，再沿着虚线按需执行一次 `agear sync` 对齐全部工具。',
      ],
    },
    {
      id: 'resolve',
      title: '合并冲突不离终端，在 TUI 里逐块解决',
      visual: 'tuiConflictDemo',
      paragraphs: [
        '两台电脑改到同一处时，`agear sync` 会停在 `MERGE_HEAD`，直接打开极简键盘交互的嵌套冲突解决器。进入冲突文件逐块对比 Local 和 Remote，按 `[1]` / `[2]` / `[3]` 选择或用 `[e]` 行内编辑；保存前自动检查冲突标记与明文密钥，暂存后自动返回文件列表。',
        '直接点击下面终端里的任意行，或聚焦终端后用 `↑/↓`、`Enter`、`1`/`2`/`3`/`e` 和 `Esc` 操作；也可以点「从主面板完整演练」，从主面板一路走到提交并推送。',
      ],
    },
    {
      id: 'machines',
      title: '所有机器和工具，共用同一份配置',
      visual: 'repoMap',
      paragraphs: [
        '指定一个归你所有的 Git 仓库，`agear init` 会识别本机安装的编码 Agent，把共享 Skills、各工具扩展和绑定项目链接到对应目录。',
        '换一台电脑，或在 Claude Code、Codex、Cursor、OpenCode、OMP、Pi、DSH-TUI、OpenClaw 之间切换，都不用重新拼装配置——不依赖任何云服务，只有你自己的 diff、commit 和分支。',
      ],
    },
    {
      id: 'projects',
      title: '项目级 Skill，跟随仓库双向管理',
      visual: 'projectMap',
      paragraphs: [
        '用 `agear project add .` 绑定本地项目。Agear 会自动识别项目里的技能目录（`.agents/skills`、`.claude/skills`、`.opencode/skills`、`.cursor/skills`），把已有技能导入同步仓库的 `projects/<name>/skills/`，再以副本投影回项目工作区。',
        '项目技能双向同步：下次 `agear sync` 会把单侧的本地修改回采回仓库，本地新增的技能文件夹自动纳入，冲突修改会暂停并展示清晰 diff；项目内技能子目录可用 `agear project targets` 自定义。',
      ],
    },
    {
      id: 'pipeline',
      title: '需要决定时，sync 会停下来等你确认',
      visual: 'syncPipeline',
      paragraphs: [
        '受管目录中的新技能会自动纳入，上游更新会跳过你改过的版本，删掉的技能不会静默复活。',
        '遇到合并冲突、本地删除或上游技能有本地修改时，它不会擅自猜答案，而是停在清晰的 diff 和退出码上等你决定。',
      ],
    },
    {
      id: 'commands',
      title: '每个命令背后实际执行什么',
      visual: 'commandFlow',
      paragraphs: [
        '每个命令背后都对应一组确定、可预期的文件操作。下面是你最常用命令实际执行的事情；它们都支持 `-j` 输出带版本的结构化 JSON。',
      ],
    },
    {
      id: 'agents',
      title: '交给 Agent 调用的结构化协议',
      film: 'agents',
      paragraphs: [
        '交给 AI Agent 调用时，核心命令返回带版本的 `-j` JSON（`schema_version: 1`）与语义化退出码，永不卡在终端确认提示上。',
        '`agear env check --skill db-report -j` 只报告缺失的变量名（`DB_USER`、`DB_PASSWORD`）和录入命令，绝不回显密钥值。',
      ],
    },
  ],
  faq: {
    heading: '常见问题（FAQ）',
    items: [
      {
        q: '为什么用 Git，而不是云同步或后台常驻进程？',
        a: '你的 Agent 配置本来就该完全归你所有。Git 自带版本历史、diff、分支和离线能力，兼容任何私有仓库或自托管服务——不需要注册账号，不依赖第三方服务器，也没有后台进程偷偷修改你的文件。',
      },
      {
        q: '目前支持哪些 AI 工具？',
        a: '开箱支持 Claude Code、Codex、Cursor、OpenCode、OMP、Pi、DSH-TUI 和 OpenClaw，也支持自定义目录。配置一次你常用的工具，全局目录、项目子目录和扩展路径都会自动推导。',
      },
      {
        q: '按需注入环境变量算安全沙箱吗？',
        a: '不算——我们把边界说清楚。按 profile 注入能显著收窄意外泄露面（防入库、防日志和 Shell 历史泄露、避免暴露给无关子进程），但它不是针对可执行任意命令的 Agent 的权限隔离沙箱；执行隔离仍应交给容器或系统沙箱。',
      },
      {
        q: '有某个临时 skill 只想留在当前机器，不想同步怎么办？',
        a: '加入本机忽略列表即可（`agear ignore <id>`）。忽略规则只存在当前机器的本地配置里，永不进 Git，状态检查也不会再反复提示。',
      },
    ],
  },
  closing: {
    heading: '把你的 Agent 配置收回自己手里',
    sub: '开源、零外部依赖，只基于你自己的 Git 仓库。配好一次，换哪台机器都能直接开工。',
    links: [
      { label: '文档', description: '人工操作指南与 Agent JSON 契约', href: '/zh/docs' },
      { label: 'GitHub', description: '浏览源码或提交 PR', href: GITHUB_URL, external: true },
      { label: 'Issues', description: '反馈 Bug 或提出新工具适配', href: ISSUES_URL, external: true },
    ],
    footer: ['agear.cc', 'MIT License', 'Node.js >= 20 & Git', '零外部依赖', FOOTER_COPYRIGHT],
  },
};

export const HOME_COPY: Record<'en' | 'zh', HomeCopy> = { en: EN, zh: ZH };
export { INSTALL_CMD_PRIMARY, TUI_CMD };
