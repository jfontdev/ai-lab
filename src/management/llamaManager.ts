import express from 'express';
import { once } from 'node:events';
import { stat } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { loadConfig, tokenDigest } from '../config/backend.js';
import { loadLlamaManagerConfig, type LlamaManagerConfig, type ManagedModel } from '../config/llamaManager.js';
import { requestedCapabilities } from '../domain/capabilities.js';
import { parseCompletion } from '../domain/openaiChat.js';
import { isRecord } from '../domain/record.js';
import { HttpError } from '../errors/httpError.js';
import { handleOpenaiError, openaiMiddleware } from '../errors/openaiError.js';
import { authorizeChat } from '../http/auth.js';
import { listModels, availableMemory, availableVram } from '../providers/ollama.js';
import { createLlamaRuntime, type RunningLlama, type StartLlama } from './llamaRuntime.js';

interface ActiveGeneration {
  model: string;
  operationId: string;
  controller: AbortController;
  done: Promise<void>;
}

/** Isolated service owning the GPU child process and its lifecycle. */
const createLlamaManagerApp = (config: LlamaManagerConfig, startOverride?: StartLlama) => {
  const app = express();
  const backend = loadConfig({});
  backend.context = config.context;
  let active: ActiveGeneration | null = null;

  // Direct Ollama administration must keep the runtime empty before starting llama.cpp.
  // This guard is repeated immediately before the child process is spawned.
  /** Reject a launch if Ollama still owns a model or the host lacks the configured RAM or VRAM headroom. */
  const checkResources = async (model: ManagedModel, signal: AbortSignal) => {
    const residents = await listModels(backend, '/api/ps', signal);

    if (residents.length) {
      throw new HttpError(409, 'Ollama has a resident model');
    }

    const ram = await availableMemory();
    const vram = await availableVram();

    if (ram < backend.minAvailableRamBytes + model.estimatedRamBytes
        || vram === null
        || vram < Math.max(model.size, model.peakVramBytes) + backend.vramReserveBytes) {
      throw new HttpError(503, 'Insufficient llama.cpp memory headroom');
    }
  };

  const start = startOverride ?? createLlamaRuntime(config, checkResources);

  app.disable('x-powered-by');
  app.use(authorizeChat(tokenDigest(config.token)));
  app.use(express.json({ limit: 512 * 1024 }));

  // Expose configured metadata, never file paths or credentials.
  app.get('/models', async (_req, res) => {
    const models = [];

    for (const model of config.models) {
      const file = await stat(model.path).catch(() => null);

      if (file?.isFile() && file.size === model.size) {
        models.push({
          name: model.name,
          digest: model.digest,
          size: model.size,
          quantization: model.quantization,
          runtimeVersion: config.runtimeVersion,
          context: config.context,
          device: config.device,
        });
      }
    }

    res.json({ models });
  });

  // Report the reservation even during artifact validation or startup.
  app.get('/usage', (_req, res) => {
    res.json({ residents: active ? [active.model] : [] });
  });

  app.post('/generate', async (req, res) => {
    const controller = new AbortController();
    const { signal } = controller;

    /** Cancel the managed request if the gateway disconnects before the response finishes. */
    const onClose = () => {
      if (!res.writableFinished) {
        controller.abort();
      }
    };

    res.once('close', onClose);

    const deadline = setTimeout(
      () => controller.abort(new HttpError(504, 'Managed inference timed out')),
      config.startupTimeoutMs + backend.timeoutMs,
    );

    let runner: RunningLlama | undefined;
    let release: (() => void) | undefined;

    try {
      // A disconnect during JSON parsing must not create a late model reservation.
      if (req.aborted || res.destroyed) {
        return;
      }

      const chat = parseCompletion(req.body, backend);

      // Derived llama.cpp artifacts have only been validated for text inference.
      if (requestedCapabilities(chat).length > 1) {
        throw new HttpError(422, 'Managed model supports text only');
      }

      const model = config.models.find(entry => entry.name === chat.model);

      if (!model) {
        throw new HttpError(404, 'Unknown managed model');
      }

      const operationId = req.get('X-Inference-Id');

      if (!operationId || !/^[a-f0-9-]{36}$/.test(operationId)) {
        throw new HttpError(400, 'Invalid inference operation ID');
      }

      // Reserve synchronously before any await, including artifact verification.
      if (active) {
        throw new HttpError(409, 'llama.cpp manager already has an active model');
      }

      const done = new Promise<void>(resolve => { release = resolve; });
      active = { model: model.name, operationId, controller, done };

      // Test runtimes inject their own resource validation; production always checks the host.
      if (!startOverride) {
        await checkResources(model, signal);
      }

      runner = await start(model, signal);

      // The private runner accepts requests only with its per-process credential.
      const upstream = await fetch(runner.url + '/v1/chat/completions', {
        method: 'POST',
        signal,
        redirect: 'error',
        headers: {
          Authorization: `Bearer ${runner.token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          model: model.name,
          messages: chat.messages,
          stream: true,
          stream_options: { include_usage: true },
          timings_per_token: true,
          temperature: chat.options.temperature,
          top_p: chat.options.top_p,
          seed: chat.options.seed,
          stop: chat.options.stop,
          max_tokens: chat.options.num_predict,
        }),
      });

      if (!upstream.ok || !upstream.body) {
        await upstream.body?.cancel();

        throw new HttpError(502, 'llama.cpp rejected generation');
      }

      res.set({
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache',
        'X-Model-Load-Ms': String(runner.loadMs),
      });
      res.flushHeaders();

      // Relay the native stream with backpressure while keeping the runner private.
      const reader = upstream.body.getReader();

      try {
        while (true) {
          const { value, done } = await reader.read();

          if (done) {
            break;
          }

          if (!res.write(value)) {
            await once(res, 'drain', { signal });
          }
        }
      } finally {
        try {
          await reader.cancel();
        } catch {
          // The cancellation signal can already have closed the body.
        } finally {
          reader.releaseLock();
        }
      }

      // Close the public stream only after the child has exited.
      await runner.stop();
      res.end();
    } catch (error) {
      await handleOpenaiError(error, res, signal);
    } finally {
      clearTimeout(deadline);
      res.removeListener('close', onClose);

      if (release) {
        // Keep the reservation until the process has actually exited.
        if (runner) {
          await runner.stop();
        }

        active = null;
        release();
      }
    }
  });

  app.post('/unload', async (req, res) => {
    const body: unknown = req.body;

    if (!isRecord(body) || typeof body.model !== 'string') {
      res.status(400).json({ error: 'Invalid model' });
      return;
    }

    const running = active;

    // Cleanup must belong to the same operation, even if another client selected the same model.
    if (running && (running.model !== body.model || running.operationId !== req.get('X-Inference-Id'))) {
      res.status(409).json({ error: 'A different inference operation is active' });
      return;
    }

    // Cancellation stops startup or streaming; await cleanup before acknowledging release.
    if (running) {
      running.controller.abort();
      await running.done;
    }

    res.json({ released: true });
  });

  app.use(openaiMiddleware);

  return app;
};

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const config = loadLlamaManagerConfig();

  createLlamaManagerApp(config).listen(config.port, '127.0.0.1', () => {
    console.log(`llama.cpp manager listening on 127.0.0.1:${config.port}`);
  });
}

export { createLlamaManagerApp };
