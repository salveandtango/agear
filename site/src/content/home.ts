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
  visual?: 'repoMap' | 'projectMap' | 'syncPipeline' | 'commandFlow';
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
       ├── Mac · Linux · Any Machine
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
      title: 'Per-skill credentials, handled end to end',
      film: 'credentials',
      paragraphs: [
        'Each skill declares the environment variables it needs—names only, safe to commit. Before anything is committed, adopted, or merged, Agear scans for `.env` files, raw tokens, and private keys and blocks the sync.',
        'Real values stay in a local `0600` file on each machine, never in Git. `agear run --skill deploy -- ./deploy-check.sh` injects only the variables that skill declared, and only into that child process; your script just reads standard environment variables.',
      ],
    },
    {
      id: 'machines',
      title: 'One setup across every machine and tool',
      film: 'machines',
      visual: 'repoMap',
      paragraphs: [
        'Point Agear at a Git repo you own. `agear init` detects the coding agents installed on the machine and links shared skills, extensions, and bound projects into each tool’s directory.',
        'Set up a second laptop, or switch between Claude Code, Codex, Cursor, OpenCode, OMP, Pi, DSH-TUI, and OpenClaw without rebuilding anything—no cloud backend, just diffs, commits, and branches.',
      ],
    },
    {
      id: 'projects',
      title: 'Project-level skills, bound to the repo',
      film: 'projects',
      visual: 'projectMap',
      paragraphs: [
        'Bind a local repository with `agear project add .`. Agear detects its skill directories (`.agents/skills`, `.claude/skills`, `.opencode/skills`, `.cursor/skills`), imports existing skills into `projects/<name>/skills/` in your sync repo, and projects them back into the workspace as copies.',
        'Project skills sync both ways: one-sided local edits are harvested back into the repo on the next `agear sync`, new local skill folders are adopted automatically, and conflicting edits pause with a clear diff. Per-project skill subdirectories can be customized with `agear project targets`.',
      ],
    },
    {
      id: 'sync',
      title: 'Diff-first sync that respects your edits and deletes',
      film: 'sync',
      visual: 'syncPipeline',
      paragraphs: [
        'New skills in managed directories are adopted automatically, upstream updates skip locally edited skills, and deleted skills never silently resurrect. Conflicts and local deletions pause with a clear diff.',
        'In the TUI, selecting sync shows an immediate loading state and then one complete preview with the code diff. Press Enter once to commit, merge, push, and apply; press Esc to cancel without side effects.',
        'Under the hood, `agear sync` runs one pipeline: adopt new skills → harvest project edits → secret scan → commit → fetch and merge → push → apply. If a merge conflict, a local deletion, or a locally modified upstream skill needs a decision, it stops with a clear diff and an exit code instead of guessing.',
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
      title: 'An interactive TUI for you, a strict JSON contract for agents',
      film: 'agents',
      paragraphs: [
        'Use the interactive dashboard at the keyboard: two-step setup on a fresh machine, searchable browsing, and preview-before-confirm for every mutating action.',
        'When an AI agent calls Agear, core commands return versioned `-j` JSON (`schema_version: 1`) with semantic exit codes and never block on terminal prompts. `agear env check --skill deploy -j` reports missing variable names without ever returning their values.',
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
       ├── Mac · Linux · 多台机器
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
      title: '每个 Skill 独立的凭证管理',
      film: 'credentials',
      paragraphs: [
        '每个 Skill 只声明自己需要哪些环境变量名——仓库里只有名字，可以放心提交。在提交、自动纳入和解决冲突前，Agear 会自动扫描并拦截 `.env`、明文 Token 与私钥。',
        '真实值只保存在每台机器本地的 `0600` 文件里，永不进 Git。运行 `agear run --skill deploy -- ./deploy-check.sh` 时，只把该 Skill 声明的变量注入这一次子进程；脚本照常读标准环境变量即可。',
      ],
    },
    {
      id: 'machines',
      title: '所有机器和工具，共用同一份配置',
      film: 'machines',
      visual: 'repoMap',
      paragraphs: [
        '指定一个归你所有的 Git 仓库，`agear init` 会识别本机安装的编码 Agent，把共享 Skills、各工具扩展和绑定项目链接到对应目录。',
        '换一台电脑，或在 Claude Code、Codex、Cursor、OpenCode、OMP、Pi、DSH-TUI、OpenClaw 之间切换，都不用重新拼装配置——不依赖任何云服务，只有你自己的 diff、commit 和分支。',
      ],
    },
    {
      id: 'projects',
      title: '项目级 Skill，跟随仓库双向管理',
      film: 'projects',
      visual: 'projectMap',
      paragraphs: [
        '用 `agear project add .` 绑定本地项目。Agear 会自动识别项目里的技能目录（`.agents/skills`、`.claude/skills`、`.opencode/skills`、`.cursor/skills`），把已有技能导入同步仓库的 `projects/<name>/skills/`，再以副本投影回项目工作区。',
        '项目技能双向同步：下次 `agear sync` 会把单侧的本地修改回采回仓库，本地新增的技能文件夹自动纳入，冲突修改会暂停并展示清晰 diff；项目内技能子目录可用 `agear project targets` 自定义。',
      ],
    },
    {
      id: 'sync',
      title: '改动和删除，先看清 Diff 再同步',
      film: 'sync',
      visual: 'syncPipeline',
      paragraphs: [
        '受管目录中的新技能会自动纳入，上游更新会跳过你改过的版本，删掉的技能不会静默复活；跨机器冲突和本地删除会暂停并展示清晰 diff。',
        '在交互面板里选中 sync，会立刻出现 Loading，随后只展示一次包含完整 code diff 的预览：按 Enter 一次即提交、合并、推送并在本机应用；按 Esc 取消且无副作用。',
        '`agear sync` 背后只有一条流水线：自动纳入新技能 → 回采项目改动 → 密钥扫描 → 提交 → 拉取合并 → 推送 → 应用到本机。遇到合并冲突、本地删除或上游技能有本地修改时，它不会擅自决定，而是停在清晰的 diff 和退出码上等你确认。',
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
      title: '人用交互面板，Agent 用结构化协议',
      film: 'agents',
      paragraphs: [
        '自己操作时用交互式 TUI：新机器两步引导、可搜索浏览、所有写操作先预览再确认。',
        '交给 AI Agent 调用时，核心命令返回带版本的 `-j` JSON（`schema_version: 1`）与语义化退出码，且永不阻塞在终端提示上；`agear env check --skill deploy -j` 只报告缺失的变量名，绝不回显密钥值。',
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
