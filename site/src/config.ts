/**
 * Single source of truth for site-wide placeholders and SEO metadata.
 * Before release, review every value below against the checklist in site/README.md.
 */

export const SITE_URL = 'https://agear.cc';

// Release placeholders (see site/README.md "Pre-release checklist").
export const INSTALL_CMD_PRIMARY = 'npm install -g @salveandtango/agear';
export const INSTALL_CMD_ALT = 'npx @salveandtango/agear';
export const TUI_CMD = 'agear';
export const INIT_CMD = 'agear init <owner/repo>';
export const SYNC_CMD = 'agear sync';
export const STATUS_CMD = 'agear status';
export const RUN_CMD = 'agear run --skill <id> -- <cmd>';
export const GITHUB_URL = 'https://github.com/salveandtango/agear';
export const ISSUES_URL = 'https://github.com/salveandtango/agear/issues';
export const FOOTER_COPYRIGHT = 'salveandtango & Contributors';

export const PLACEHOLDERS: Record<string, string> = {
  INSTALL_CMD_PRIMARY,
  INSTALL_CMD_ALT,
  TUI_CMD,
  INIT_CMD,
  SYNC_CMD,
  STATUS_CMD,
  RUN_CMD,
  GITHUB_URL,
  ISSUES_URL,
  FOOTER_COPYRIGHT,
};

export const RECORDINGS_BASE = '/recordings';
export const OG_IMAGE = '/og-image.png';
export const FAVICON = '/favicon.svg';

export type Locale = 'en' | 'zh';
export type RouteKey = 'home' | 'docs';

export interface RouteMeta {
  /** Canonical path (matches the route table in the copy deck). */
  path: string;
  /** Same page in the other language. */
  altPath: string;
  lang: string;
  altLang: string;
  title: string;
  description: string;
}

export const SEO: Record<RouteKey, Record<Locale, RouteMeta>> = {
  home: {
    en: {
      path: '/',
      altPath: '/zh/',
      lang: 'en',
      altLang: 'zh-CN',
      title: 'Agear — One Git repo for your agent skills, extensions, and credentials',
      description:
        'Sync AI agent skills, extensions, and project configs across machines through a single Git repo—with per-skill credential handling for Claude Code, Codex, Cursor, OpenCode, OMP, Pi, DSH-TUI, and OpenClaw.',
    },
    zh: {
      path: '/zh/',
      altPath: '/',
      lang: 'zh-CN',
      altLang: 'en',
      title: 'Agear — 一份 Git 仓库，管好你所有的 Agent 配置与凭证',
      description:
        '用一个 Git 仓库跨机器同步 AI Agent 的 Skills、扩展与项目配置，为每个 Skill 独立管理所需密钥，自动链接到 Claude Code、Codex、Cursor、OpenCode、OMP、Pi、DSH-TUI 与 OpenClaw。',
    },
  },
  docs: {
    en: {
      path: '/docs',
      altPath: '/zh/docs',
      lang: 'en',
      altLang: 'zh-CN',
      title: 'Docs — Agear',
      description:
        'Complete Agear guide for humans (interactive TUI, CLI, local secrets) and AI agents (companion skill, versioned JSON, semantic exit codes).',
    },
    zh: {
      path: '/zh/docs',
      altPath: '/docs',
      lang: 'zh-CN',
      altLang: 'en',
      title: '文档 — Agear',
      description:
        'Agear 完整使用文档：涵盖人工操作（交互式 TUI、CLI 速查、本地密钥管理）与 Agent 支持（内置 skill、结构化 JSON 与语义化退出码）。',
    },
  },
};

export const NAV_LABELS: Record<Locale, { docs: string; switchTo: string; contents: string; skip: string; copy: string; copied: string; copyFailed: string }> = {
  en: {
    docs: 'Docs',
    switchTo: '中文',
    contents: 'Contents',
    skip: 'Skip to content',
    copy: 'Copy',
    copied: 'Copied',
    copyFailed: 'Copy failed',
  },
  zh: {
    docs: '文档',
    switchTo: 'EN',
    contents: '目录',
    skip: '跳到正文',
    copy: '复制',
    copied: '已复制',
    copyFailed: '复制失败',
  },
};

export const DOCS_H1: Record<Locale, string> = {
  en: 'Docs',
  zh: '文档',
};

export const ARCH_LABEL: Record<Locale, string> = {
  en: '10-Second Architecture Diagram',
  zh: '10 秒架构图',
};

export const DEMO_UI_LABELS: Record<Locale, { preview: string; replay: string; play: string; pending: string }> = {
  en: {
    preview: 'Illustrated preview',
    pending: 'Recording pending',
    replay: 'Replay',
    play: 'Play demo',
  },
  zh: {
    preview: '示意预览',
    pending: '演示待录制',
    replay: '重播',
    play: '播放演示',
  },
};
