export const QUEUE_OPERATION_TIMEOUT_MS = 5_000;

/** A queue operation exceeded QUEUE_OPERATION_TIMEOUT_MS. */
export class QueueTimeoutError extends Error {
  override readonly name = 'QueueTimeoutError';
}

export function withinQueueTimeout<T>(work: Promise<T>, what: string, ms = QUEUE_OPERATION_TIMEOUT_MS): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new QueueTimeoutError(`${what} did not answer within ${ms} ms`)), ms);
  });
  // The abandoned operation may reject later; that must not become an
  // unhandled rejection.
  work.catch(() => undefined);
  return Promise.race([work, deadline]).finally(() => clearTimeout(timer));
}
