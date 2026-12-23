import { HttpError } from '../errors/httpError.js';

/**
 * Serialize access to shared inference memory across chat, retrieval and embedding requests.
 *
 * One request owns the slot. Additional callers wait in FIFO order up to the configured
 * limit. A cancelled waiter leaves the queue without consuming the next turn.
 * Use withInferenceSlot for a complete operation, including its asynchronous cleanup.
 */
class ChatQueue {
  /**
   * @param limit Maximum number of waiting requests, excluding the active request.
   */
  constructor(private readonly limit: number) { }

  private active = false;
  private waiters: { start: () => void }[] = [];

  /**
   * Hold the slot until the operation settles, including its last write and provider cleanup.
   *
   * @param signal Cancels a queued request. Forward it to the operation for cancellation after admission.
   * @param operation Work to run exclusively. Nested stages must reuse the current slot.
   * @returns The result of the operation after releasing ownership.
   * @throws On cancellation, queue saturation or failure of the operation.
   */
  async withInferenceSlot<T>(signal: AbortSignal, operation: () => Promise<T>): Promise<T> {
    const release = await this.acquire(signal);

    try {
      signal.throwIfAborted();
      return await operation();
    } finally {
      release();
    }
  }

  /**
   * Acquires the active slot or waits for ownership to pass from its current holder.
   * @param signal Request cancellation signal.
   * @returns Release callback, to be called once by the holder.
   * @throws If the queue is full or the caller cancels before admission.
   */
  async acquire(signal: AbortSignal): Promise<() => void> {
    signal.throwIfAborted();

    // With no active holder, the new request can acquire immediately.
    if (!this.active) {
      this.active = true;

      return () => this.release();
    }

    // Bound waiting requests independently of the active inference.
    if (this.waiters.length >= this.limit) {
      throw new HttpError(429, 'Chat queue is full');
    }

    return new Promise<() => void>((resolve, reject) => {
      const waiter = {
        start: () => {
          signal.removeEventListener('abort', abort);
          resolve(() => this.release());
        },
      };

      /** Remove this pending waiter before rejecting it so the next handoff reaches a live request. */
      const abort = () => {
        const index = this.waiters.indexOf(waiter);
        if (index !== -1) {
          this.waiters.splice(index, 1);
        }

        reject(signal.reason);
      };

      // Register both the FIFO waiter and its cancellation listener before yielding.
      this.waiters.push(waiter);
      signal.addEventListener('abort', abort, { once: true });
    });
  }

  /**
   * Releases the active slot, transferring ownership to the oldest waiter if present.
   */
  release(): void {
    const waiter = this.waiters.shift();

    // Keep active=true during handoff so another request cannot bypass the waiters.
    if (waiter) {
      waiter.start();
    } else {
      this.active = false;
    }
  }
}

export { ChatQueue };
