export type FilmStep =
  | { type: 'type'; prompt: string; text: string; speed?: number }
  | { type: 'line'; html: string }
  | { type: 'spin'; text: string; ms: number }
  | { type: 'pause'; ms: number }
  | { type: 'clear' };

export interface FilmScene {
  id: string;
  steps: FilmStep[];
}

export const FILMS: Record<string, FilmScene> = {
  credentials: {
    id: 'credentials',
    steps: [
      { type: 'type', prompt: '~/work $ ', text: 'agear sync', speed: 44 },
      { type: 'pause', ms: 160 },
      { type: 'spin', text: 'Scanning 2 changed file(s) for secrets…', ms: 640 },
      { type: 'line', html: '<span class="t-err">✗ agear: Sync blocked: found 2 potential secret(s):</span>' },
      { type: 'line', html: '  <span class="t-err">- skills/db-report/.env [sensitive-filename]</span>' },
      { type: 'line', html: '  <span class="t-err">- skills/db-report/.env:2 [password-assignment]</span>' },
      { type: 'line', html: '<span class="t-dim">  Declare key names and store values locally (never committed to Git):</span>' },
      { type: 'line', html: '<span class="t-dim">    agear env add db-report &lt;ENV_KEY&gt; &amp;&amp; agear env setup db-report</span>' },
      { type: 'pause', ms: 520 },
      { type: 'line', html: '' },
      { type: 'type', prompt: '~/work $ ', text: 'rm skills/db-report/.env && agear env add db-report DB_USER DB_PASSWORD', speed: 18 },
      { type: 'pause', ms: 140 },
      { type: 'line', html: '<span class="t-ok">✓ Declared env for db-report [global]: DB_USER, DB_PASSWORD</span>' },
      { type: 'line', html: '<span class="t-dim">  File: ~/.local/state/agear/repo/env-profiles.json</span>' },
      { type: 'pause', ms: 240 },
      { type: 'type', prompt: '~/work $ ', text: 'agear env setup db-report', speed: 28 },
      { type: 'pause', ms: 120 },
      { type: 'line', html: 'DB_USER [required, hidden]: <span class="t-dim">••••••••</span>' },
      { type: 'line', html: 'DB_PASSWORD [required, hidden]: <span class="t-dim">••••••••••••••••</span>' },
      { type: 'line', html: '<span class="t-ok">✓ Saved 2 variable(s) to ~/.config/agear/secrets.env (mode 0600, local-only)</span>' },
      { type: 'pause', ms: 280 },
      { type: 'type', prompt: '~/work $ ', text: 'agear env check --skill db-report', speed: 32 },
      { type: 'line', html: 'Status: <span class="t-ok">READY (2/2 required)</span>' },
      { type: 'line', html: '  DB_USER <span class="t-ok">present (secrets.env)</span> <span class="t-dim">[required]</span>' },
      { type: 'line', html: '  DB_PASSWORD <span class="t-ok">present (secrets.env)</span> <span class="t-dim">[required]</span>' },
      { type: 'pause', ms: 220 },
      { type: 'type', prompt: '~/work $ ', text: 'agear run --skill db-report -- ./query.sh', speed: 26 },
      { type: 'pause', ms: 140 },
      { type: 'line', html: '<span class="t-dim">query target: analytics-ro</span>' },
      { type: 'line', html: '<span class="t-ok">rows: 1,248 (0 secrets echoed)</span>' },
    ],
  },

  machines: {
    id: 'machines',
    steps: [
      { type: 'type', prompt: '~/work $ ', text: 'agear init demo/agent-gear', speed: 42 },
      { type: 'pause', ms: 160 },
      { type: 'spin', text: 'Cloning into ~/.local/state/agear/repo…', ms: 700 },
      { type: 'line', html: '<span class="t-ok">✓ Workspace cloned:</span> <span class="t-blue">~/.local/state/agear/repo</span>' },
      { type: 'line', html: '<span class="t-dim">  Branch: main · Remote (origin): https://github.com/demo/agent-gear</span>' },
      { type: 'pause', ms: 160 },
      { type: 'line', html: '<span class="t-ok">✓ Applied workspace projection:</span>' },
      { type: 'line', html: '  <span class="t-hl">skill/code-review</span>: link <span class="t-dim">(~/.claude/skills)</span>' },
      { type: 'line', html: '  <span class="t-hl">skill/db-report</span>: link <span class="t-dim">(~/.agents/skills)</span>' },
      { type: 'line', html: '  <span class="t-hl">extension/pi/status-bar</span>: link' },
      { type: 'line', html: '  <span class="t-hl">project/web-app/skills/api-guard</span>: copy' },
      { type: 'pause', ms: 280 },
      { type: 'line', html: '' },
      { type: 'type', prompt: '~/work $ ', text: 'agear status --no-fetch', speed: 38 },
      { type: 'pause', ms: 140 },
      { type: 'line', html: '<span class="t-dim">Workspace:</span> ~/.local/state/agear/repo' },
      { type: 'line', html: '<span class="t-dim">Branch:</span> main <span class="t-dim">· Remote (origin): demo/agent-gear</span>' },
      { type: 'line', html: '<span class="t-dim">Git sync:</span>' },
      { type: 'line', html: '  State: <span class="t-ok">up to date</span>' },
      { type: 'line', html: '<span class="t-dim">Local projection:</span>' },
      { type: 'line', html: '  Skills: <span class="t-ok">14 synced</span> <span class="t-dim">across 5 target dir(s)</span>' },
      { type: 'line', html: '  Extensions: <span class="t-ok">3 synced</span> <span class="t-dim">(pi, omp, codex)</span>' },
    ],
  },

  projects: {
    id: 'projects',
    steps: [
      { type: 'type', prompt: '~/code/my-app $ ', text: 'agear project add .', speed: 40 },
      { type: 'pause', ms: 140 },
      { type: 'line', html: '<span class="t-ok">✓ Configured project "my-app" → ~/code/my-app</span>' },
      { type: 'line', html: '<span class="t-dim">  Skill dirs: .agents/skills (custom)</span>' },
      { type: 'line', html: '<span class="t-ok">✓ Imported 1 skill(s) into repo/projects/my-app/skills:</span> api-guard' },
      { type: 'line', html: '<span class="t-ok">✓ Projected 1 managed project item(s) into ~/code/my-app.</span>' },
      { type: 'pause', ms: 420 },
      { type: 'line', html: '' },
      { type: 'line', html: '<span class="t-dim"># edit api-guard locally, or add a new skill folder in .agents/skills/</span>' },
      { type: 'type', prompt: '~/code/my-app $ ', text: 'agear sync', speed: 44 },
      { type: 'spin', text: 'Checking bound projects for local edits…', ms: 620 },
      { type: 'line', html: '<span class="t-ok">✓ Adopted 1 new skill(s):</span> project/my-app/release-check' },
      { type: 'line', html: '<span class="t-ok">✓ Harvested local project edits:</span> project/my-app/skill/api-guard' },
      { type: 'line', html: '<span class="t-ok">✓ Committed local changes:</span> project/my-app' },
      { type: 'line', html: '<span class="t-ok">✓ Pushed main to origin.</span>' },
      { type: 'line', html: '<span class="t-ok">✓ Applied workspace projection:</span>' },
      { type: 'line', html: '  project/my-app/skill/release-check: copy' },
    ],
  },

  sync: {
    id: 'sync',
    steps: [
      { type: 'type', prompt: '~/work $ ', text: 'agear', speed: 60 },
      { type: 'pause', ms: 180 },
      { type: 'clear' },
      { type: 'line', html: '  <span class="t-blue">agear 0.1.0</span> <span class="t-dim">· main · 14 skills · 2 projects</span>' },
      { type: 'line', html: '' },
      { type: 'line', html: '  <span class="t-hl">› Sync local changes</span>  <span class="t-warn">1 local · 1 new</span>' },
      { type: 'line', html: '    <span class="t-dim">Browse</span>  <span class="t-dim">14 skills</span>' },
      { type: 'line', html: '    <span class="t-dim">Projects</span>' },
      { type: 'line', html: '    <span class="t-dim">Settings</span>' },
      { type: 'line', html: '' },
      { type: 'line', html: '  <span class="t-dim">↑/↓ Move · Enter Select · Esc Exit</span>' },
      { type: 'pause', ms: 580 },
      { type: 'clear' },
      { type: 'line', html: '<span class="t-blue">Sync In Progress</span>' },
      { type: 'spin', text: 'Loading sync preview…', ms: 850 },
      { type: 'clear' },
      { type: 'line', html: '<span class="t-warn">Confirm Sync — Preview</span> <span class="t-dim">(2 changes)</span>' },
      { type: 'line', html: '  <span class="t-ok">+ adopt</span>   skills/code-review' },
      { type: 'line', html: '  <span class="t-blue">~ modify</span>  skills/db-report/SKILL.md <span class="t-dim">(+2 -1)</span>' },
      { type: 'line', html: '' },
      { type: 'line', html: '<span class="t-del">- timeout: 10s</span>' },
      { type: 'line', html: '<span class="t-add">+ timeout: 15s</span>' },
      { type: 'line', html: '<span class="t-add">+ mode: read-only</span>' },
      { type: 'line', html: '' },
      { type: 'line', html: '<span class="t-dim">Enter Confirm · ↑/↓ Switch · Esc Cancel</span>' },
      { type: 'pause', ms: 900 },
      { type: 'clear' },
      { type: 'line', html: '<span class="t-blue">Sync In Progress</span>' },
      { type: 'spin', text: 'Pushing main to origin…', ms: 700 },
      { type: 'clear' },
      { type: 'line', html: '<span class="t-ok">Sync Complete</span>' },
      { type: 'line', html: '<span class="t-ok">✓</span> Adopted 1 new skill(s): code-review' },
      { type: 'line', html: '<span class="t-ok">✓</span> Committed local changes: skill/db-report' },
      { type: 'line', html: '<span class="t-ok">✓</span> Pushed main to origin.' },
      { type: 'line', html: '<span class="t-ok">✓</span> Applied workspace projection:' },
      { type: 'line', html: '    skill/code-review: link' },
    ],
  },

  agents: {
    id: 'agents',
    steps: [
      { type: 'type', prompt: '~/work $ ', text: 'agear env check --skill db-report -j', speed: 36 },
      { type: 'pause', ms: 140 },
      { type: 'line', html: '{' },
      { type: 'line', html: '  <span class="t-purple">"schema_version"</span>: <span class="t-warn">1</span>,' },
      { type: 'line', html: '  <span class="t-purple">"ok"</span>: <span class="t-err">false</span>,' },
      { type: 'line', html: '  <span class="t-purple">"code"</span>: <span class="t-warn">"ENV_MISSING"</span>,' },
      { type: 'line', html: '  <span class="t-purple">"profile"</span>: <span class="t-blue">"db-report"</span>,' },
      { type: 'line', html: '  <span class="t-purple">"ready"</span>: <span class="t-err">false</span>,' },
      { type: 'line', html: '  <span class="t-purple">"missingRequired"</span>: [<span class="t-blue">"DB_USER"</span>, <span class="t-blue">"DB_PASSWORD"</span>],' },
      { type: 'line', html: '  <span class="t-purple">"setupCommand"</span>: <span class="t-blue">"agear env setup db-report"</span>,' },
      { type: 'line', html: '  <span class="t-dim">…</span>' },
      { type: 'line', html: '}' },
      { type: 'pause', ms: 620 },
      { type: 'line', html: '' },
      { type: 'type', prompt: '~/work $ ', text: 'agear status --no-fetch -j', speed: 40 },
      { type: 'pause', ms: 140 },
      { type: 'line', html: '{' },
      { type: 'line', html: '  <span class="t-purple">"schema_version"</span>: <span class="t-warn">1</span>,' },
      { type: 'line', html: '  <span class="t-purple">"ok"</span>: <span class="t-ok">true</span>,' },
      { type: 'line', html: '  <span class="t-purple">"code"</span>: <span class="t-ok">"OK"</span>,' },
      { type: 'line', html: '  <span class="t-purple">"branch"</span>: <span class="t-blue">"main"</span>,' },
      { type: 'line', html: '  <span class="t-purple">"will_adopt"</span>: [<span class="t-blue">"skills/code-review"</span>],' },
      { type: 'line', html: '  <span class="t-purple">"missingEnvProfiles"</span>: [],' },
      { type: 'line', html: '  <span class="t-dim">…</span>' },
      { type: 'line', html: '}' },
    ],
  },
};

