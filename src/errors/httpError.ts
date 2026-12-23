/**
 * Carry a status and a message that the HTTP adapters may expose to clients.
 * Use a sanitized description here because provider errors can contain private request data.
 */
class HttpError extends Error {
  /**
   * @param status HTTP status code.
   * @param message Message safe to return to the client.
   */
  constructor(public readonly status: number, message: string) {
    super(message);
  }
}

export { HttpError };
