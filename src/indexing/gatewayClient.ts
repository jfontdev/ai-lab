import { readFile } from 'node:fs/promises';
import { isRecord } from '../domain/record.js';

export interface EmbeddingIdentity {
  id: string;
  tag: string;
  digest: string;
  dimension: number;
  context: number;
  documentPrefix: string;
  queryPrefix: string;
  runtimeVersion: string;
}

/**
 * Use the gateway's shared inference queue for every indexing batch.
 *
 * @param url OpenAI-compatible API base, including /v1/. Plain HTTP requires loopback.
 * @param tokenFile Path to the Bearer credential, required for remote gateways.
 * @param signal Cancels inventory and embedding requests for this run.
 * @returns A client that resolves model identity and checks each batch against it.
 * @throws If the endpoint or credentials are unsafe or unreadable.
 */
const createGatewayClient = async (url: string, tokenFile: string | undefined, signal: AbortSignal) => {
  const base = new URL(url.endsWith('/') ? url : url + '/');
  const loopback = ['127.0.0.1', '[::1]', 'localhost'].includes(base.hostname);

  if (base.username || base.password || base.search || base.hash
      || (base.protocol !== 'https:' && !(base.protocol === 'http:' && loopback))) {
    throw new Error('Gateway must use HTTPS or local loopback HTTP');
  }

  const token = tokenFile ? (await readFile(tokenFile, 'utf8')).trim() : undefined;

  if ((!loopback && !token) || (token && !/^[A-Za-z0-9._~-]{32,256}$/.test(token))) {
    throw new Error('A valid gateway credential is required');
  }

  /** Read model metadata with GET or submit a JSON batch with POST. Callers validate the response shape. */
  const request = async (path: string, body?: object): Promise<unknown> => {
    const response = await fetch(new URL(path, base), {
      signal: AbortSignal.any([signal, AbortSignal.timeout(300_000)]),
      redirect: 'error',
      method: body === undefined ? 'GET' : 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });

    if (!response.ok) {
      await response.body?.cancel();

      throw new Error(`Gateway returned HTTP ${response.status}`);
    }

    return response.json();
  };

  /** Resolve the advertised model, prefixes and runtime before computing the collection revision. */
  const identity = async (model: string): Promise<EmbeddingIdentity> => {
    const data = await request(`models/${encodeURIComponent(model)}`);

    if (!isRecord(data) || typeof data.id !== 'string' || !isRecord(data.embedding)) {
      throw new Error('Gateway did not advertise a validated embedding model');
    }

    const embedding = data.embedding;

    if (typeof embedding.tag !== 'string' || typeof embedding.digest !== 'string'
        || !/^[a-f0-9]{64}$/.test(embedding.digest)
        || typeof embedding.dimension !== 'number' || !Number.isSafeInteger(embedding.dimension) || embedding.dimension <= 0
        || typeof embedding.context !== 'number' || !Number.isSafeInteger(embedding.context) || embedding.context <= 0
        || typeof embedding.documentPrefix !== 'string' || typeof embedding.queryPrefix !== 'string'
        || typeof embedding.runtimeVersion !== 'string') {
      throw new Error('Invalid gateway embedding identity');
    }

    return {
      id: data.id,
      tag: embedding.tag,
      digest: embedding.digest,
      dimension: embedding.dimension,
      context: embedding.context,
      documentPrefix: embedding.documentPrefix,
      queryPrefix: embedding.queryPrefix,
      runtimeVersion: embedding.runtimeVersion,
    };
  };

  /**
   * Embed already-prefixed inputs using the identity pinned at the start of the run.
   *
   * @returns One vector per input in the original order.
   * @throws If runtime, digest, batch size, indices or vector contents disagree with the request.
   */
  const embed = async (model: EmbeddingIdentity, inputs: string[]): Promise<number[][]> => {
    const data = await request('embeddings', {
      model: model.id,
      input: inputs,
      dimensions: model.dimension,
      encoding_format: 'float',
    });

    // Detect a new artifact or catalogue change during ingestion.
    if (!isRecord(data) || data.model !== model.tag || data.model_digest !== model.digest
        || data.model_runtime_version !== model.runtimeVersion
        || !Array.isArray(data.data) || data.data.length !== inputs.length) {
      throw new Error('Gateway embedding identity or batch mismatch');
    }

    const vectors: number[][] = [];

    for (const [index, item] of data.data.entries()) {
      if (!isRecord(item) || item.index !== index || !Array.isArray(item.embedding)
          || item.embedding.length !== model.dimension
          || !item.embedding.every(value => typeof value === 'number' && Number.isFinite(value))) {
        throw new Error('Invalid gateway embedding result');
      }

      vectors.push(item.embedding);
    }

    return vectors;
  };

  return { identity, embed };
};

export { createGatewayClient };
export type GatewayClient = Awaited<ReturnType<typeof createGatewayClient>>;
