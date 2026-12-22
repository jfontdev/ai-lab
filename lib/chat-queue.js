const { HttpError } = require('./ollama');

// A single active request and a bounded FIFO of cancellable waiters.
class ChatQueue {
  constructor(limit) {
    this.limit = limit;
    this.active = false;
    this.waiters = [];
  }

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
      const abort = () => {
        const index = this.waiters.indexOf(waiter);
        if (index !== -1) this.waiters.splice(index, 1);
        reject(signal.reason);
      };
      this.waiters.push(waiter);
      signal.addEventListener('abort', abort, { once: true });
    });
  }

  release() {
    const waiter = this.waiters.shift();
    if (waiter) waiter.start();
    else this.active = false;
  }
}

module.exports = { ChatQueue };
