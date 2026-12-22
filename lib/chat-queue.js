const { HttpError } = require('./ollama');

/** Coordinates a single active request and a bounded FIFO of cancellable waiters. */
class ChatQueue {
  /**
   * @param {number} limit Maximum number of waiting requests, excluding the active request.
   */
  constructor(limit) {
    this.limit = limit;
    this.active = false;
    this.waiters = [];
  }

  /**
   * Acquires the active slot or waits for ownership to pass from its current holder.
   * @param {AbortSignal} signal Request cancellation signal.
   * @returns {Promise<() => void>} Release callback, to be called once by the holder.
   * @throws {HttpError} If the queue is full.
   */
  async acquire(signal) {
    signal.throwIfAborted();

    if (!this.active) {
      this.active = true;
      return () => this.release();
    }

    if (this.waiters.length >= this.limit) {
      throw new HttpError(429, 'Chat queue is full');
    }

    return new Promise((resolve, reject) => {
      const waiter = {
        start: () => {
          signal.removeEventListener('abort', abort);
          resolve(() => this.release());
        },
      };

      // Remove cancelled waiters so they cannot receive a slot later.
      const abort = () => {
        const index = this.waiters.indexOf(waiter);
        if (index !== -1) this.waiters.splice(index, 1);
        reject(signal.reason);
      };

      this.waiters.push(waiter);
      signal.addEventListener('abort', abort, { once: true });
    });
  }

  /**
   * Releases the active slot, transferring ownership to the oldest waiter if present.
   * @returns {void}
   */
  release() {
    const waiter = this.waiters.shift();

    // Keep active=true during handoff so another request cannot bypass the waiters.
    if (waiter) waiter.start();
    else this.active = false;
  }
}

module.exports = { ChatQueue };
