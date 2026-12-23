import { availableMemory, availableVram } from '../providers/ollama.js';

/** Sample host memory while inference owns the slot. Unavailable counters stay null. */
const observeResources = () => {
  let minRam: number | null = null;
  let minVram: number | null = null;
  let peakRss = 0;
  let samples = 0;
  let pending: Promise<void> | undefined;

  /** Update memory extrema independently so an unavailable GPU counter does not discard the RAM sample. */
  const sample = async () => {
    const [ram, vram] = await Promise.allSettled([availableMemory(), availableVram()]);

    if (ram.status === 'fulfilled') {
      minRam = Math.min(minRam ?? ram.value, ram.value);
    }

    if (vram.status === 'fulfilled' && vram.value !== null) {
      minVram = Math.min(minVram ?? vram.value, vram.value);
    }

    peakRss = Math.max(peakRss, process.memoryUsage.rss());
    samples++;
  };

  // Avoid overlapping sysfs reads on a busy host and never fail inference for telemetry.
  /** Start a sample only after the previous asynchronous read settles, keeping at most one read in flight. */
  const tick = () => {
    if (!pending) {
      pending = sample().finally(() => { pending = undefined; });
    }
  };

  tick();
  const timer = setInterval(tick, 500);
  timer.unref();

  return async () => {
    clearInterval(timer);
    await pending;
    await sample();

    return { min_available_ram_bytes: minRam, min_available_vram_bytes: minVram, peak_gateway_rss_bytes: peakRss, resource_samples: samples };
  };
};

export { observeResources };
