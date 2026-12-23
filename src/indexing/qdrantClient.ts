import { readFile } from 'node:fs/promises';
import { isRecord } from '../domain/record.js';

export interface QdrantPoint {
  id: string;
  vector: number[];
  payload: Record<string, unknown>;
}

export interface StoredPoint {
  id: string;
  vector: number[];
  payload: Record<string, unknown>;
}

/**
 * Connect to a local Qdrant instance for indexing and retrieval.
 *
 * @param url Loopback HTTP origin without credentials or query parameters.
 * @param tokenFile Optional file containing the Qdrant API key.
 * @param signal Parent cancellation signal shared by requests from this client.
 * @returns Collection, point, search and alias operations that validate Qdrant responses.
 * @throws If the origin is unsafe or the configured credential cannot be read.
 */
const createQdrantClient = async (url: string, tokenFile: string | undefined, signal: AbortSignal) => {
  const base = new URL(url);

  if (base.protocol !== 'http:' || !['127.0.0.1', '[::1]', 'localhost'].includes(base.hostname)
      || base.username || base.password || base.search || base.hash) {
    throw new Error('Qdrant must use a local loopback HTTP origin');
  }

  const token = tokenFile ? (await readFile(tokenFile, 'utf8')).trim() : undefined;

  /**
   * Unwrap a successful Qdrant response under the caller's deadline and a per-request timeout.
   * Only callers that set allowMissing receive null for a missing resource.
   */
  const request = async (
    path: string,
    method = 'GET',
    body?: object,
    allowMissing = false,
  ): Promise<unknown> => {
    const response = await fetch(new URL(path, base), {
      method,
      signal: AbortSignal.any([signal, AbortSignal.timeout(30_000)]),
      redirect: 'error',
      headers: {
        'Content-Type': 'application/json',
        ...(token ? { 'api-key': token } : {}),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });

    if (allowMissing && response.status === 404) {
      await response.body?.cancel();
      return null;
    }

    if (!response.ok) {
      await response.body?.cancel();
      throw new Error(`Qdrant returned HTTP ${response.status}`);
    }

    const data: unknown = await response.json();

    if (!isRecord(data) || data.status !== 'ok' || !('result' in data)) {
      throw new Error('Invalid Qdrant response');
    }

    return data.result;
  };

  /** Encode the collection name as one URL segment before appending operation paths. */
  const collectionPath = (collection: string) => `/collections/${encodeURIComponent(collection)}`;

  /** Create a cosine collection if absent. Reject incompatible existing vectors before writing any points. */
  const ensureCollection = async (collection: string, dimension: number): Promise<void> => {
    const path = collectionPath(collection);
    let state = await request(path, 'GET', undefined, true);

    // Reuse a partially indexed revision without clearing existing points.
    if (state === null) {
      await request(path, 'PUT', { vectors: { size: dimension, distance: 'Cosine' } });
      state = await request(path);
    }

    if (!isRecord(state) || !isRecord(state.config) || !isRecord(state.config.params)
        || !isRecord(state.config.params.vectors) || state.config.params.vectors.size !== dimension
        || state.config.params.vectors.distance !== 'Cosine') {
      throw new Error('Existing collection has an incompatible vector configuration');
    }
  };

  /** Fetch stored payloads and vectors for a batch of IDs so the indexer can verify partial progress. */
  const retrieve = async (collection: string, ids: string[]): Promise<StoredPoint[]> => {
    const result = await request(collectionPath(collection) + '/points', 'POST', {
      ids,
      with_payload: true,
      with_vector: true,
    });

    if (!Array.isArray(result) || !result.every(point =>
      isRecord(point) && typeof point.id === 'string' && isRecord(point.payload)
      && Array.isArray(point.vector) && point.vector.every(value => typeof value === 'number' && Number.isFinite(value)))) {
      throw new Error('Invalid Qdrant retrieval response');
    }

    return result;
  };

  /** Wait for Qdrant to complete the batch write. The caller still reads it back to verify its contents. */
  const upsert = async (collection: string, points: QdrantPoint[]): Promise<void> => {
    const result = await request(collectionPath(collection) + '/points?wait=true', 'PUT', { points });

    // Pending writes cannot be used to publish a revision.
    if (!isRecord(result) || result.status !== 'completed') {
      throw new Error('Qdrant did not complete the point upsert');
    }
  };

  /** Request an exact point count to detect missing or unexpected chunks before publication. */
  const count = async (collection: string): Promise<number> => {
    const result = await request(collectionPath(collection) + '/points/count', 'POST', { exact: true });

    if (!isRecord(result) || typeof result.count !== 'number' || !Number.isSafeInteger(result.count)) {
      throw new Error('Invalid Qdrant point count');
    }

    return result.count;
  };

  /** Resolve the current collection name, returning null when the library has not been published. */
  const aliasTarget = async (alias: string): Promise<string | null> => {
    const result = await request('/aliases');

    if (!isRecord(result) || !Array.isArray(result.aliases)
        || !result.aliases.every(item => isRecord(item) && typeof item.alias_name === 'string' && typeof item.collection_name === 'string')) {
      throw new Error('Invalid Qdrant alias inventory');
    }

    return result.aliases.find(item => item.alias_name === alias)?.collection_name ?? null;
  };

  /**
   * Search a concrete revision so an alias switch cannot mix sources between requests.
   *
   * @param collection Collection pinned when the query began.
   * @param vector Query embedding in the same vector space as the indexed documents.
   * @param threshold Minimum similarity score accepted by Qdrant.
   * @returns Up to five scored payloads without stored vectors.
   */
  const search = async (collection: string, vector: number[], threshold: number) => {
    const result = await request(collectionPath(collection) + '/points/query', 'POST', {
      query: vector,
      limit: 5,
      score_threshold: threshold,
      with_payload: true,
      with_vector: false,
    });

    if (!isRecord(result) || !Array.isArray(result.points) || result.points.length > 5
        || !result.points.every(point => isRecord(point) && typeof point.id === 'string'
          && typeof point.score === 'number' && Number.isFinite(point.score)
          && point.score >= threshold && isRecord(point.payload))) {
      throw new Error('Invalid Qdrant search response');
    }

    return result.points as { id: string; score: number; payload: Record<string, unknown> }[];
  };

  /**
   * Switch the alias in one Qdrant action batch and read it back to confirm publication.
   *
   * @param alias Public library name owned by the indexing job.
   * @param collection Verified revision to expose to new readers.
   * @throws If the existing target is unrelated or the new mapping cannot be confirmed.
   */
  const activate = async (alias: string, collection: string): Promise<void> => {
    const previous = await aliasTarget(alias);

    if (previous === collection) {
      return;
    }

    // Only manage aliases previously owned by this namespace.
    if (previous && !previous.startsWith(alias + '_v')) {
      throw new Error('Alias points to an unrelated collection');
    }

    const actions = [
      ...(previous ? [{ delete_alias: { alias_name: alias } }] : []),
      { create_alias: { alias_name: alias, collection_name: collection } },
    ];

    // Atomic alias replacement preserves the previous collection for recovery.
    await request('/collections/aliases', 'POST', { actions });

    if (await aliasTarget(alias) !== collection) {
      throw new Error('Collection alias activation was not verified');
    }
  };

  return { ensureCollection, retrieve, upsert, count, aliasTarget, activate, search };
};

export { createQdrantClient };
export type QdrantClient = Awaited<ReturnType<typeof createQdrantClient>>;
