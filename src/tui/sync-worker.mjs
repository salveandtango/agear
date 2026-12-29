import { parentPort, workerData } from 'node:worker_threads';
import { runSync } from '../commands/sync.mjs';
import { setStdoutColorOverride } from '../core/ui.mjs';
import { prepareSyncPreview } from './sync-preview.mjs';

function clonePlainData(value, seen = new Set()) {
  if (value === null || value === undefined) return value;
  const type = typeof value;
  if (type === 'string' || type === 'number' || type === 'boolean') return value;
  if (type !== 'object') return undefined;
  if (seen.has(value)) return undefined;
  seen.add(value);
  if (Array.isArray(value)) {
    return value.map(item => clonePlainData(item, seen)).filter(item => item !== undefined);
  }
  const out = {};
  for (const [k, v] of Object.entries(value)) {
    const cloned = clonePlainData(v, seen);
    if (cloned !== undefined) out[k] = cloned;
  }
  return out;
}

function serializeError(err) {
  if (err instanceof Error) {
    const details = err.details !== undefined ? clonePlainData(err.details) : undefined;
    return {
      name: err.name,
      message: err.message,
      ...(err.code ? { code: err.code } : {}),
      ...(err.exitCode !== undefined ? { exitCode: err.exitCode } : {}),
      ...(details !== undefined ? { details } : {}),
    };
  }
  return { name: 'Error', message: String(err) };
}

function postProgress(message) {
  try {
    parentPort.postMessage({ type: 'progress', message: String(message ?? '') });
  } catch {
    // parent may have terminated the worker; ignore progress writes
  }
}

async function handlePreview(payload) {
  try {
    const preview = await prepareSyncPreview(payload, { onProgress: postProgress });
    parentPort.postMessage({ type: 'result', result: preview });
  } catch (err) {
    parentPort.postMessage({ type: 'error', error: serializeError(err) });
  }
}

async function handleRun(payload) {
  const progress = {
    update(message) {
      postProgress(message);
    },
    pause() {},
    stop() {},
  };
  try {
    const res = await runSync({ ...(payload.syncOpts ?? {}), progress });
    parentPort.postMessage({
      type: 'result',
      result: {
        text: res.text,
        status: res.status,
        exitCode: res.exitCode,
        upstreamErrors: res.upstreamErrors ?? [],
      },
    });
  } catch (err) {
    parentPort.postMessage({ type: 'error', error: serializeError(err) });
  }
}

const { kind, payload, colorEnabled } = workerData ?? {};

if (typeof colorEnabled === 'boolean') {
  setStdoutColorOverride(colorEnabled);
}

if (kind === 'preview') {
  await handlePreview(payload ?? {});
} else if (kind === 'run') {
  await handleRun(payload ?? {});
} else {
  parentPort.postMessage({
    type: 'error',
    error: { name: 'Error', message: `Unknown sync worker task: ${kind}` },
  });
}
