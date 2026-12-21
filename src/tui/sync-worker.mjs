import { parentPort, workerData } from 'node:worker_threads';
import { runSync } from '../commands/sync.mjs';
import { setStdoutColorOverride } from '../core/ui.mjs';
import { prepareSyncPreview } from './sync-preview.mjs';

function serializeError(err) {
  if (err instanceof Error) {
    return {
      name: err.name,
      message: err.message,
      ...(err.code ? { code: err.code } : {}),
      ...(err.exitCode !== undefined ? { exitCode: err.exitCode } : {}),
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
