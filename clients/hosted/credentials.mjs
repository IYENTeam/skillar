import { createHash, randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { constants } from 'node:fs';
import { lstat, mkdir, open, rename, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

export const tokenEnv = 'SKILLAR_MCP_TOKEN';
export const injected = () => process.env[tokenEnv]?.trim();

export function credentialStore(endpoint, backend, runtime, home = homedir()) {
  const name = createHash('sha256').update(`${runtime}
${endpoint}`).digest('hex').slice(0, 32);
  const path = join(home, '.skillar-mcp', `${name}.json`);
  const permission = () => new Error(`Cannot access ${path}. Check its owner, directory mode 0700 and file mode 0600; replace symlinks with real files.`);
  const verify = (stat, mode) => stat.uid === process.getuid() && (stat.mode & 0o7777) === mode;
  async function checkDirectory(create) {
    const dir = dirname(path);
    if (create) await mkdir(dir, { mode: 0o700 }).catch(error => { if (error.code !== 'EEXIST') throw error; });
    const stat = await lstat(dir);
    if (!stat.isDirectory() || !verify(stat, 0o700)) throw permission();
  }
  function keychain(args, input) {
    if (process.platform !== 'darwin') throw new Error('Skillar Keychain storage requires macOS; no file fallback was attempted.');
    const result = spawnSync('/usr/bin/security', args, { input, encoding: 'utf8', timeout: 30000 });
    if (result.status === 44 && args[0] === 'find-generic-password') return;
    if (result.status !== 0 || result.stderr?.trim()) throw new Error('Skillar Keychain access failed. Unlock the login Keychain and retry; no file fallback was attempted.');
    return result.stdout.trim();
  }
  function decode(value) {
    try {
      const stored = JSON.parse(value);
      if (typeof stored?.tokens?.access_token !== 'string' || !stored.tokens.access_token.trim()) throw new Error();
      return stored;
    } catch { throw new Error(`Invalid Skillar credential record. Log in again or replace ${path} with a valid record.`); }
  }
  return {
    path,
    async read() {
      if (backend === 'keychain') {
        const secret = keychain(['find-generic-password', '-a', name, '-s', 'sh.skillar.mcp', '-w']);
        return secret === undefined ? undefined : decode(Buffer.from(secret, 'base64').toString('utf8'));
      }
      let file;
      try {
        await checkDirectory(false);
        file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
        const stat = await file.stat();
        if (!stat.isFile() || !verify(stat, 0o600) || stat.size > 64 * 1024) throw permission();
        return decode(await file.readFile('utf8'));
      } catch (error) {
        if (error.code === 'ENOENT') return;
        if (error.code) throw permission();
        throw error;
      } finally { await file?.close(); }
    },
    async write(record) {
      const data = JSON.stringify(record);
      if (backend === 'keychain') {
        const secret = Buffer.from(data).toString('base64');
        keychain(['-i'], `add-generic-password -U -a ${name} -s sh.skillar.mcp -w ${secret}\n`);
        // Interactive security can exit successfully even when a command fails.
        if (keychain(['find-generic-password', '-a', name, '-s', 'sh.skillar.mcp', '-w']) !== secret) {
          throw new Error('Skillar Keychain did not save the session; no file fallback was attempted.');
        }
        return;
      }
      const temporary = `${path}.${randomUUID()}.tmp`;
      try {
        await checkDirectory(true);
        // Validate the old entry without opening it for writing.
        const old = await lstat(path).catch(error => { if (error.code !== 'ENOENT') throw error; });
        if (old && (!old.isFile() || !verify(old, 0o600))) throw permission();
        await writeFile(temporary, data + '\n', { flag: 'wx', mode: 0o600 });
        await rename(temporary, path);
      } catch { throw permission(); }
      finally { await rm(temporary, { force: true }).catch(() => {}); }
    },
  };
}
