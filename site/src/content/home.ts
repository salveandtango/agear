import {
  INSTALL_CMD_PRIMARY,
  INIT_CMD,
  TUI_CMD,
  RUN_CMD,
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
  number: string;
  separator: string;
  title: string;
  paragraphs: string[];
  command?: string;
  demo?: DemoCopy;
  diff?: string[];
  comparison?: ComparisonCopy;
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
    h1Line1: 'Many agents. Many machines.',
    h1Line2Before: 'One setup, always ',
    h1Line2Strong: 'yours',
    h1Line2After: '.',
    subtitle:
      'Agear syncs your AI agent skills, extensions, and project configs through a single Git repo—and links them cleanly to every tool.',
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
      id: 'connect',
      number: '01',
      separator: '|',
      title: 'One command to connect every machine and tool',
      paragraphs: [
        "Point Agear at a Git repo you control. It detects the AI tools installed on your machine, links shared skills and extensions into each tool's directory, and keeps bound project configs in sync.",
        'Bring up a second laptop or switch between Claude Code, Codex, Cursor, OpenCode, OMP, Pi, DSH-TUI, and OpenClaw without rebuilding your setup. No cloud backend, no proprietary format—just diffs, commits, and branches in your own repo.',
      ],
      command: INIT_CMD,
      demo: {
        slug: 'demo-01-init',
        label: 'Demo 01',
        caption:
          'Initialize on a fresh machine—detect tools, pull your repo, and link every directory in one pass.',
        placeholder: [
          { text: '$ agear init demo/agent-gear', tone: 'strong' },
          { text: 'Detected tools: Claude Code, Codex, Cursor, Pi' },
          { text: 'Cloning demo/agent-gear ...', tone: 'dim' },
          { text: 'Linked 14 skills · 2 extensions', tone: 'ok' },
          { text: '$ agear status', tone: 'strong' },
          { text: 'main · up to date · clean', tone: 'ok' },
        ],
      },
    },
    {
      id: 'sync',
      number: '02',
      separator: '|',
      title: 'Daily sync: auto-adds new skills, confirms every edit and delete',
      paragraphs: [
        'Agear only watches directories you manage—it never scans your whole disk. Drop in a community skill or let an agent write one on the fly, and the next sync adds it to your repo automatically. Upstream updates skip your local edits instead of overwriting them.',
        'When two machines collide or you delete a skill locally, Agear pauses with a clear diff and asks before acting. Deleted skills never silently resurrect.',
      ],
      command: TUI_CMD,
      demo: {
        slug: 'demo-02-sync-tui',
        label: 'Demo 02',
        caption:
          'Open the TUI, press Enter on sync, inspect one clear diff preview, and confirm.',
        placeholder: [
          { text: '$ agear', tone: 'strong' },
          { text: 'agear · main (up to date) · 14 skills · 3 projects' },
          { text: '' },
          { text: '  › Sync now             (1 new skill to add)' },
          { text: '    Browse skills & extensions' },
          { text: '    Manage bound projects' },
          { text: '' },
          { text: '  sync preview: 2 changes (1 adopt, 1 modify)', tone: 'dim' },
          { text: '  Press Enter to confirm · Esc to cancel', tone: 'dim' },
        ],
      },
      diff: [
        'Sync preview (2 changes)',
        '  + adopt   skills/code-review        (~/.agents/skills/code-review → repo)',
        '  ~ modify  skills/deploy/SKILL.md    (+3 -1 lines)',
        '',
        '--- a/skills/deploy/SKILL.md',
        '+++ b/skills/deploy/SKILL.md',
        '@@ -12,2 +12,4 @@',
        '-Run checks before shipping.',
        '+Run `npm test` and verify build output before shipping.',
        '+Never push directly to main without review.',
        '',
        'Press Enter to sync · Esc to cancel',
      ],
    },
    {
      id: 'secrets',
      number: '03',
      separator: '|',
      title: 'Secrets stay local. Credentials never hit Git.',
      paragraphs: [
        'Every sync, adoption, and conflict resolution runs a built-in secret scan first—blocking plaintext tokens, `.env` files, private keys, and credential files before anything is committed.',
        'Real secret values live only in a local `0600` file on each machine. Skill scripts read ordinary environment variables with zero Agear coupling, and runtime injection passes only what the skill declares.',
      ],
      command: RUN_CMD,
      demo: {
        slug: 'demo-03-secret-guard',
        label: 'Demo 03',
        caption:
          'Accidental .env or API key blocked before commit (exit 3), refactored to a declared env profile, and synced cleanly.',
        placeholder: [
          { text: '$ agear sync', tone: 'strong' },
          { text: '! SECRET_DETECTED (exit 3)', tone: 'err' },
          { text: '  skills/demo/.env  — sensitive filename', tone: 'err' },
          { text: '  blocked before commit', tone: 'dim' },
          { text: '' },
          { text: '$ rm skills/demo/.env', tone: 'strong' },
          { text: '$ agear env add demo API_TOKEN', tone: 'strong' },
          { text: '$ agear sync', tone: 'strong' },
          { text: 'main · up to date · clean', tone: 'ok' },
        ],
      },
    },
    {
      id: 'humans-and-agents',
      number: '04',
      separator: '|',
      title: 'Built for humans and AI agents',
      paragraphs: [
        "Use the interactive TUI when you're at the keyboard—guided setup, searchable browsing, and preview-before-confirm on every change. When an AI agent runs Agear for you, every core command returns versioned JSON with semantic exit codes and never blocks on interactive prompts.",
      ],
      comparison: {
        leftTitle: 'For Humans (TUI & CLI)',
        rightTitle: 'For AI Agents (',
        rightTitleCode: '-j',
        rightTitleAfter: ' JSON + exit codes)',
        leftLines: [
          '$ agear',
          'agear · main (up to date) · 14 skills · 3 projects',
          '',
          '  › Sync now             (1 new skill to add)',
          '    Browse skills & extensions',
          '    Manage bound projects',
          '    Run doctor check',
        ],
        rightLines: [
          '$ agear status --no-fetch -j',
          '{',
          '  "schema_version": 1,',
          '  "ok": true,',
          '  "code": "OK",',
          '  "will_adopt": ["skills/release-check"],',
          '  "next_actions": ["Run `agear sync -j`"]',
          '}',
        ],
        ctaLabel: 'Read the Docs: For Humans & AI Agents →',
        ctaHref: '/docs',
      },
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
    h1Line1: '多台机器，多个 Agent。',
    h1Line2Before: '你的配置，只维护',
    h1Line2Strong: '一份',
    h1Line2After: '。',
    subtitle: 'Agear 用一个 Git 仓库跨机器同步 AI Agent 的 Skills、扩展与项目配置，自动链接到本机的每个工具。',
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
      id: 'connect',
      number: '01',
      separator: '｜',
      title: '一条命令，接入多台机器与所有工具',
      paragraphs: [
        '指定一个归你所有的 Git 仓库。Agear 会自动识别本机已安装的 AI 工具，把共享 Skills 和各工具扩展链接到位，并保持绑定项目的专属配置同步。',
        '换一台新电脑，或在 Claude Code、Codex、Cursor、OpenCode、OMP、Pi、DSH-TUI、OpenClaw 之间切换，都不用重新拼装配置。不依赖任何云服务，也没有专有格式——随时像普通代码一样看 diff、提交、切分支。',
      ],
      command: INIT_CMD,
      demo: {
        slug: 'demo-01-init',
        label: '演示 01',
        caption: '新机器一条命令完成工具识别、拉取仓库并链接全部目录。',
        placeholder: [
          { text: '$ agear init demo/agent-gear', tone: 'strong' },
          { text: '已识别工具：Claude Code、Codex、Cursor、Pi' },
          { text: '正在克隆 demo/agent-gear ...', tone: 'dim' },
          { text: '已链接 14 个技能 · 2 个扩展', tone: 'ok' },
          { text: '$ agear status', tone: 'strong' },
          { text: 'main · 已同步 · clean', tone: 'ok' },
        ],
      },
    },
    {
      id: 'sync',
      number: '02',
      separator: '｜',
      title: '日常同步：自动纳入新技能，改动与删除先看 diff 再确认',
      paragraphs: [
        'Agear 只关注你托管的目录，不扫描整块硬盘。新装进来的社区技能，或者 Agent 现场替你写好的技能，下次同步自动纳入仓库；更新上游技能时默认跳过你改过的版本，不静默覆盖。',
        '遇到跨机器冲突，或你在本地主动删掉了某个技能，Agear 会立即暂停并展示清晰 diff，等你确认再执行。本地删掉的技能不会在下次同步时被悄悄「复活」。',
      ],
      command: TUI_CMD,
      demo: {
        slug: 'demo-02-sync-tui',
        label: '演示 02',
        caption: '打开交互式面板，选中 sync，一次看清 code diff 后回车确认完成。',
        placeholder: [
          { text: '$ agear', tone: 'strong' },
          { text: 'agear · main（已同步）· 14 个技能 · 3 个项目' },
          { text: '' },
          { text: '  › 立即同步             （发现 1 个待纳入新技能）' },
          { text: '    浏览技能与扩展' },
          { text: '    管理绑定项目' },
          { text: '' },
          { text: '  同步预览：2 项变更（1 新增，1 修改）', tone: 'dim' },
          { text: '  按 Enter 确认同步 · 按 Esc 取消', tone: 'dim' },
        ],
      },
      diff: [
        '同步预览（2 项变更）',
        '  + 新增纳入  skills/code-review        (~/.agents/skills/code-review → repo)',
        '  ~ 文件修改  skills/deploy/SKILL.md    (+3 -1 行)',
        '',
        '--- a/skills/deploy/SKILL.md',
        '+++ b/skills/deploy/SKILL.md',
        '@@ -12,2 +12,4 @@',
        '-发布前运行检查。',
        '+发布前先执行 `npm test` 并核对构建产物。',
        '+未经评审不要直接推送到 main 分支。',
        '',
        '按 Enter 确认同步 · 按 Esc 取消',
      ],
    },
    {
      id: 'secrets',
      number: '03',
      separator: '｜',
      title: '密钥留在本地，敏感文件提交前自动拦截',
      paragraphs: [
        '每次同步、自动纳入和冲突解决前，都会先执行内置密钥扫描——命中明文 Token、`.env`、私钥或凭证文件直接拦截，不给误提交到远程仓库留机会。',
        '真实密钥只保存在每台机器本地的 `0600` 权限文件中，永不入库。技能脚本只需读取标准环境变量，零 Agear 耦合；运行时按需注入已声明的变量即可。',
      ],
      command: RUN_CMD,
      demo: {
        slug: 'demo-03-secret-guard',
        label: '演示 03',
        caption: '误放 .env 或明文密钥在提交前被标红拦截（exit 3），改用环境变量声明后安全同步通过。',
        placeholder: [
          { text: '$ agear sync', tone: 'strong' },
          { text: '! SECRET_DETECTED（exit 3）', tone: 'err' },
          { text: '  skills/demo/.env  — 命中敏感文件名', tone: 'err' },
          { text: '  已在提交前拦截', tone: 'dim' },
          { text: '' },
          { text: '$ rm skills/demo/.env', tone: 'strong' },
          { text: '$ agear env add demo API_TOKEN', tone: 'strong' },
          { text: '$ agear sync', tone: 'strong' },
          { text: 'main · 已同步 · clean', tone: 'ok' },
        ],
      },
    },
    {
      id: 'humans-and-agents',
      number: '04',
      separator: '｜',
      title: '既给人用，也给 Agent 用',
      paragraphs: [
        '自己操作时用交互式 TUI：两步引导初始化、全局搜索、所有修改操作先预览再确认。交给 AI Agent 调用时，所有核心命令都原生输出结构化 JSON 与语义化退出码，非交互环境绝不卡在终端提示上。',
      ],
      comparison: {
        leftTitle: '人工操作（TUI 与 CLI）',
        rightTitle: 'Agent 调用（',
        rightTitleCode: '-j',
        rightTitleAfter: ' JSON 与退出码）',
        leftLines: [
          '$ agear',
          'agear · main（已同步）· 14 个技能 · 3 个项目',
          '',
          '  › 立即同步             （发现 1 个待纳入新技能）',
          '    浏览技能与扩展',
          '    管理绑定项目',
          '    运行环境自检 doctor',
        ],
        rightLines: [
          '$ agear status --no-fetch -j',
          '{',
          '  "schema_version": 1,',
          '  "ok": true,',
          '  "code": "OK",',
          '  "will_adopt": ["skills/release-check"],',
          '  "next_actions": ["Run `agear sync -j`"]',
          '}',
        ],
        ctaLabel: '阅读完整文档：人工操作 & Agent 支持 →',
        ctaHref: '/zh/docs',
      },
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
export { INSTALL_CMD_PRIMARY };