export interface SecretsDemoCopy {
  tablistAria: string;
  modes: { db: string; ssh: string; block: string };
  overview: string;
  replay: string;
  stageAria: string;
  hudInitialTitle: string;
  hudInitialSub: string;
  labels: { decl: string; db: string; ssh: string; newMac: string };
  barrier: string;
  nodes: {
    ghTitle: string;
    ghSub: string;
    ghPillWaiting: string;
    ghPillNamesOnly: string;
    ghPillUntouched: string;
    ghBlockKeys: string;
    newMacTitle: string;
    newMacSub: string;
    newMacMissing: string;
    newMacHint: (skill: string) => string;
    termTitle: string;
    termSub: string;
    vaultTitle: string;
    vaultSub: string;
    vaultPending: string;
    vaultLocked: string;
    vaultUnset: string;
    dbTitle: string;
    dbSub: string;
    dbWaiting: string;
    dbHiddenShort: string;
    dbHiddenFull: string;
    dbOut: string;
    sshTitle: string;
    sshSub: string;
    sshWaiting: string;
    sshHiddenShort: string;
    sshHiddenFull: string;
    sshOut: string;
    injectedSuffix: string;
  };
  beatsNormal: [string, string, string, string, string];
  beatsBlock: [string, string, string, string, string];
  hud: {
    blockStartTitle: string;
    blockStartSub: string;
    blockHitTitle: string;
    blockHitSub: string;
    declareTitle: string;
    declareSub: string;
    vaultTitle: string;
    vaultSub: string;
    checkTitle: string;
    checkSub: string;
    isolateTitle: (skill: string) => string;
    isolateSub: string;
    overviewTitle: string;
    overviewSub: string;
  };
  captions: {
    blockStart: string;
    blockHit: string;
    blockOverview: string;
    blockFix: string;
    blockInstant: string;
    declareStep: (skill: string, kList: string) => string;
    declareInstant: (skill: string) => string;
    vaultStep: string;
    vaultInstant: string;
    checkStep: string;
    checkInstant: string;
    isolateDb: string;
    isolateSsh: string;
    overview: string;
  };
}

