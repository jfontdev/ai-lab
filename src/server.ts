import express, { type Express } from 'express';
import { observeRequest } from './observability/events.js';
import { handleError } from './errors/handleError.js';
import { createServer as createHttpServer, type Server as HttpServer } from 'node:http';
import { createServer as createHttpsServer, type Server as HttpsServer } from 'node:https';
import { pathToFileURL } from 'node:url';
import { loadConfig, type BackendConfig } from './config/backend.js';
import { createChatService, type AppOptions } from './services/chat.js';
import { ChatQueue } from './services/chatQueue.js';
import { createEmbeddingService } from './services/embeddings.js';
import { createChatRouter } from './routers/chat.js';
import { createOpenaiRouter } from './routers/openai.js';
import { healthRouter } from './routers/health.js';

/**
 * Creates the Express application without opening a listening socket.
 * @param config Application configuration.
 * @param options Optional system memory readers for isolated tests.
 * @returns Configured application.
 */
const createApp = (config = loadConfig(), options: AppOptions = {}): Express => {
  const app = express();
  app.disable('x-powered-by');
  app.use(observeRequest);

  // Liveness is public and does not require the inference provider to be running.
  app.use(healthRouter);

  // Share one inference slot across generation and embeddings.
  const queue = new ChatQueue(config.queueLimit);
  const service = createChatService(config, options, queue);
  const embeddings = createEmbeddingService(config, queue, options);

  app.use(createChatRouter(config, service));
  app.use('/v1', createOpenaiRouter(config, service, embeddings));

  // Register the default error middleware after all routes.
  app.use(handleError);

  return app;
};

/**
 * Creates the configured HTTP or HTTPS listener without binding a socket.
 * @param config Application configuration.
 * @param options Optional test dependencies forwarded to the app.
 * @returns Backend server.
 */
const createListener = (config: BackendConfig, options?: AppOptions): HttpServer | HttpsServer => {
  const app = createApp(config, options);

  // Network policy is validated during configuration loading.
  return config.tls
    ? createHttpsServer({ ...config.tls, minVersion: 'TLSv1.2' }, app)
    : createHttpServer(app);
};

// Start the server only when invoked directly; importing the factory is safe for tests.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const config = loadConfig();
  const protocol = config.tls ? 'https' : 'http';

  createListener(config).listen(config.port, config.host, () => {
    console.log(`AI streaming backend listening on ${protocol}://${config.host}:${config.port}`);
  });
}

export { createApp, createListener, loadConfig };
