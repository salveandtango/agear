import { runMcp } from '../commands/mcp.mjs';
import { loadApplied, loadConfig } from '../core/config.mjs';
import { icon } from '../core/ui.mjs';
import { inspectMcp } from '../hosts/mcp.mjs';
import { confirmAction, outputViewer, selectMenu } from './terminal.mjs';
import { t } from './theme.mjs';

function summarizeHostStatuses(serverId, hostsReport = {}) {
  const parts = [];
  for (const [host, report] of Object.entries(hostsReport)) {
    const hit = (report?.items ?? []).find(it => it.id === serverId);
    if (hit) parts.push(`${host}:${hit.status}`);
  }
  return parts;
}

/**
 * Interactive MCP Templates screen listing managed MCP servers, host projection
 * status, and missing env vars with direct navigation to configure missing secrets.
 */
export async function runMcpScreen({ io, envOpts = {}, onMutated = null }) {
  const viewerCols = Math.max(24, Math.min((io?.columns || 80) - 4, 140));
  let statusBanner = '';

  while (true) {
    const cfg = loadConfig();
    const ledger = loadApplied();
    let report;
    try {
      report = inspectMcp(cfg.repoPath, cfg, ledger, {
        env: envOpts.env,
        secretsFile: envOpts.secretsFile,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const v = await outputViewer({
        title: 'MCP Templates',
        content: `${icon.err()} ${msg}`,
        tone: 'err',
        backLabel: 'Back to dashboard',
        io,
      });
      if (v.action === 'quit') return { quit: true };
      return { quit: false };
    }

    const servers = report.servers ?? [];
    const missingByServer = new Map((report.missingEnv ?? []).map(m => [m.id, m]));
    const headerLines = [
      `  ${t.heading('MCP Server Templates')}  ${t.muted(`(${servers.length})`)}`,
      `  ${t.muted('Managed mcp/*.json templates, host projection status, and required env vars.')}`,
    ];

    const items = [];
    if (servers.length > 0) {
      items.push({ separator: 'Servers' });
      for (const srv of servers) {
        const hostParts = summarizeHostStatuses(srv.id, report.hosts);
        const missing = missingByServer.get(srv.id);
        const hasConflict = Object.values(report.hosts ?? {}).some(hr =>
          (hr?.items ?? []).some(it => it.id === srv.id && it.status === 'unmanaged-conflict'),
        );
        const modeTag = srv.transport === 'stdio' ? `stdio/${srv.secretDelivery}` : 'http/env-ref';
        const badge = hasConflict
          ? 'conflict'
          : missing?.missingKeys?.length
            ? `missing ${missing.missingKeys.length} env`
            : srv.enabled
              ? (hostParts.length ? hostParts.join(' · ') : 'ready')
              : 'disabled';
        const badgeTone = hasConflict ? 'err' : (missing?.missingKeys?.length ? 'warn' : (srv.enabled ? 'ok' : 'muted'));
        const descParts = [
          modeTag,
          ...(hostParts.length ? [`hosts: ${hostParts.join(', ')}`] : ['hosts: none']),
          ...(srv.env?.length ? [`env: ${srv.env.join(', ')}`] : []),
          ...(missing?.missingKeys?.length ? [`missing: ${missing.missingKeys.join(', ')}`] : []),
        ];
        items.push({
          value: `server:${srv.id}`,
          label: srv.id,
          badge,
          badgeTone,
          mode: 'read-only',
          description: descParts.join(' · '),
          safetyNote: missing?.missingKeys?.length
            ? (srv.transport === 'stdio' && srv.secretDelivery === 'wrap'
              ? 'Select to configure missing secrets in local secrets.env.'
              : 'HTTP/env-ref servers read OS shell env vars (not secrets.env).')
            : 'Inspect details or manage projections.',
          server: srv,
          missing: missing ?? null,
          hasConflict,
        });
      }
    } else {
      items.push({
        value: '__empty__',
        label: 'No MCP templates configured yet',
        disabled: true,
        description: 'Run `agear mcp add <id> ...` or choose Import existing MCP servers below.',
      });
    }

    items.push(
      { separator: 'Actions' },
      {
        value: '__apply__',
        label: 'Apply MCP projections',
        mode: 'confirm',
        description: 'Preview and project managed MCP templates to enabled hosts (Claude, Cursor, OpenCode).',
        safetyNote: 'Runs dry-run preview first and asks before modifying host configs.',
      },
      {
        value: '__import__',
        label: 'Import existing host MCP servers',
        mode: 'confirm',
        description: 'Discover existing MCP server entries in host configs and import templates safely.',
        safetyNote: 'Shows dry-run preview first and asks confirmation before writing.',
      },
      {
        value: '__back__',
        label: 'Back to dashboard',
        mode: 'read-only',
        description: 'Return to the main dashboard.',
        pinned: true,
      },
    );

    const pick = await selectMenu({
      headerLines,
      items,
      statusBanner,
      footerHint: '↑/↓ Move · Enter Select · Esc Back',
      io,
    });
    statusBanner = '';

    if (pick.type === 'quit') return { quit: true };
    if (pick.type === 'cancel' || pick.value === '__back__') return { quit: false };

    if (pick.value === '__apply__') {
      const dry = runMcp(['apply'], { dryRun: true, columns: viewerCols, ...envOpts });
      const ok = await confirmAction({
        title: 'Confirm MCP Apply',
        willDo: ['Project managed mcp/*.json templates to enabled AI host configs'],
        willNotTouch: ['Unmanaged host MCP entries', 'Your Git remote'],
        previewText: dry.text,
        confirmLabel: 'Apply MCP configs',
        io,
      });
      if (ok) {
        const res = runMcp(['apply'], { columns: viewerCols, ...envOpts });
        if (onMutated) onMutated();
        const v = await outputViewer({
          title: 'MCP Apply Result',
          content: res.text,
          tone: res.exitCode === 0 ? 'ok' : 'warn',
          backLabel: 'Back to MCP',
          io,
        });
        if (v.action === 'quit') return { quit: true };
        statusBanner = `${icon.ok()} ${t.ok('Applied MCP projections')}`;
      }
      continue;
    }

    if (pick.value === '__import__') {
      const dry = runMcp(['import'], { dryRun: true, columns: viewerCols, ...envOpts });
      const ok = await confirmAction({
        title: 'Import Existing MCP Servers',
        willDo: ['Create mcp/*.json templates from discovered host MCP configurations'],
        willNotTouch: ['Secret values (replaced with placeholders when wrapped)'],
        previewText: dry.text,
        confirmLabel: 'Import MCP servers',
        io,
      });
      if (ok) {
        const res = runMcp(['import'], { columns: viewerCols, ...envOpts });
        if (onMutated) onMutated();
        const v = await outputViewer({
          title: 'MCP Import Result',
          content: res.text,
          tone: res.exitCode === 0 ? 'ok' : 'warn',
          backLabel: 'Back to MCP',
          io,
        });
        if (v.action === 'quit') return { quit: true };
        statusBanner = `${icon.ok()} ${t.ok('Imported MCP servers')}`;
      }
      continue;
    }

    if (typeof pick.value === 'string' && pick.value.startsWith('server:')) {
      const { server, missing } = pick.item;
      const hostParts = summarizeHostStatuses(server.id, report.hosts);
      const profileId = server.envProfile ?? `mcp-${server.id}`;
      const isWrapped = server.transport === 'stdio' && server.secretDelivery === 'wrap';
      const detailActions = [];
      if (missing?.missingKeys?.length && isWrapped) {
        detailActions.push({
          value: 'configure-env',
          label: `Configure missing secret(s) (${missing.missingKeys.join(', ')})`,
          mode: 'confirm',
          description: `Open Secrets / Env to configure profile "${profileId}" in local secrets.env.`,
        });
      }
      detailActions.push(
        {
          value: 'details',
          label: 'View MCP server details',
          mode: 'read-only',
          description: 'Show full MCP status output for this server.',
        },
        {
          value: 'back',
          label: 'Back to MCP list',
          mode: 'read-only',
          description: 'Return to the MCP servers list.',
        },
      );
      const sub = await selectMenu({
        headerLines: [
          `  ${t.heading(`MCP Server: ${server.id}`)}`,
          `  ${t.muted(`Mode: ${server.transport}/${server.secretDelivery} · Hosts: ${hostParts.join(', ') || 'none'}`)}`,
          ...(server.env?.length
            ? [`  ${t.muted(`Env (${profileId}): ${server.env.join(', ')}`)}`]
            : []),
          ...(missing?.missingKeys?.length
            ? [`  ${icon.warn()} ${t.warn(`Missing env: ${missing.missingKeys.join(', ')}`)}`]
            : []),
        ],
        items: detailActions,
        footerHint: '↑/↓ Move · Enter Select · Esc Back',
        io,
      });
      if (sub.type === 'quit') return { quit: true };
      if (sub.type !== 'select' || sub.value === 'back') continue;
      if (sub.value === 'configure-env') {
        return { quit: false, navigateTo: 'env', profile: profileId };
      }
      if (sub.value === 'details') {
        const listed = runMcp(['list'], { columns: viewerCols, ...envOpts });
        const v = await outputViewer({
          title: `MCP Details: ${server.id}`,
          content: listed.text,
          backLabel: 'Back to MCP',
          io,
        });
        if (v.action === 'quit') return { quit: true };
      }
    }
  }
}
