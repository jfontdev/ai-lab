/** Error with a client-facing HTTP status and message. */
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
