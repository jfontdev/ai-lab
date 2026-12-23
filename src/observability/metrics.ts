/**
 * Normalizes a non-negative integer counter while preserving genuine zero values.
 * @param value Reported counter.
 * @returns Valid counter, or null when unavailable.
 */
const count = (value: unknown): number | null => {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null;
};

/**
 * Converts a native nanosecond duration into seconds.
 * @param value Native duration in nanoseconds.
 * @returns Duration in seconds, or null when unavailable.
 */
const seconds = (value: unknown): number | null => {
  const valid = count(value);

  return valid === null ? null : valid / 1e9;
};

/**
 * Computes the token rate only when both inputs are meaningful.
 * @param tokens Token count.
 * @param duration Elapsed seconds.
 * @returns Tokens per second, or null for an undefined rate.
 */
const rate = (tokens: number | null, duration: number | null): number | null => {
  return tokens !== null && duration !== null && duration > 0 ? tokens / duration : null;
};

interface RequestTiming {
  /** Resolved model tag. */
  model: string;
  /** Time to the first generated fragment in seconds. */
  first: number | null;
  /** Time to the first visible fragment in seconds. */
  visible: number | null;
  /** Generation HTTP elapsed seconds. */
  elapsed: number;
  /** Queue elapsed seconds. */
  queue: number;
  /** Model admission elapsed seconds. */
  admission?: number;
  /** Time spent in the RAG stages before generation admission. */
  retrieval?: number;
  /** Total handler elapsed seconds. */
  requestElapsed?: number;
}

/**
 * Normalizes native terminal metrics and gateway-observed timings.
 * @param terminal Ollama's final NDJSON record.
 * @param timing Gateway-observed request timings.
 * @returns Serializable metrics, using null for unavailable counters and rates.
 */
const metrics = (terminal: Record<string, unknown>, timing: RequestTiming) => {
  // Native token counts may be missing; keep those distinct from genuine zero values.
  const prompt = count(terminal.prompt_eval_count);
  const generated = count(terminal.eval_count);

  // Count uncached prompt tokens only when the runtime reports a valid cache count.
  const reportedCache = count(terminal.prompt_eval_cached_count);
  const cached = prompt !== null && reportedCache !== null && reportedCache <= prompt
    ? reportedCache : null;
  const uncached = cached === null || prompt === null ? null : prompt - cached;

  // Convert the nanosecond timings once before computing rates.
  const prefillDuration = seconds(terminal.prompt_eval_duration);
  const generationDuration = seconds(terminal.eval_duration);

  return {
    model: timing.model,
    done_reason: typeof terminal.done_reason === 'string' ? terminal.done_reason : null,
    prompt_eval_count: prompt,
    prompt_eval_cached_count: cached,
    prompt_uncached_count: uncached,
    eval_count: generated,
    total_duration_s: seconds(terminal.total_duration),
    load_duration_s: seconds(terminal.load_duration),
    prompt_eval_duration_s: prefillDuration,
    eval_duration_s: generationDuration,
    prefill_basis: uncached === null ? 'reported-count-cache-unknown' : 'uncached',
    prefill_tps: rate(uncached ?? prompt, prefillDuration),
    generation_tps: rate(generated, generationDuration),
    ttft_first_s: timing.first,
    ttft_visible_s: timing.visible,
    elapsed_s: timing.elapsed,
    queue_s: timing.queue,
    admission_s: timing.admission,
    rag_pre_generation_s: timing.retrieval,
    request_elapsed_s: timing.requestElapsed,
  };
};

export { metrics };
export type InferenceMetrics = ReturnType<typeof metrics>;
