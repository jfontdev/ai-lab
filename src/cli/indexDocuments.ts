import { validAlias } from '../domain/vectorSpace.js';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { parseArgs } from 'node:util';
import { defaultEmbeddingModel } from '../config/embeddingCatalog.js';
import { collectCorpus } from '../indexing/documents.js';
import { createGatewayClient } from '../indexing/gatewayClient.js';
import { createQdrantClient } from '../indexing/qdrantClient.js';
import { indexCorpus } from '../indexing/indexer.js';
import { withIndexLock } from '../indexing/indexLock.js';

/**
 * Publish an authorized directory as a searchable RAG library, or print usage for --help.
 *
 * Locks the alias before scanning and checks --root against RAG_ALLOWED_ROOTS.
 * The embedding model comes from --model, then RAG_EMBEDDING_MODEL, then the catalog default.
 * Only a verified revision can replace the alias. Interrupted runs can reuse verified points.
 *
 * @returns Resolves after printing help or a JSON summary without document contents.
 * @throws If arguments, credentials or paths are invalid, the lock is busy, or indexing fails.
 * The CLI reports the failure on stderr and sets exit code 1.
 *
 * @example
 * RAG_ALLOWED_ROOTS='["/srv/manuals"]' npm run index:documents -- --root /srv/manuals --alias ai_lab_rag_manuals
 */
const run = async (): Promise<void> => {
  const { values } = parseArgs({
    options: {
      root: { type: 'string' },
      model: { type: 'string' },
      alias: { type: 'string', default: 'ai_lab_rag' },
      'code-extension': { type: 'string', multiple: true },
      help: { type: 'boolean', short: 'h' },
    },
  });

  if (values.help) {
    console.log('Usage: npm run index:documents -- --root /authorized/corpus [--model MODEL] [--alias ai_lab_rag_name]');
    return;
  }

  const { root, alias } = values;

  if (!root || !alias || !validAlias(alias)) {
    throw new Error('Specify an authorized root and a valid AI Lab RAG alias');
  }

  const allowed: unknown = JSON.parse(process.env.RAG_ALLOWED_ROOTS ?? '[]');

  if (!Array.isArray(allowed) || !allowed.every(path => typeof path === 'string' && isAbsolute(path))) {
    throw new Error('RAG_ALLOWED_ROOTS must contain absolute paths');
  }

  // Cancellation leaves confirmed points available for a subsequent run.
  const controller = new AbortController();

  /** Cancel outstanding HTTP work on SIGINT or SIGTERM without deleting the staged collection. */
  const onSignal = () => controller.abort(new Error('Indexing cancelled'));
  process.once('SIGINT', onSignal);
  process.once('SIGTERM', onSignal);

  try {
    const gateway = await createGatewayClient(
      process.env.RAG_GATEWAY_URL ?? 'http://127.0.0.1:3000/v1/',
      process.env.RAG_GATEWAY_TOKEN_FILE,
      controller.signal,
    );
    const qdrant = await createQdrantClient(
      process.env.QDRANT_URL ?? 'http://127.0.0.1:6333',
      process.env.QDRANT_API_KEY_FILE,
      controller.signal,
    );
    const stateDirectory = process.env.RAG_STATE_DIR ?? join(homedir(), '.local', 'state', 'ai-lab');

    await withIndexLock(stateDirectory, alias, async () => {
      const corpus = await collectCorpus(root, allowed, values['code-extension']);

      const result = await indexCorpus({
        alias,
        model: values.model ?? process.env.RAG_EMBEDDING_MODEL ?? defaultEmbeddingModel,
        chunks: corpus.chunks,
        gateway,
        qdrant,
        signal: controller.signal,
      });

      // Report aggregate counts without printing document content.
      console.log(JSON.stringify({
        ...result,
        documents: corpus.documents,
        skippedSecrets: corpus.skippedSecrets,
      }));
    });
  } finally {
    process.removeListener('SIGINT', onSignal);
    process.removeListener('SIGTERM', onSignal);
  }
};

run().catch(error => {
  console.error(error instanceof Error ? error.message : 'Indexing failed');
  process.exitCode = 1;
});