export const SECRETS_DEMO_COPY: Record<'en' | 'zh', SecretsDemoCopy> = {
  en: {
    tablistAria: 'Credential isolation scenarios',
    modes: {
      db: 'db-report isolation',
      ssh: 'ssh-health isolation',
      block: 'Accidental .env block',
    },
    overview: 'Overview',
    replay: 'Replay',
    stageAria: 'Interactive diagram showing per-skill credential isolation',
    hudInitialTitle: 'Declare key names',
    hudInitialSub: 'agear env add',
    labels: {
      decl: 'Key names only',
      db: 'DB_* only',
      ssh: 'SSH_* only',
      newMac: 'Pull key names',
    },
    barrier: 'Never pushed to GitHub',
    nodes: {
      ghTitle: 'GitHub Remote',
      ghSub: 'env-profiles.json',
      ghPillWaiting: 'Waiting for key list…',
      ghPillNamesOnly: 'Key names only · 0 secrets',
      ghPillUntouched: 'Untouched · 0 leaked',
      ghBlockKeys: '.env (plaintext DB_PASSWORD)',
      newMacTitle: 'New Machine · Mac Studio',
      newMacSub: 'key names only',
      newMacMissing: 'missing locally',
      newMacHint: (skill) => `On a new machine, ${skill} reports missing keys—run env setup once.`,
      termTitle: 'MacBook Pro · Terminal',
      termSub: 'zsh',
      vaultTitle: 'Local Vault · secrets.env',
      vaultSub: 'mode 0600',
      vaultPending: 'not set',
      vaultLocked: 'locked local 0600',
      vaultUnset: '(unset)',
      dbTitle: 'db-report · Read-only Query',
      dbSub: 'scoped env',
      dbWaiting: 'Waiting for agear run --skill db-report …',
      dbHiddenShort: 'SSH_PASSWORD 🔒 hidden',
      dbHiddenFull: 'SSH_PASSWORD 🔒 undeclared · hidden',
      dbOut: 'rows: 1,248 · 0 secrets echoed',
      sshTitle: 'ssh-health · Host Check',
      sshSub: 'scoped env',
      sshWaiting: 'Waiting for agear run --skill ssh-health …',
      sshHiddenShort: 'DB_PASSWORD 🔒 hidden',
      sshHiddenFull: 'DB_PASSWORD 🔒 undeclared · hidden',
      sshOut: 'host: prod-01 healthy · 0 secrets echoed',
      injectedSuffix: '✓ injected',
    },
    beatsNormal: ['Declare names', 'Store locally', 'Check status', 'Isolated run', 'Full view'],
    beatsBlock: ['Drop .env', 'Blocked', 'GitHub safe', 'Use key names', 'Compare'],
    hud: {
      blockStartTitle: 'Accidental .env file',
      blockStartSub: 'agear sync',
      blockHitTitle: 'Blocked before commit',
      blockHitSub: 'SECRET_DETECTED · exit 3',
      declareTitle: 'Key names only in Git',
      declareSub: 'agear env add',
      vaultTitle: 'Stored in local vault',
      vaultSub: 'secrets.env · mode 0600',
      checkTitle: 'Check reports names only',
      checkSub: 'agear env check',
      isolateTitle: (skill) => `${skill} scoped env`,
      isolateSub: 'other skills cannot read it',
      overviewTitle: 'Isolation overview',
      overviewSub: 'names in Git · values local',
    },
    captions: {
      blockStart: 'If a real password lands in a .env file inside a skill folder and you run agear sync—',
      blockHit: 'Pre-commit scanning stops it immediately with exit 3—nothing is committed or sent to GitHub.',
      blockOverview: 'Full picture: neither GitHub nor your second machine receives any plaintext secret.',
      blockFix: 'Delete .env, declare the variable names, and enter the real values into your local 0600 vault instead.',
      blockInstant: 'An accidental .env or plaintext password is blocked before reaching GitHub (exit 3) with a clear command to fix it.',
      declareStep: (skill, kList) => `Declare only the variable names ${skill} needs (${kList})—never a real password.`,
      declareInstant: (skill) => `Only variable names for ${skill} are committed; real passwords never appear on GitHub.`,
      vaultStep: 'Enter real values with masked terminal input into a local 0600 file, isolated from Git.',
      vaultInstant: 'Masked terminal input saves real values to a local 0600 file that is never committed.',
      checkStep: 'Verify readiness before running: reports present / MISSING without ever printing secret values.',
      checkInstant: 'Humans and agents can check readiness safely—only status is returned, never secret values.',
      isolateDb: 'db-report receives only its database variables. SSH_PASSWORD is completely absent from this process.',
      isolateSsh: 'ssh-health receives only its SSH variables. DB_PASSWORD is completely absent from this process.',
      overview: 'GitHub holds variable names only. On Mac Studio, Agear lists which keys are missing so you can run env setup once.',
    },
  },
  zh: {
    tablistAria: '凭据演示场景',
    modes: {
      db: 'db-report 隔离注入',
      ssh: 'ssh-health 隔离注入',
      block: '误放 .env 拦截',
    },
    overview: '全景视图',
    replay: '重播',
    stageAria: '按 Skill 独立隔离凭据的交互示意图',
    hudInitialTitle: '声明变量名',
    hudInitialSub: 'agear env add',
    labels: {
      decl: '只存变量名',
      db: '只注入 DB_*',
      ssh: '只注入 SSH_*',
      newMac: '拉取变量名清单',
    },
    barrier: '永不上传 GitHub',
    nodes: {
      ghTitle: 'GitHub 云端',
      ghSub: 'env-profiles.json',
      ghPillWaiting: '等待变量清单…',
      ghPillNamesOnly: '只存变量名 · 0 明文密码',
      ghPillUntouched: '未触达 · 零泄露',
      ghBlockKeys: '.env（含 DB_PASSWORD 明文）',
      newMacTitle: '换电脑 · Mac Studio',
      newMacSub: '仅同步变量名',
      newMacMissing: '待本机录入',
      newMacHint: (skill) => `新电脑拉下 ${skill} 后会提示缺少哪些变量，执行一次 env setup 即可。`,
      termTitle: 'MacBook Pro · 本机终端',
      termSub: 'zsh',
      vaultTitle: '本机保险箱 · secrets.env',
      vaultSub: 'mode 0600',
      vaultPending: '待录入',
      vaultLocked: '已锁本机 0600',
      vaultUnset: '（未设置）',
      dbTitle: 'db-report · 只读报表子进程',
      dbSub: '按需注入',
      dbWaiting: '等待 agear run --skill db-report …',
      dbHiddenShort: 'SSH_PASSWORD 🔒 不可见',
      dbHiddenFull: 'SSH_PASSWORD 🔒 未声明·不可见',
      dbOut: 'rows: 1,248 · 零密码回显',
      sshTitle: 'ssh-health · 巡检子进程',
      sshSub: '按需注入',
      sshWaiting: '等待 agear run --skill ssh-health …',
      sshHiddenShort: 'DB_PASSWORD 🔒 不可见',
      sshHiddenFull: 'DB_PASSWORD 🔒 未声明·不可见',
      sshOut: 'host: prod-01 healthy · 零密码回显',
      injectedSuffix: '✓ 已注入',
    },
    beatsNormal: ['声明变量名', '掩码存本机', '状态自检', '隔离运行', '全景与换机'],
    beatsBlock: ['误放 .env', '提交前拦截', '未触达 GitHub', '改用变量名', '全景对比'],
    hud: {
      blockStartTitle: '误放 .env 文件',
      blockStartSub: 'agear sync',
      blockHitTitle: '提交前已拦下',
      blockHitSub: 'SECRET_DETECTED · exit 3',
      declareTitle: '只把变量名进 Git',
      declareSub: 'agear env add',
      vaultTitle: '掩码存入本机保险箱',
      vaultSub: 'secrets.env · mode 0600',
      checkTitle: '自检只报状态，不回显值',
      checkSub: 'agear env check',
      isolateTitle: (skill) => `${skill} 隔离注入`,
      isolateSub: '其他 Skill 拿不到',
      overviewTitle: '凭据隔离全景',
      overviewSub: '变量名随 Git · 密码留本机',
    },
    captions: {
      blockStart: '如果误把带真实库密码的 .env 放进 Skill 目录并执行 agear sync——',
      blockHit: '扫描立即拦住，直接返回 exit 3，不会提交也不触达 GitHub。',
      blockOverview: '看全景：GitHub 和另一台电脑都没有收到任何明文密码。',
      blockFix: '删掉 .env，改成声明变量名 + 掩码存本机，就能继续安全同步。',
      blockInstant: '误放 .env 或明文密码时，在抵达 GitHub 前直接拦住（exit 3），引导改成只声明变量名。',
      declareStep: (skill, kList) => `只声明 ${skill} 需要哪些变量名（${kList}），不含任何密码值。`,
      declareInstant: (skill) => `只声明 ${skill} 需要哪些变量名；GitHub 上永远不出现真实密码。`,
      vaultStep: '本机掩码录入真实密码，写入 0600 权限文件，物理隔离在 GitHub 之外。',
      vaultInstant: '终端掩码录入真实密码，仅写入本机 0600 权限文件，与 GitHub 物理隔离。',
      checkStep: '运行前先检查是否就绪，只报 present / MISSING，绝不打印密码本身。',
      checkInstant: '人和 Agent 都可以先自检是否就绪，全程只返回 present / MISSING，绝不吐出密码值。',
      isolateDb: 'db-report 只拿到只读库凭据，SSH_PASSWORD 在该子进程中完全不可见，也不污染全局终端。',
      isolateSsh: 'ssh-health 只拿到 SSH 凭据，DB_PASSWORD 在该子进程中完全不可见，也不污染全局终端。',
      overview: '全景一览：GitHub 只存变量名；换到 Mac Studio 会提示缺哪几个值，执行一次 env setup 即可。',
    },
  },
};

