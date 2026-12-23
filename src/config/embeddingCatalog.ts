import type { EmbeddingModel } from '../domain/embeddingModel.js';

/** Locally measured retrieval candidates at context 2048. */
export const defaultEmbeddingCatalog: EmbeddingModel[] = [
  {
    "id": "embeddinggemma:300m",
    "provider": "ollama",
    "runtimeVersion": "0.20.5",
    "tag": "embeddinggemma:300m",
    "digest": "85462619ee721b466c5927d109d4cb765861907d5417b9109caebc4e614679f1",
    "quantization": "BF16",
    "license": "Gemma Terms of Use",
    "dimension": 768,
    "validatedContext": 2048,
    "weightBytes": 621875917,
    "peakVramBytes": 1138036736,
    "estimatedRamBytes": 1477668864,
    "documentPrefix": "title: none | text: ",
    "queryPrefix": "task: search result | query: ",
    "benchmark": {
      "source": "benchmarks/baselines/2026-12-23-embeddings/embeddinggemma-300m.json",
      "recallAt1": 1,
      "recallAt5": 1,
      "medianLatencyMs": 157.434
    },
    "enabled": true,
    "compatible": true
  },
  {
    "id": "qwen3-embedding:0.6b",
    "provider": "ollama",
    "runtimeVersion": "0.20.5",
    "tag": "qwen3-embedding:0.6b",
    "digest": "ac6da0dfba84a81fdbfbaf330198c33cd77c4cdfc53e8bc50eb581914a15621d",
    "quantization": "Q8_0",
    "license": "Apache-2.0",
    "dimension": 1024,
    "validatedContext": 2048,
    "weightBytes": 639150858,
    "peakVramBytes": 1442725888,
    "estimatedRamBytes": 1169326080,
    "documentPrefix": "",
    "queryPrefix": "Instruct: Given a search query, retrieve relevant passages that answer the query\nQuery:",
    "benchmark": {
      "source": "benchmarks/baselines/2026-12-23-embeddings/qwen3-embedding-0.6b.json",
      "recallAt1": 0.9166666666666666,
      "recallAt5": 1,
      "medianLatencyMs": 170.126
    },
    "enabled": true,
    "compatible": true
  }
];

export const defaultEmbeddingModel = 'embeddinggemma:300m';
