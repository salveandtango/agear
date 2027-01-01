import { runMcp } from '../commands/mcp.mjs';
import { loadApplied, loadConfig } from '../core/config.mjs';
import { createSecretStore } from '../core/secret-store.mjs';
import { formatNextSteps, icon, plural } from '../core/ui.mjs';
import { inspectMcp } from '../hosts/mcp.mjs';
import { confirmAction, outputViewer, selectMenu, textPrompt } from './terminal.mjs';
import { t } from './theme.mjs';

function humanizeMcpStatus(rawStatus) {
  const s = String(rawStatus ?? '').toLowerCase();
  if (s === 'synced' || s === 'ok') return 'synced';
  if (s === 'needs-apply' || s === 'needs-update' || s === 'pending') return 'to sync';
  if (s.includes('conflict')) return 'conflict';
  if (s === 'missing') return 'missing';
  return s.replace(/[-_]+/gu, ' ');
}

function summarizeHostPairs(serverId, hostsReport = {}) {
  const pairs = [];
  for (const [host, report] of Object.entries(hostsReport)) {
    const hit = (report?.items ?? []).find(it => it.id === serverId);
    if (!hit) continue;
    pairs.push({ host, status: humanizeMcpStatus(hit.status) });
  }
  return pairs;
}

function formatToolsLine(pairs = []) {
  if (!pairs.length) return 'none';
  return pairs.map(p => {
    const glyph = p.status === 'synced' ? t.ok('✓') : (p.status === 'conflict' ? t.err('×') : t.accent('↑'));
    return `${p.host} ${glyph} ${p.status}`;
  }).join(' · ');
}

function formatServerRuns(server) {
  if (server.transport === 'http') {
    return server.url || '(remote URL)';
  }
  const args = Array.isArray(server.args) && server.args.length ? ` ${server.args.join(' ')}` : '';
  return `${server.command || '(command)'}${args}`;
}

function formatServerMode(server) {
  if (server.transport === 'http') return 'remote URL';
  return server.secretDelivery === 'wrap' ? 'local command · secret wrapped' : 'local command';
}

function serverNeedsSync(pairs, hasConflict) {
  if (hasConflict) return false;
  return pairs.some(p => p.status === 'to sync');
}

/**
 * Interactive MCP server screen with clean status list and inline per-server
 * secret setup & tool apply (never jumps back to Home on secret set or Esc).
 */
