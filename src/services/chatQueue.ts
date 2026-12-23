import { HttpError } from '../errors/httpError.js';

/** Coordinates a single active request and a bounded FIFO of cancellable waiters. */
class ChatQueue {
  /**
   * @param limit Maximum number of waiting requests, excluding the active request.
   */
  constructor(private readonly limit: number) { }

  private active = false;
  private waiters: { start: () => void }[] = [];

  /** Keep ownership until the last write and provider cleanup have settled. */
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
   * @throws If the queue is full.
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

      // Remove cancelled waiters so they cannot receive a slot later.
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
