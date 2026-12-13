import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export function runWorker(request) {
  const { CODEX_DESTINATION, CODEX_HOSTS, CODEX_KEY, CODEX_TOKEN } = process.env;
  if (!/^[\w-]+@[\w.-]+$/.test(CODEX_DESTINATION) || CODEX_DESTINATION.startsWith('-')) {
    throw new Error('Invalid worker destination');
  }

  const dir = mkdtempSync(join(tmpdir(), 'codex-'));
  try {
    writeFileSync(join(dir, 'key'), CODEX_KEY.trim() + '\n', { mode: 0o600 });
    writeFileSync(join(dir, 'hosts'), CODEX_HOSTS.trim() + '\n');
    const result = spawnSync('ssh', [
      '-F', '/dev/null', '-T', '-i', join(dir, 'key'),
      '-o', 'IdentitiesOnly=yes', '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=15',
      '-o', 'StrictHostKeyChecking=yes', '-o', 'UserKnownHostsFile=' + join(dir, 'hosts'),
      CODEX_DESTINATION,
    ], {
      input: JSON.stringify({ ...request, token: CODEX_TOKEN }),
      encoding: 'utf8',
      timeout: 900_000,
      stdio: ['pipe', 'pipe', 'inherit'],
      env: { PATH: process.env.PATH },
    });
    if (result.status === 77) throw new Error('Worker login unavailable. Renew the dedicated Codex login.');
    if (result.status === 78) throw new Error('Worker isolation or skill check failed. Verify the host configuration.');
    if (result.status !== 0) throw new Error('Codex worker failed');
    return result.stdout.trim();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
