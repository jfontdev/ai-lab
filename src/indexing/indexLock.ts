import { validAlias } from '../domain/vectorSpace.js';
import { spawn } from 'node:child_process';
import { constants } from 'node:fs';
import { lstat, mkdir, open } from 'node:fs/promises';
import { join } from 'node:path';

/** Hold an OS lock across indexing; the kernel releases it on process exit. */
const withIndexLock = async <T>(directory: string, alias: string, operation: () => Promise<T>): Promise<T> => {
  if (!validAlias(alias)) {
    throw new Error('Invalid ingestion alias');
  }

  await mkdir(directory, { recursive: true, mode: 0o700 });
  const stat = await lstat(directory);

  if (!stat.isDirectory() || (process.getuid && stat.uid !== process.getuid()) || (stat.mode & 0o022) !== 0) {
    throw new Error('Index lock directory must be owned and writable only by the operator');
  }

  const file = await open(join(directory, alias + '.lock'), constants.O_CREAT | constants.O_RDWR | constants.O_NOFOLLOW, 0o600);

  try {
    // flock locks the inherited open file description retained by this Node process.
    await new Promise<void>((resolve, reject) => {
      const child = spawn('flock', ['-n', '3'], {
        stdio: ['ignore', 'ignore', 'ignore', file.fd],
      });

      child.once('error', reject);
      child.once('exit', code => {
        if (code === 0) {
          resolve();
        } else {
          reject(new Error('Another indexing process owns this alias'));
        }
      });
    });

    return await operation();
  } finally {
    await file.close();
  }
};

export { withIndexLock };
