import * as codex from './codex.mjs';
import * as dsh from './dsh.mjs';
import * as omp from './omp.mjs';
import * as opencode from './opencode.mjs';
import * as pi from './pi.mjs';

export const HOST_PROJECTORS = {
  omp,
  pi,
  'dsh-tui': dsh,
  codex,
  opencode,
};

export function activeHosts(config, explicitHost = null) {
  if (explicitHost) {
    if (!Object.hasOwn(HOST_PROJECTORS, explicitHost)) {
      throw new Error(`Unknown host "${explicitHost}". Supported hosts: ${Object.keys(HOST_PROJECTORS).join(', ')}`);
    }
    return [explicitHost];
  }
  const configured = config.hosts === 'auto' ? Object.keys(HOST_PROJECTORS) : config.hosts;
  return configured.filter(host => Object.hasOwn(HOST_PROJECTORS, host) && HOST_PROJECTORS[host].isAvailable());
}
