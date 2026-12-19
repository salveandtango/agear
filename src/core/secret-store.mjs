import { randomBytes } from 'node:crypto';
import {
  chmodSync,
  closeSync,
  constants,
  existsSync,
  fchmodSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { configDir } from './config.mjs';

export const ENV_KEY_RE = /^[A-Z][A-Z0-9_]*$/;

export function secretsEnvFile() {
  const envFile = process.env.AGEAR_SECRETS_FILE;
  if (envFile) {
    return resolve(envFile);
  }
  return join(configDir(), 'secrets.env');
}

export function unquoteEnvValue(raw) {
  const trimmed = raw.trim();
  if (trimmed.length >= 2 && trimmed.startsWith("'") && trimmed.endsWith("'")) {
    return trimmed.slice(1, -1).replace(/'\\''/g, "'");
  }
  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
    return trimmed
      .slice(1, -1)
      .replace(/\\n/g, '\n')
      .replace(/\\r/g, '\r')
      .replace(/\\t/g, '\t')
      .replace(/\\"/g, '"')
      .replace(/\\\\/g, '\\');
  }
  return trimmed;
}

export function quotePosixEnvValue(value) {
  return `'${String(value).replace(/'/g, `'\\''`)}'`;
}

export function parseEnvFile(filePath) {
  const result = {};
  if (!filePath || !existsSync(filePath)) return result;
  const content = readFileSync(filePath, 'utf8');
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const stripped = line.startsWith('export ') ? line.slice(7).trim() : line;
    const eq = stripped.indexOf('=');
    if (eq <= 0) continue;
    const key = stripped.slice(0, eq).trim();
    if (!ENV_KEY_RE.test(key)) continue;
    const value = unquoteEnvValue(stripped.slice(eq + 1));
    result[key] = value;
  }
  return result;
}

/**
 * Abstract interface for secret storage backends.
 */
export class SecretStore {
  get(_key) {
    throw new Error('SecretStore.get() must be implemented by subclass.');
  }

  getAll() {
    throw new Error('SecretStore.getAll() must be implemented by subclass.');
  }

  set(_key, _value) {
    throw new Error('SecretStore.set() must be implemented by subclass.');
  }

  unset(_key) {
    throw new Error('SecretStore.unset() must be implemented by subclass.');
  }

  inspectPermissions() {
    return { exists: false, filePath: null, mode: null, tooPermissive: false, warning: null };
  }
}

/**
 * Local POSIX 0600 file-backed SecretStore (`secrets.env`).
 */
export class FileSecretStore extends SecretStore {
  constructor({
    filePath = secretsEnvFile(),
    stderr = process.stderr,
    warnOnLoad = true,
    platform = process.platform,
    lstat = lstatSync,
  } = {}) {
    super();
    this.filePath = resolve(filePath);
    this.stderr = stderr;
    this.warnOnLoad = warnOnLoad;
    this.platform = platform;
    this.lstat = lstat;
    this._warnedOnce = false;
  }

  inspectPermissions({ platform = this.platform, lstat = this.lstat } = {}) {
    let st;
    try {
      st = lstat(this.filePath);
    } catch (err) {
      if (err?.code === 'ENOENT') {
        return {
          exists: false,
          filePath: this.filePath,
          mode: null,
          tooPermissive: false,
          warning: null,
        };
      }
      throw err;
    }
    const mode = st.mode & 0o777;
    if (st.isSymbolicLink()) {
      const symlinkHint = platform === 'win32'
        ? 'Replace it with a regular local file.'
        : 'Replace it with a regular 0600 file.';
      return {
        exists: true,
        filePath: this.filePath,
        mode,
        tooPermissive: true,
        isSymlink: true,
        warning: `Warning: ${this.filePath} is a symbolic link. ${symlinkHint}`,
      };
    }
    if (platform === 'win32') {
      return {
        exists: true,
        filePath: this.filePath,
        mode,
        tooPermissive: false,
        warning: null,
      };
    }
    const tooPermissive = (mode & 0o077) !== 0;
    const modeOctal = `0${mode.toString(8).padStart(3, '0')}`;
    const warning = tooPermissive
      ? `Warning: ${this.filePath} has mode ${modeOctal} (wider than 0600). Run \`chmod 600 ${JSON.stringify(this.filePath)}\`.`
      : null;
    return {
      exists: true,
      filePath: this.filePath,
      mode,
      tooPermissive,
      warning,
    };
  }

  getAll() {
    const perm = this.inspectPermissions();
    if (perm.tooPermissive && perm.warning && this.warnOnLoad && !this._warnedOnce) {
      this._warnedOnce = true;
      this.stderr?.write?.(`${perm.warning}\n`);
    }
    if (perm.isSymlink) {
      return {};
    }
    return parseEnvFile(this.filePath);
  }

  get(key) {
    const all = this.getAll();
    return Object.hasOwn(all, key) ? all[key] : undefined;
  }

  _assertSafeTarget() {
    const dir = dirname(this.filePath);
    if (existsSync(dir)) {
      const dirSt = lstatSync(dir);
      if (dirSt.isSymbolicLink() || !dirSt.isDirectory()) {
        throw new Error(`Refusing to use non-directory or symlinked secrets directory: ${dir}`);
      }
    }
    try {
      const fileSt = lstatSync(this.filePath);
      if (fileSt.isSymbolicLink() || !fileSt.isFile()) {
        throw new Error(`Refusing to overwrite symlinked or non-regular secrets file: ${this.filePath}`);
      }
    } catch (err) {
      if (err?.code !== 'ENOENT') throw err;
    }
  }

  _writeAtomic(entries) {
    this._assertSafeTarget();
    const dir = dirname(this.filePath);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    try {
      chmodSync(dir, 0o700);
    } catch {
      // ignore on platforms without POSIX mode support
    }

    const lines = [
      '# Managed by agear env (local machine only — NEVER commit to Git)',
      ...Object.keys(entries)
        .filter(k => ENV_KEY_RE.test(k) && entries[k] !== undefined && entries[k] !== null)
        .sort()
        .map(k => `export ${k}=${quotePosixEnvValue(entries[k])}`),
      '',
    ];
    const payload = lines.join('\n');
    const tmpPath = join(dir, `.secrets.env.tmp.${process.pid}.${randomBytes(8).toString('hex')}`);
    const fd = openSync(tmpPath, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY, 0o600);
    let closed = false;
    try {
      try {
        fchmodSync(fd, 0o600);
      } catch {
        // ignore on platforms without POSIX mode support
      }
      writeFileSync(fd, payload, 'utf8');
      fsyncSync(fd);
      closeSync(fd);
      closed = true;
      renameSync(tmpPath, this.filePath);
    } catch (error) {
      if (!closed) {
        try {
          closeSync(fd);
        } catch {
          // ignore
        }
      }
      try {
        rmSync(tmpPath, { force: true });
      } catch {
        // ignore
      }
      throw error;
    }

    let dirFd;
    try {
      dirFd = openSync(dir, constants.O_RDONLY);
      fsyncSync(dirFd);
    } catch {
      // Ignore EINVAL/EBADF on filesystems that do not support directory fsync
    } finally {
      if (dirFd !== undefined) {
        try {
          closeSync(dirFd);
        } catch {
          // ignore
        }
      }
    }
  }

  set(key, value) {
    if (!ENV_KEY_RE.test(key)) {
      throw new Error(`Invalid environment variable name "${key}". Expected uppercase identifier like MY_API_TOKEN.`);
    }
    if (typeof value !== 'string' || !value.length) {
      throw new Error(`Refusing to save an empty value for "${key}". Use \`agear env unset ${key}\` to remove it.`);
    }
    if (/[\r\n\0]/.test(value)) {
      throw new Error(`Value for "${key}" must be a single line without NUL or newline characters.`);
    }
    this._assertSafeTarget();
    const current = parseEnvFile(this.filePath);
    current[key] = value;
    this._writeAtomic(current);
    return this.filePath;
  }

  unset(key) {
    if (!ENV_KEY_RE.test(key)) {
      throw new Error(`Invalid environment variable name "${key}".`);
    }
    this._assertSafeTarget();
    const current = parseEnvFile(this.filePath);
    const existed = Object.hasOwn(current, key);
    if (existed) {
      delete current[key];
      this._writeAtomic(current);
    }
    return { filePath: this.filePath, existed };
  }
}

export function createSecretStore(options = {}) {
  if (options.store) return options.store;
  return new FileSecretStore({
    filePath: options.secretsFile || secretsEnvFile(),
    stderr: options.stderr ?? process.stderr,
    warnOnLoad: options.warnOnLoad !== undefined ? Boolean(options.warnOnLoad) : true,
    platform: options.platform ?? process.platform,
    ...(options.lstat ? { lstat: options.lstat } : {}),
  });
}
