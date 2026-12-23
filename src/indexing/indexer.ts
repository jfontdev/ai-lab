import { validAlias } from '../domain/vectorSpace.js';
import { collectionPrefix } from '../domain/vectorSpace.js';
import { CHUNK_BYTES, CHUNK_REVISION, OVERLAP_BYTES, type DocumentChunk, sha256 } from './documents.js';
import type { EmbeddingIdentity, GatewayClient } from './gatewayClient.js';
import { isRecord } from '../domain/record.js';
import type { QdrantClient, QdrantPoint, StoredPoint } from './qdrantClient.js';

const BATCH_SIZE = 4;

/** The revision pins the corpus and every setting that changes its vector space. */
const corpusRevision = (model: EmbeddingIdentity, chunks: DocumentChunk[]): string =>
  sha256(JSON.stringify({
    tag: model.tag,
    digest: model.digest,
    dimension: model.dimension,
    context: model.context,
    runtimeVersion: model.runtimeVersion,
    documentPrefix: model.documentPrefix,
    queryPrefix: model.queryPrefix,
    chunkRevision: CHUNK_REVISION,
    chunkBytes: CHUNK_BYTES,
    overlapBytes: OVERLAP_BYTES,
    chunks: chunks.map(chunk => [chunk.id, chunk.documentHash, chunk.contentHash, chunk.source]),
  }));

const payloadFor = (chunk: DocumentChunk, model: EmbeddingIdentity, revision: string): Record<string, unknown> => ({
  text: chunk.text,
  contentHash: chunk.contentHash,
  documentHash: chunk.documentHash,
  source: chunk.source,
  embeddingDigest: model.digest,
  embeddingDimension: model.dimension,
  revision,
  chunkRevision: CHUNK_REVISION,
});

/** Compare JSON payloads independently of Qdrant's property order. */
const canonicalJson = (value: unknown): string => {
  if (Array.isArray(value)) {
    return '[' + value.map(canonicalJson).join(',') + ']';
  }

  if (isRecord(value)) {
    return '{' + Object.keys(value).sort().map(key => JSON.stringify(key) + ':' + canonicalJson(value[key])).join(',') + '}';
  }

  return JSON.stringify(value);
};

const verifyPoints = (expected: Map<string, Record<string, unknown>>, actual: StoredPoint[]): Set<string> => {
  const found = new Set<string>();

  for (const point of actual) {
    const payload = expected.get(point.id);

    // Refuse to overwrite unknown or inconsistent existing data.
    if (!payload || found.has(point.id) || canonicalJson(payload) !== canonicalJson(point.payload)) {
      throw new Error('Stored point identity or payload does not match the corpus revision');
    }

    // A payload-only point must never be treated as a completed embedding.
    if (point.vector.length !== payload.embeddingDimension || !point.vector.some(value => value !== 0)) {
      throw new Error('Stored point has an invalid vector');
    }

    found.add(point.id);
  }

  return found;
};

interface IndexOptions {
  alias: string;
  model: string;
  chunks: DocumentChunk[];
  gateway: GatewayClient;
  qdrant: QdrantClient;
  signal: AbortSignal;
}

/** Resume a deterministic collection and publish it only after every point is verified. */
const indexCorpus = async ({ alias, model, chunks, gateway, qdrant, signal }: IndexOptions) => {
  if (!validAlias(alias) || !chunks.length) {
    throw new Error('Invalid ingestion alias or empty corpus');
  }

  const identity = await gateway.identity(model);
  const revision = corpusRevision(identity, chunks);
  const collection = collectionPrefix(alias, identity, identity.context) + revision;

  if (chunks.some(chunk => Buffer.byteLength(identity.documentPrefix + chunk.text) > identity.context)) {
    throw new Error('Chunk exceeds the selected embedding model context');
  }

  const previous = await qdrant.aliasTarget(alias);

  if (previous && !previous.startsWith(alias + '_v')) {
    throw new Error('Alias points to an unrelated collection');
  }

  await qdrant.ensureCollection(collection, identity.dimension);

  if (await qdrant.count(collection) > chunks.length) {
    throw new Error('Existing collection contains unexpected points');
  }

  let reused = 0;
  let inserted = 0;

  // Commit and verify small batches independently for interrupted-run recovery.
  for (let offset = 0; offset < chunks.length; offset += BATCH_SIZE) {
    signal.throwIfAborted();

    const batch = chunks.slice(offset, offset + BATCH_SIZE);
    const expected = new Map(batch.map(chunk => [chunk.id, payloadFor(chunk, identity, revision)]));
    const existing = verifyPoints(expected, await qdrant.retrieve(collection, [...expected.keys()]));
    const missing = batch.filter(chunk => !existing.has(chunk.id));

    reused += existing.size;

    if (!missing.length) {
      continue;
    }

    const vectors = await gateway.embed(identity, missing.map(chunk => identity.documentPrefix + chunk.text));
    const points: QdrantPoint[] = missing.map((chunk, index) => {
      const vector = vectors[index];
      const payload = expected.get(chunk.id);

      if (!vector || !payload) {
        throw new Error('Embedding batch is incomplete');
      }

      return { id: chunk.id, vector, payload };
    });

    await qdrant.upsert(collection, points);

    // A confirmed write must contain every expected ID and payload.
    const verified = verifyPoints(expected, await qdrant.retrieve(collection, [...expected.keys()]));

    if (verified.size !== batch.length) {
      throw new Error('Incomplete collection batch');
    }

    inserted += missing.length;
  }

  if (await qdrant.count(collection) !== chunks.length) {
    throw new Error('Collection point count does not match the corpus');
  }

  // Recheck identity in case the gateway was redeployed during ingestion.
  if (canonicalJson(await gateway.identity(model)) !== canonicalJson(identity)) {
    throw new Error('Embedding identity changed while indexing');
  }

  signal.throwIfAborted();
  await qdrant.activate(alias, collection);

  return { alias, collection, revision, model: identity.id, dimension: identity.dimension, chunks: chunks.length, inserted, reused };
};

export { indexCorpus, corpusRevision };
