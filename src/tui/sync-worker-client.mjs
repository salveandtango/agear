import { Worker } from 'node:worker_threads';
import { runSync } from '../commands/sync.mjs';
import { isColorEnabled } from '../core/ui.mjs';
import { prepareSyncPreview } from './sync-preview.mjs';

const WORKER_URL = new URL('./sync-worker.mjs', import.meta.url);

/** True when a value can be structured-cloned to a worker thread without dropping functions. */
function isTransferable(value, seen = new Set()) {
  if (value === null || value === undefined) return true;
  const type = typeof value;
  if (type === 'function' || type === 'symbol' || type === 'bigint') return false;
  if (type !== 'object') return true;
  if (seen.has(value)) return false;
  seen.add(value);
  if (Array.isArray(value)) return value.every(item => isTransferable(item, seen));
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) return false;
  return Object.values(value).every(item => isTransferable(item, seen));
}

export function canUseSyncWorker(value) {
  return isTransferable(value);
}

/**
 * Execute one worker task while forwarding phase messages to `onProgress`.
 * The main thread stays free so the TUI spinner keeps rotating during blocking
 * git/scan/apply work inside the worker.
 */
export function runSyncWorkerTask(workerData, onProgress = () => {}) {
  return new Promise((resolve, reject) => {
    const colorEnabled = typeof workerData?.colorEnabled === 'boolean'
      ? workerData.colorEnabled
      : isColorEnabled();
    const worker = new Worker(WORKER_URL, {
      workerData: { ...(workerData ?? {}), colorEnabled },
    });
    let settled = false;

    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      worker.removeAllListeners();
      Promise.resolve(worker.terminate()).catch(() => {});
      fn(value);
    };

    worker.on('message', msg => {
      if (!msg || typeof msg !== 'object') return;
      if (msg.type === 'progress') {
        try {
          onProgress(msg.message);
        } catch {
          // progress callback errors must not break the worker task
        }
        return;
      }
      if (msg.type === 'result') {
        finish(resolve, msg.result);
        return;
      }
      if (msg.type === 'error') {
        const err = new Error(msg.error?.message ?? 'Sync worker failed');
        if (msg.error?.name) err.name = msg.error.name;
        if (msg.error?.code) err.code = msg.error.code;
        if (msg.error?.exitCode !== undefined) err.exitCode = msg.error.exitCode;
        if (msg.error?.details !== undefined) err.details = msg.error.details;
        finish(reject, err);
      }
    });
    worker.on('error', err => finish(reject, err));
    worker.on('exit', code => {
      if (!settled && code !== 0) {
        finish(reject, new Error(`Sync worker exited with code ${code}`));
      }
    });
  });
}

export async function prepareSyncPreviewTask(payload, onProgress = () => {}) {
  if (!canUseSyncWorker(payload)) {
    return prepareSyncPreview(payload, { onProgress });
  }
  return runSyncWorkerTask({ kind: 'preview', payload }, onProgress);
}

export async function executeSyncWithProgress(syncOpts, onProgress = () => {}) {
  if (canUseSyncWorker(syncOpts)) {
    return runSyncWorkerTask({ kind: 'run', payload: { syncOpts } }, onProgress);
  }
  const progress = {
    update(message) {
      onProgress(String(message ?? ''));
    },
    pause() {},
    stop() {},
  };
  const res = await runSync({ ...syncOpts, progress });
  return {
    text: res.text,
    status: res.status,
    exitCode: res.exitCode,
    upstreamErrors: res.upstreamErrors ?? [],
  };
}
