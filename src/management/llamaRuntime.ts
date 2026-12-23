import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import { createServer } from 'node:net';
import { dirname } from 'node:path';
import { performance } from 'node:perf_hooks';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import type { LlamaManagerConfig, ManagedModel } from '../config/llamaManager.js';
import { HttpError } from '../errors/httpError.js';

export interface RunningLlama {
  url: string;
  token: string;
  loadMs: number;
  stop: () => Promise<void>;
}

export type StartLlama = (model: ManagedModel, signal: AbortSignal) => Promise<RunningLlama>;

const execute = promisify(execFile);

/** Verify the artifact without reading its contents into the Node heap. */
const verifyArtifact = async (model: ManagedModel, signal: AbortSignal): Promise<void> => {
  const before = await stat(model.path);

  if (!before.isFile() || before.size !== model.size) {
    throw new HttpError(422, 'Invalid llama.cpp artifact size');
  }

  const hash = createHash('sha256');

  for await (const bytes of createReadStream(model.path, { signal })) {
    hash.update(bytes);
  }

  const after = await stat(model.path);

  if (hash.digest('hex') !== model.digest || before.ino !== after.ino
      || before.size !== after.size || before.mtimeMs !== after.mtimeMs) {
    throw new HttpError(422, 'llama.cpp artifact digest mismatch');
  }
};

/** Check the configured runner port before spawning a private listener. */
const checkPort = async (port: number): Promise<void> => {
  const probe = createServer();

  await new Promise<void>((resolve, reject) => {
    probe.once('error', reject);
    probe.listen(port, '127.0.0.1', () => probe.close(error => error ? reject(error) : resolve()));
  });
};

/** Terminate the owned process and wait until the operating system reports its exit. */
const stopChild = async (child: ChildProcess, exited: Promise<void>): Promise<void> => {
  if (child.exitCode === null && child.signalCode === null && child.pid) {
    child.kill('SIGTERM');

    // Escalate only for this owned child if graceful shutdown stalls.
    const stopped = await Promise.race([exited.then(() => true), delay(5000, false)]);

    if (!stopped) {
      child.kill('SIGKILL');
    }
  }

  await exited;
};

/**
 * Build a launcher for a single verified llama.cpp process on loopback.
 *
 * @param config Administrator-approved binary, device, model settings and startup deadline.
 * @param beforeSpawn Recheck live resource availability immediately before starting the child.
 * @returns A launcher that checks the artifact, runtime and GPU, creates a private key for
 * the process and waits for readiness. Startup failures trigger child cleanup.
 */
const createLlamaRuntime = (config: LlamaManagerConfig, beforeSpawn: (model: ManagedModel, signal: AbortSignal) => Promise<void>): StartLlama => async (model, signal) => {
  // Avoid inheriting runtime overrides from a development shell.
  const env = Object.fromEntries(Object.entries(process.env)
    .filter(([name]) => !name.startsWith('LLAMA_') && !name.startsWith('GGML_')));

  env.LD_LIBRARY_PATH = dirname(config.binary);

  await verifyArtifact(model, signal);

  const version = await execute(config.binary, ['--version'], { env, signal, timeout: 15_000 });

  if (!(version.stdout + version.stderr).includes(config.runtimeVersion.slice(0, 9))) {
    throw new HttpError(422, 'llama.cpp runtime revision mismatch');
  }

  const devices = await execute(config.binary, ['--list-devices'], { env, signal, timeout: 15_000 });

  if (!(devices.stdout + devices.stderr).includes(`${config.device}: AMD Radeon 890M`)) {
    throw new HttpError(503, 'Validated llama.cpp GPU device is unavailable');
  }

  await checkPort(config.runnerPort);

  // Recheck shared resources after potentially expensive artifact verification.
  await beforeSpawn(model, signal);
  signal.throwIfAborted();

  const token = randomBytes(32).toString('hex');
  const url = `http://127.0.0.1:${config.runnerPort}`;
  const started = performance.now();

  // Match the benchmark profile and disable network-facing tools and UI.
  const args = [
    '--offline', '-m', model.path,
    '-dev', config.device, '-ngl', '99',
    '-fa', 'off', '-ctk', 'f16', '-ctv', 'f16',
    '-t', '12', '-tb', '12', '-b', '512', '-ub', '512',
    '-lm', 'mmap', '-c', String(config.context), '-np', '1',
    '--host', '127.0.0.1', '--port', String(config.runnerPort),
    '--no-warmup', '--no-context-shift', '--fit', 'off', '--no-webui',
    '--jinja', '--chat-template-kwargs', '{"enable_thinking":false}',
  ];

  const child = spawn(config.binary, args, {
    env: { ...env, LLAMA_API_KEY: token },
    stdio: 'ignore',
  });

  // Settling on both spawn failure and exit avoids leaving a failed child marked resident.
  const exited = new Promise<void>(resolve => {
    child.once('error', () => resolve());
    child.once('exit', () => resolve());
  });

  let stopPromise: Promise<void> | undefined;

  /** Share one shutdown promise between cancellation and normal cleanup to avoid signalling the child twice. */
  const stop = () => stopPromise ??= stopChild(child, exited);

  try {
    const startupSignal = AbortSignal.any([signal, AbortSignal.timeout(config.startupTimeoutMs)]);

    while (!startupSignal.aborted && child.exitCode === null && child.signalCode === null && child.pid) {
      try {
        const response = await fetch(url + '/v1/models', {
          headers: { Authorization: `Bearer ${token}` },
          signal: AbortSignal.any([startupSignal, AbortSignal.timeout(1000)]),
          redirect: 'error',
        });

        await response.body?.cancel();

        if (response.ok && child.exitCode === null && child.signalCode === null) {
          return { url, token, loadMs: performance.now() - started, stop };
        }
      } catch {
        // The listener may not exist while weights and GPU buffers are loading.
      }

      await delay(250, undefined, { signal: startupSignal });
    }

    throw new HttpError(503, 'llama.cpp runner failed to become ready');
  } catch (error) {
    await stop();

    throw error;
  }
};

export { createLlamaRuntime, verifyArtifact };
