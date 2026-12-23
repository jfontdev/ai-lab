import type { ModelEntry } from '../domain/modelCatalog.js';

/** Optional text-only artifact verified with the pinned Vulkan build. */
export const llamaReference: ModelEntry = {
  id: 'gemma4:e2b-llama-vulkan',
  provider: 'llama.cpp',
  device: 'Vulkan0',
  runtimeVersion: '18e1bd7e513971330432b4d0f5b217cf5237dbc1',
  tag: 'gemma4:e2b-llama-vulkan',
  digest: 'dd5b0c84716c320785457ce17cb3368026c2538b3b28db290b88a1c72176e2e2',
  quantization: 'Q4_K_M',
  capabilities: ['text'],
  validatedContext: 4096,
  weightBytes: 6178839072,
  peakVramBytes: 1861623808,
  minRamAvailableBytes: 5390409728,

  // Reserve one GiB of general RAM as a conservative initial operational allowance.
  estimatedRamBytes: 1073741824,
  benchmark: {
    source: 'benchmarks/baselines/runtime-comparison.csv: 2026-12-22-final-repeated-e2b-vulkan / 2026-12-22-chat-e2b-corrected-vulkan',
    generationTps: 26.753,
    warmTtftSeconds: 0.060,
    coldTtftSeconds: 0.455,
    qualityPassed: 1,
    qualityTotal: 5,
  },
  enabled: true,
  compatible: true,
};
