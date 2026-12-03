/**
 * The stream's items until `signal` aborts; then it throws the signal's
 * reason and closes the stream, which ends the request behind it.
 *
 * Passing the signal to `fetch` is not enough. Node's fetch stops following a
 * request's signal once the Request object has been garbage collected, which
 * for a streamed response is within seconds: measured on Node 22.23.4, an
 * abort after that changes nothing and the stream runs on to its end. So the
 * stop button, the time limits and shutdown would all be ignored by a reply
 * that had been streaming for a while. Here the reader stops on the signal
 * itself, whatever the request does.
 */
export async function* untilAborted<T>(
  stream: AsyncIterable<T>,
  signal: AbortSignal,
): AsyncGenerator<T> {
  const iterator = stream[Symbol.asyncIterator]();

  let onAbort = () => {};
  const aborted = new Promise<never>((_, reject) => {
    onAbort = () => reject(signal.reason);
  });
  // Raced below; alone, a rejection nobody is waiting on would be unhandled.
  aborted.catch(() => {});
  if (signal.aborted) onAbort();
  else signal.addEventListener("abort", onAbort, { once: true });

  try {
    for (;;) {
      const next = await Promise.race([iterator.next(), aborted]);
      if (next.done) return;
      yield next.value;
    }
  } finally {
    signal.removeEventListener("abort", onAbort);
    // Closes the stream if it's still open. Not awaited: it waits for a read
    // in progress, which a stalled provider never finishes.
    void Promise.resolve(iterator.return?.()).catch(() => {});
  }
}