export interface SyncDemoCopy {
  tablistAria: string;
  modes: { clean: string; secret: string; conflict: string };
  overview: string;
  replay: string;
  stageAria: string;
  pullLabel: string;
  nodes: {
    ghTitle: string;
    ghSub: string;
    ghPillWaiting: string;
    ghPillPushed: string;
    ghPillUntouched: string;
    termTitle: string;
    termSub: string;
    scanTitle: string;
    scanSub: string;
    scanRow0Sub: string;
    scanRow1Sub: string;
    scanRow2CleanSub: string;
    scanRow2SecretSub: string;
    scanPending: string;
    scanChecking: string;
    scanPass: string;
    scanNamesOnly: string;
    scanHit: string;
    scanNoteIdle: string;
    scanNotePass: string;
    scanNoteBad: string;
    gitTitle: string;
    gitSub: string;
    commitWaiting: string;
    commitPacked: string;
    dagLocal: string;
    dagRemote: string;
    dagAutoMerge: string;
    dagPickMerge: string;
    dagPickedMerge: string;
    cLocalTitle: string;
    cLocalBody: string;
    cRemoteTitle: string;
    cRemoteBody: string;
    otherTitle: string;
    otherSub: string;
    otherPending: string;
    otherSynced: string;
    otherNoteIdle: string;
    otherNoteSynced: string;
  };
  beats: [string, string, string, string, string];
  hud: {
    termTitle: string;
    scanTitle: string;
    scanSub: string;
    scanAllPass: string;
    dangerTitle: string;
    dangerSub: string;
    dangerLocalSub: string;
    gitTitle: string;
    ghTitle: string;
    doneTitle: string;
    doneSub: string;
    overviewTitle: string;
    overviewSub: string;
    overviewInstantSub: string;
  };
  captions: {
    termStart: string;
    termInstant: string;
    scanStep: string;
    scanInstant: string;
    secretHit: string;
    secretOverview: string;
    secretTerm: string;
    secretInstant: string;
    gitClean: string;
    gitConflict: string;
    ghPush: string;
    ghPushInstant: string;
    termDone: string;
    overview: string;
    overviewInstant: string;
  };
}

