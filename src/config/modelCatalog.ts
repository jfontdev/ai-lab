import type { ModelCatalog } from '../domain/modelCatalog.js';

export const gemmaContext = 65_536;

// VRAM rounded up to whole GiB from the 64K run. Timing baselines remain at 4K.
export const defaultCatalog: ModelCatalog = {
  "models": [
    {
      "id": "gemma4:e2b",
      "provider": "ollama",
      "runtimeVersion": "0.20.5",
      "tag": "gemma4:e2b",
      "digest": "7fbdbf8f5e45a75bb122155ed546e765b4d9c53a1285f62fd9f506baa1c5a47e",
      "quantization": "Q4_K_M",
      "capabilities": [
        "text",
        "vision",
        "audio",
        "tools",
        "reasoning",
        "structured"
      ],
      "structuredRequiresThinking": true,
      "validatedContext": gemmaContext,
      "weightBytes": 7162405886,
      "peakVramBytes": 8 * 1024 ** 3,
      "minRamAvailableBytes": 3456618496,
      "estimatedRamBytes": 2029178880,
      "benchmark": {
        "source": "benchmarks/baselines/2026-12-21-repeated/summary.csv",
        "generationTps": 24.724,
        "warmTtftSeconds": 0.371,
        "coldTtftSeconds": 3.718,
        "qualityPassed": 1,
        "qualityTotal": 5
      },
      "enabled": true,
      "compatible": true
    },
    {
      "id": "gemma4:e4b",
      "provider": "ollama",
      "runtimeVersion": "0.20.5",
      "tag": "gemma4:e4b",
      "digest": "c6eb396dbd5992bbe3f5cdb947e8bbc0ee413d7c17e2beaae69f5d569cf982eb",
      "quantization": "Q4_K_M",
      "capabilities": [
        "text",
        "vision",
        "audio",
        "tools",
        "reasoning",
        "structured"
      ],
      "structuredRequiresThinking": true,
      "validatedContext": gemmaContext,
      "weightBytes": 9608350718,
      "peakVramBytes": 11 * 1024 ** 3,
      "minRamAvailableBytes": 3184103424,
      "estimatedRamBytes": 2301693952,
      "benchmark": {
        "source": "benchmarks/baselines/2026-12-21-repeated/summary.csv",
        "generationTps": 12.871,
        "warmTtftSeconds": 0.534,
        "coldTtftSeconds": 4.556,
        "qualityPassed": 1,
        "qualityTotal": 5
      },
      "enabled": true,
      "compatible": true
    },
    {
      "id": "gemma4:26b",
      "provider": "ollama",
      "runtimeVersion": "0.20.5",
      "tag": "gemma4:26b",
      "digest": "5571076f3d70050487b26b341705799e0ab29b808164f90d20d4cf84f699d251",
      "quantization": "Q4_K_M",
      "capabilities": [
        "text",
        "vision",
        "tools",
        "reasoning",
        "structured"
      ],
      "structuredRequiresThinking": true,
      "validatedContext": gemmaContext,
      "weightBytes": 17987581215,
      "peakVramBytes": 20 * 1024 ** 3,
      "minRamAvailableBytes": 3253075968,
      "estimatedRamBytes": 2232721408,
      "benchmark": {
        "source": "benchmarks/baselines/2026-12-21-repeated/summary.csv",
        "generationTps": 13.594,
        "warmTtftSeconds": 1.251,
        "coldTtftSeconds": 8.143,
        "qualityPassed": 2,
        "qualityTotal": 5
      },
      "enabled": true,
      "compatible": true
    }
  ],
  "profiles": {
    "fast": [
      "gemma4:e2b",
      "gemma4:e4b",
      "gemma4:26b"
    ],
    "balanced": [
      "gemma4:e4b",
      "gemma4:e2b",
      "gemma4:26b"
    ],
    "quality": [
      "gemma4:26b",
      "gemma4:e4b",
      "gemma4:e2b"
    ],
    "auto": [
      "gemma4:e2b",
      "gemma4:e4b",
      "gemma4:26b"
    ]
  }
};
