import { createHash } from 'node:crypto';
import type { EmbeddingModel } from './embeddingModel.js';

type VectorSpace = Pick<EmbeddingModel, 'tag' | 'digest' | 'dimension' | 'runtimeVersion' | 'documentPrefix' | 'queryPrefix'>;

/** Readers can verify the vector space without access to the original corpus. */
export const collectionPrefix = (alias: string, model: VectorSpace, context: number): string => {
  const identity = [
    model.tag, model.digest, model.dimension, context,
    model.runtimeVersion, model.documentPrefix, model.queryPrefix,
  ];

  const hash = createHash('sha256').update(JSON.stringify(identity)).digest('hex');
  return `${alias}_v2_${hash}_`;
};

/** Restrict library names to the AI Lab namespace shared by lock files and Qdrant collections. */
export const validAlias = (alias: string) => alias.length <= 40 && /^ai_lab_rag(?:_[a-z0-9]+)*$/.test(alias);