export const SYNC_DEMO_COPY: Record<'en' | 'zh', SyncDemoCopy> = {
  en: {
    tablistAria: 'Sync flow scenarios',
    modes: {
      clean: 'Full sync',
      secret: 'Secret blocked',
      conflict: 'Merge conflict',
    },
    overview: 'Overview',
    replay: 'Replay',
    stageAria: 'Interactive diagram showing the agear sync pipeline',
    pullLabel: 'Pull on demand',
    nodes: {
      ghTitle: 'GitHub Remote',
      ghSub: 'origin/main',
      ghPillWaiting: 'Waiting for push…',
      ghPillPushed: '✓ Pushed main · 0 secrets',
      ghPillUntouched: 'Untouched · 0 uploaded',
      termTitle: 'MacBook Pro · Terminal',
      termSub: 'zsh',
      scanTitle: 'Secret Scan',
      scanSub: 'local check',
      scanRow0Sub: 'SKILL.md · guide',
      scanRow1Sub: 'api-guard · key names only',
      scanRow2CleanSub: 'env: DB_USER, DB_PASSWORD',
      scanRow2SecretSub: 'DB_PASSWORD=p9x_demo_secret',
      scanPending: 'pending',
      scanChecking: 'checking…',
      scanPass: '✓ pass',
      scanNamesOnly: '✓ names only',
      scanHit: '✕ secret found',
      scanNoteIdle: 'Checks filenames and secret patterns before committing',
      scanNotePass: '✓ All checks passed — ready to commit locally',
      scanNoteBad: '✕ Blocked locally before writing to Git',
      gitTitle: 'Commit & Merge',
      gitSub: 'git · diff3',
      commitWaiting: 'waiting',
      commitPacked: 'staged',
      dagLocal: 'local 7c1a',
      dagRemote: 'remote a49e',
      dagAutoMerge: 'auto-merge',
      dagPickMerge: 'choose side',
      dagPickedMerge: 'merged',
      cLocalTitle: 'Local',
      cLocalBody: '+ timeout: 15s',
      cRemoteTitle: 'Remote',
      cRemoteBody: '+ format: csv',
      otherTitle: 'Mac Studio',
      otherSub: 'other machine',
      otherPending: 'pending pull',
      otherSynced: '✓ synced',
      otherNoteIdle: 'Pull anytime on another machine.',
      otherNoteSynced: 'Aligns all 4 tools on demand.',
    },
    beats: ['Terminal', 'Secret scan', 'Commit & merge', 'Push GitHub', 'Full view'],
    hud: {
      termTitle: 'Local terminal',
      scanTitle: 'Secret scan',
      scanSub: 'local check',
      scanAllPass: '3 items passed',
      dangerTitle: 'Blocked locally',
      dangerSub: 'SECRET_BLOCKED · exit 3',
      dangerLocalSub: 'exit 3 · GitHub untouched',
      gitTitle: 'Commit & merge',
      ghTitle: 'Push to GitHub',
      doneTitle: 'Local complete',
      doneSub: 'exit 0 · no wait for others',
      overviewTitle: 'Sync overview',
      overviewSub: 'GitHub on top · pull anytime',
      overviewInstantSub: 'exit 0 · pull on demand',
    },
    captions: {
      termStart: 'Run agear sync on MacBook Pro to start local checks and sync skills and project edits.',
      termInstant: 'Run agear sync in your terminal to enter the local safety check.',
      scanStep: 'Each changed file is checked slowly and clearly before any commit happens.',
      scanInstant: 'Only 3 items are scanned: db-report declares variable names only, with zero plaintext secrets.',
      secretHit: 'A plaintext password in .env is stopped before Git sees it—nothing is committed or pushed.',
      secretOverview: 'GitHub stays completely untouched; the secret never leaves this machine.',
      secretTerm: 'Your terminal returns exit 3 and points you to agear env add so you can sync safely.',
      secretInstant: 'When .env contains a plaintext password, sync stops immediately with exit 3 and leaves GitHub untouched.',
      gitClean: 'After scanning passes, changes are committed locally and merged with remote via diff3.',
      gitConflict: 'When local and remote edit the same area, review both sides before finalizing the merge.',
      ghPush: 'Commits push straight up to GitHub at the top—no awkward return loop.',
      ghPushInstant: 'Pushes straight to GitHub and returns exit 0 immediately on this machine.',
      termDone: 'As soon as push completes, this terminal returns exit 0—no waiting for other machines.',
      overview: 'Next time you sit at Mac Studio, run agear sync along the dashed line to align all tools.',
      overviewInstant: 'No waiting for another machine. When you switch to Mac Studio later, pull along the dashed path.',
    },
  },
  zh: {
    tablistAria: '同步场景',
    modes: {
      clean: '完整同步',
      secret: '拦下密钥',
      conflict: '合并冲突',
    },
    overview: '全景视图',
    replay: '重播',
    stageAria: 'agear sync 完整同步链路交互示意图',
    pullLabel: '换电脑时按需拉取',
    nodes: {
      ghTitle: 'GitHub 云端',
      ghSub: 'origin/main',
      ghPillWaiting: '等待推送…',
      ghPillPushed: '✓ 已推送 main · 0 密钥入库',
      ghPillUntouched: '未触达 · 零上传',
      termTitle: 'MacBook Pro · 本机终端',
      termSub: 'zsh',
      scanTitle: '敏感扫描',
      scanSub: '本地校验',
      scanRow0Sub: 'SKILL.md · 说明文档',
      scanRow1Sub: 'api-guard · 仅引用变量名',
      scanRow2CleanSub: 'env: DB_USER, DB_PASSWORD',
      scanRow2SecretSub: 'DB_PASSWORD=p9x_demo_secret',
      scanPending: '待检',
      scanChecking: '检查中…',
      scanPass: '✓ 通过',
      scanNamesOnly: '✓ 仅声明变量名',
      scanHit: '✕ 检测到密钥',
      scanNoteIdle: '提交前逐项核对敏感文件名与密钥特征',
      scanNotePass: '✓ 全部通过，准备本地提交',
      scanNoteBad: '✕ 已在本地拦截，未写入 Git',
      gitTitle: '提交与合并',
      gitSub: 'git · diff3',
      commitWaiting: '等待封装',
      commitPacked: '已封装',
      dagLocal: '本机 7c1a',
      dagRemote: '远端 a49e',
      dagAutoMerge: '自动合并',
      dagPickMerge: '待选方案',
      dagPickedMerge: '选定合并方案',
      cLocalTitle: '本机',
      cLocalBody: '+ 超时 15s',
      cRemoteTitle: '远端',
      cRemoteBody: '+ 默认 CSV',
      otherTitle: 'Mac Studio',
      otherSub: '另一台电脑',
      otherPending: '待拉取',
      otherSynced: '✓ 已对齐',
      otherNoteIdle: '本机推完即返回，他机按需拉取。',
      otherNoteSynced: '执行 agear sync 对齐 4 个工具。',
    },
    beats: ['终端输入', '敏感扫描', '提交与合并', '推上 GitHub', '全景与他机'],
    hud: {
      termTitle: '本机终端',
      scanTitle: '敏感扫描',
      scanSub: '逐项本地校验',
      scanAllPass: '3 项全部通过',
      dangerTitle: '敏感拦截',
      dangerSub: 'SECRET_BLOCKED · exit 3',
      dangerLocalSub: 'exit 3 · 未触达 GitHub',
      gitTitle: '提交与合并',
      ghTitle: '推上 GitHub',
      doneTitle: '本机已完成',
      doneSub: 'exit 0 · 无需等待他机',
      overviewTitle: '同步全景',
      overviewSub: 'GitHub 置顶 · 按需拉取',
      overviewInstantSub: '推送即完成 · 换机按需拉取',
    },
    captions: {
      termStart: '在 MacBook Pro 终端输入 agear sync，准备同步技能与项目配置。',
      termInstant: '在终端输入 agear sync，直接进入本地安全校验。',
      scanStep: '缓步核对即将同步的 3 项改动，放慢节奏一眼看清每条检查结果。',
      scanInstant: '仅 3 项文件缓步检查：db-report 只声明变量名，没有明文密码。',
      secretHit: '检测到 .env 中的明文密码，立即在提交前拦住，不会写入 Git。',
      secretOverview: '顶部 GitHub 完全未被触达，密钥只留在本机。',
      secretTerm: '终端收到 exit 3 提示，改用 agear env add 声明变量名后即可安全同步。',
      secretInstant: '敏感扫描发现 .env 明文密码后立即停住，不提交、不推送，GitHub 保持原样。',
      gitClean: '通过扫描后封装本地提交，并与远端分支完成 diff3 合并。',
      gitConflict: '本机与远端改了同一处，先并排对比再选定合并方案。',
      ghPush: '向上直推顶部 GitHub 云端仓库，无需绕回底部管线。',
      ghPushInstant: '向上直推顶部 GitHub，推送完成本机终端立刻返回成功。',
      termDone: '推送成功后本机终端立刻返回 exit 0，不用等其他电脑同步。',
      overview: '全景一览：下次切到 Mac Studio 时，沿着虚线执行 agear sync 即可对齐全部工具。',
      overviewInstant: '本机无需等另一台电脑同步。下次切到 Mac Studio 时，沿着虚线按需拉取即可。',
    },
  },
};