export async function runMcpScreen({ io, envOpts = {}, onMutated = null }) {
  const viewerCols = Math.max(24, Math.min((io?.columns || 80) - 4, 88));
  let statusBanner = '';

  const loadSnapshot = () => {
    const cfg = loadConfig();
    const ledger = loadApplied();
    const report = inspectMcp(cfg.repoPath, cfg, ledger, {
      env: envOpts.env,
      secretsFile: envOpts.secretsFile,
    });
    return { cfg, ledger, report };
  };

  while (true) {
    let report;
    try {
      ({ report } = loadSnapshot());
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const v = await outputViewer({
        title: 'MCP',
        content: `${icon.err()} ${msg}`,
        tone: 'err',
        backLabel: 'Back',
        io,
      });
      if (v.action === 'quit') return { quit: true };
      return { quit: false };
    }

    const servers = report.servers ?? [];
    const invalidTemplates = report.invalidTemplates ?? [];
    const staleItems = report.stale ?? [];
    const reportConflicts = report.conflicts ?? [];
    const missingByServer = new Map((report.missingEnv ?? []).map(m => [m.id, m]));

    let toSyncCount = 0;
    const serverEntries = servers.map(srv => {
      const pairs = summarizeHostPairs(srv.id, report.hosts);
      const missing = missingByServer.get(srv.id) ?? null;
      const hasConflict = reportConflicts.some(c => c.itemId === srv.id);
      const needsSync = serverNeedsSync(pairs, hasConflict);
      if (needsSync) toSyncCount += 1;
      return { srv, pairs, missing, hasConflict, needsSync };
    });

    const headerLines = [
      `  ${t.heading('MCP')}  ${t.muted(`(${servers.length})`)}`,
    ];

    const items = [];
    for (const { srv, pairs, missing, hasConflict, needsSync } of serverEntries) {
      const missingCount = missing?.missingKeys?.length ?? 0;
      const badge = hasConflict
        ? '× conflict'
        : missingCount > 0
          ? `! secret missing`
          : needsSync
            ? '↑ to sync'
            : srv.enabled
              ? '✓ synced'
              : 'disabled';
      const badgeTone = hasConflict
        ? 'err'
        : (missingCount > 0 || needsSync ? 'warn' : (srv.enabled ? 'ok' : 'muted'));
      items.push({
        value: `server:${srv.id}`,
        label: srv.id,
        badge,
        badgeTone,
        mode: 'read-only',
        description: `${formatServerMode(srv)} · ${pairs.length ? pairs.map(p => p.host).join(' · ') : 'no tools'}`,
        server: srv,
        pairs,
        missing,
        hasConflict,
      });
    }

    if (invalidTemplates.length > 0 || staleItems.length > 0) {
      items.push({ separator: 'Issues' });
      for (const inv of invalidTemplates) {
        items.push({
          value: `invalid:${inv.file}`,
          label: inv.file,
          badge: '× invalid',
          badgeTone: 'err',
          mode: 'read-only',
          description: inv.error || 'Invalid MCP server config.',
          invalidTemplate: inv,
        });
      }
      for (const st of staleItems) {
        const isConflict = st.status === 'stale-modified' || reportConflicts.some(c => c.itemId === st.id && c.host === st.host);
        items.push({
          value: `stale:${st.host}/${st.id}`,
          label: `${st.host}/${st.id}`,
          badge: isConflict ? '× conflict' : '↑ to sync',
          badgeTone: isConflict ? 'err' : 'warn',
          mode: 'read-only',
          description: `Removed entry on ${st.host}.`,
          staleItem: st,
        });
      }
    }

    if (!servers.length && !invalidTemplates.length && !staleItems.length) {
      headerLines.push(
        '',
        `  ${t.muted('No MCP servers configured yet.')}`,
        '',
        ...formatNextSteps([
          { command: 'agear mcp add <id> --command <cmd>', note: 'add a server' },
          { command: 'agear mcp import --dry-run', note: 'scan existing configs' },
        ]),
      );
      items.push({
        value: '__empty__',
        label: 'No MCP servers yet',
        disabled: true,
      });
    } else if (toSyncCount > 0) {
      items.push(
        { spacer: true },
        {
          value: '__apply__',
          label: `Apply to tools (${toSyncCount})`,
          mode: 'confirm',
          description: `Write ${toSyncCount} ${plural(toSyncCount, 'server')} to enabled AI tools.`,
        },
      );
    }

    const pick = await selectMenu({
      headerLines,
      items,
      statusBanner,
      footerHint: '↑/↓ Move · Enter Open · Esc Back',
      io,
    });
    statusBanner = '';

    if (pick.type === 'quit') return { quit: true };
    if (pick.type === 'cancel') return { quit: false };

    if (pick.value === '__apply__') {
      const dry = runMcp(['apply'], { dryRun: true, columns: viewerCols, ...envOpts });
      const ok = await confirmAction({
        title: `Apply MCP to tools (${toSyncCount})`,
        willDo: [`Update ${toSyncCount} ${plural(toSyncCount, 'server')} in enabled AI tools`],
        willNotTouch: ['Unmanaged MCP servers', 'Your Git remote'],
        previewText: dry.text,
        confirmLabel: 'Apply now',
        io,
      });
      if (ok) {
        const res = runMcp(['apply'], { columns: viewerCols, ...envOpts });
        if (onMutated) onMutated();
        statusBanner = res.exitCode === 0
          ? `${icon.ok()} ${t.ok('Applied MCP servers to tools')}`
          : `${icon.warn()} ${t.warn('MCP apply had conflicts — check details below')}`;
      }
      continue;
    }

    if (typeof pick.value === 'string' && (pick.value.startsWith('invalid:') || pick.value.startsWith('stale:'))) {
      const item = pick.item;
      const body = item.invalidTemplate
        ? `${icon.err()} ${item.invalidTemplate.file}\n\n${item.invalidTemplate.error}`
        : `${icon.warn()} ${item.staleItem.host}/${item.staleItem.id} was removed upstream.`;
      const v = await outputViewer({
        title: item.label,
        content: body,
        tone: item.invalidTemplate ? 'err' : 'warn',
        backLabel: 'Back',
        io,
      });
      if (v.action === 'quit') return { quit: true };
      continue;
    }

    if (typeof pick.value === 'string' && pick.value.startsWith('server:')) {
      const serverId = pick.value.slice('server:'.length);
      // Inner loop keeps the user strictly inside this server detail screen after every action.
      let detailBanner = '';
      while (true) {
        let fresh;
        try {
          fresh = loadSnapshot().report;
        } catch {
          break;
        }
        const srv = (fresh.servers ?? []).find(s => s.id === serverId);
        if (!srv) break;
        const pairs = summarizeHostPairs(srv.id, fresh.hosts);
        const missing = (fresh.missingEnv ?? []).find(m => m.id === srv.id) ?? null;
        const hasConflict = (fresh.conflicts ?? []).some(c => c.itemId === srv.id);
        const needsSync = serverNeedsSync(pairs, hasConflict);
        const isWrapped = srv.transport === 'stdio' && srv.secretDelivery === 'wrap';
        const envKeys = Array.isArray(srv.env) ? srv.env : [];
        const missingKeys = Array.isArray(missing?.missingKeys) ? missing.missingKeys : [];

        const detailHeader = [
          `  ${t.heading(srv.id)}`,
          `  ${t.muted(srv.transport === 'http' ? 'URL     ' : 'Runs    ')}${formatServerRuns(srv)}`,
          `  ${t.muted('Tools   ')}${formatToolsLine(pairs)}`,
          ...envKeys.map(k => {
            const isMiss = missingKeys.includes(k);
            const stateText = isMiss ? t.warn('! missing') : t.ok('✓ set');
            return `  ${t.muted('Secret  ')}${k}  ${stateText}`;
          }),
        ];

        const detailItems = [];
        if (missingKeys.length > 0 && isWrapped) {
          for (const key of missingKeys) {
            detailItems.push({
              value: `set:${key}`,
              label: `Set ${key}`,
              mode: 'confirm',
              description: 'Save value on this machine only.',
            });
          }
        }
        if (needsSync && pairs.length > 0) {
          const toolNames = pairs.filter(p => p.status === 'to sync').map(p => p.host).join(' · ');
          detailItems.push({
            value: 'apply-server',
            label: `Apply to ${toolNames}`,
            mode: 'confirm',
            description: `Write ${srv.id} to ${toolNames}.`,
          });
        }
        if (!detailItems.length) {
          detailItems.push({
            value: '__noop__',
            label: hasConflict
              ? 'Conflict — run agear mcp apply --force to overwrite'
              : 'All tools are synced',
            disabled: true,
          });
        }

        const sub = await selectMenu({
          headerLines: detailHeader,
          items: detailItems,
          statusBanner: detailBanner,
          footerHint: '↑/↓ Move · Enter Select · Esc Back',
          io,
        });
        detailBanner = '';
        if (sub.type === 'quit') return { quit: true };
        if (sub.type !== 'select') break;

        if (typeof sub.value === 'string' && sub.value.startsWith('set:')) {
          const key = sub.value.slice('set:'.length);
          const prompt = await textPrompt({
            title: `Set ${key}`,
            promptLabel: `${key}:`,
            allowEmpty: false,
            io,
          });
          if (prompt.cancelled || !prompt.value.trim()) continue;
          try {
            const store = createSecretStore({ secretsFile: envOpts.secretsFile, env: envOpts.env });
            store.set(key, prompt.value.trim());
            if (onMutated) onMutated();
            detailBanner = `${icon.ok()} ${t.ok(`Saved ${key}`)}`;
          } catch (err) {
            detailBanner = `${icon.err()} ${t.err(err instanceof Error ? err.message : String(err))}`;
          }
          continue;
        }

        if (sub.value === 'apply-server') {
          const res = runMcp(['apply'], { columns: viewerCols, ...envOpts });
          if (onMutated) onMutated();
          detailBanner = res.exitCode === 0
            ? `${icon.ok()} ${t.ok(`Applied ${srv.id}`)}`
            : `${icon.warn()} ${t.warn('Apply had conflicts')}`;
        }
      }
    }
  }
}
