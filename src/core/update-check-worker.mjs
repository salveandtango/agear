import {
  DEFAULT_FETCH_TIMEOUT_MS,
  DEFAULT_REGISTRY_URL,
  fetchAndSaveUpdateCheckCache,
} from './update-check.mjs';

const [
  cacheFile,
  currentVersion = '0.0.0',
  registryUrl = DEFAULT_REGISTRY_URL,
  timeoutArg,
] = process.argv.slice(2);

const parsedTimeout = Number(timeoutArg);
const timeoutMs = Number.isFinite(parsedTimeout) && parsedTimeout > 0
  ? parsedTimeout
  : DEFAULT_FETCH_TIMEOUT_MS;

if (cacheFile) {
  try {
    await fetchAndSaveUpdateCheckCache({
      cacheFile,
      currentVersion,
      registryUrl: registryUrl || DEFAULT_REGISTRY_URL,
      timeoutMs,
    });
  } catch {
    // Background refresh errors are intentionally swallowed.
  }
}

process.exit(0);