export interface TuiDemoCopy {
  tablistAria: string;
  manualBtn: string;
  autoBtn: string;
  dashBtn: string;
  resetBtn: string;
  termAria: string;
  captions: {
    initial: string;
    dashboard: string;
    syncing: string;
    listReady: string;
    listStagedOne: string;
    listStagedAll: string;
    listReturned: string;
    fileDeleted: string;
    fileContent: (path: string) => string;
    hunkNext: string;
    fileStaged: string;
    preview: string;
    editor: string;
    diff: string;
    abortConfirm: string;
    aborted: string;
    done: string;
    noop: string;
    autoDash: string;
  };
}

export const TUI_DEMO_COPY: Record<'en' | 'zh', TuiDemoCopy> = {
  en: {
    tablistAria: 'Interactive conflict resolver mode',
    manualBtn: 'Interactive (Conflict List)',
    autoBtn: 'Guided Walkthrough',
    dashBtn: 'Dashboard',
    resetBtn: 'Reset',
    termAria: 'Interactive Agear TUI conflict resolver terminal',
    captions: {
      initial: 'Click any row or focus the terminal to use ↑/↓, Enter, 1/2/3/e, and Esc. Cyan is reserved for the wordmark and active focus row.',
      dashboard: 'Agear dashboard: press Enter on Sync to open the nested conflict resolver.',
      syncing: 'Running sync: secret scan → fetch origin/main → conflict detected, entering nested list.',
      listReady: 'Two conflicted files paused at MERGE_HEAD. Open the first file to resolve hunk-by-hunk.',
      listStagedOne: 'Back on the file list with db-report staged. Press Enter to resolve the next file.',
      listStagedAll: 'Both files are staged and the cursor is on Commit merge & push. Press Enter to finish.',
      listReturned: 'Returned to the conflicted files list.',
      fileDeleted: 'Deleted remotely while modified locally: choose to keep the local file or accept deletion.',
      fileContent: (path) => `Inside ${path}: compare Local (cyan) vs Remote (purple) hunk by hunk.`,
      hunkNext: 'Moving to the next hunk in this file. Both sides edited max_rows differently.',
      fileStaged: 'Validated for conflict markers and secrets, staged, and returning to the file list.',
      preview: 'Previewing the combined result before staging.',
      editor: 'Edit this hunk inline. Saving runs conflict-marker and secret scans automatically.',
      diff: 'Read-only preview of the final merged files before committing.',
      abortConfirm: 'Confirm aborting the local merge. The remote GitHub repository is untouched.',
      aborted: 'Merge aborted and working tree restored.',
      done: 'Merge commit created, re-scanned, pushed to GitHub, and applied to 4 local hosts.',
      noop: 'This preview focuses on Sync conflict resolution—select Sync to continue.',
      autoDash: 'Starting from the Agear dashboard with focus on Recommended › Sync.',
    },
  },
  zh: {
    tablistAria: '演示模式',
    manualBtn: '手动体验（冲突列表）',
    autoBtn: '从主面板完整演练',
    dashBtn: '主面板',
    resetBtn: '重置',
    termAria: 'Agear TUI 嵌套冲突解决器交互终端',
    captions: {
      initial: '直接点击任意行，或点击终端后使用 ↑/↓、Enter、1/2/3/e 与 Esc 操作；青色只留给品牌和当前光标行。',
      dashboard: '真实 Agear 主面板：选中 Sync 按 Enter 体验从主面板进入嵌套冲突列表。',
      syncing: '执行 Sync：扫描密钥 → 拉取远端 → 发现冲突自动进入嵌套列表。',
      listReady: '先列出 2 个冲突文件，按 Enter 进入第一个逐块解决。',
      listStagedOne: '已回到文件列表并标绿，按 Enter 继续解决下一个文件。',
      listStagedAll: '两个冲突都已暂存，光标已停在 Commit merge & push，按 Enter 一步收尾。',
      listReturned: '已返回冲突文件列表。',
      fileDeleted: '远端删除了文件，本机有修改：TUI 只提供保留文件或确认删除。',
      fileContent: (path) => `进入 ${path}，逐块对比 Local（青）与 Remote（紫）。`,
      hunkNext: '继续处理同一文件的下一处冲突；注意 max_rows 两边值互斥。',
      fileStaged: '该文件校验通过并自动暂存，返回上层冲突列表。',
      preview: '预览合并后的实际文本，确认才写入。',
      editor: '终端内直接编辑当前块，保存时自动拦截冲突标记与明文密钥。',
      diff: '查看最终待提交的合并结果（只读）。',
      abortConfirm: '二次确认放弃合并，不会触碰远端 GitHub。',
      aborted: '已撤回合并，工作区恢复原状。',
      done: '合并提交、密钥复检、推送 GitHub 与本机 4 工具应用已完成。',
      noop: '演示聚焦 Sync 冲突流程，请选中 Sync 体验。',
      autoDash: '从真实 Agear 主面板开始，光标停在 Recommended › Sync。',
    },
  },
};
