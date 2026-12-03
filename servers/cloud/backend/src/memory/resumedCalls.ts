/** The background tool results this process is having the model answer. */

const answering = new Set<Promise<void>>();
let stopped = false;

/**
 * Runs `answer`, so `stop` can wait for it. Does nothing once stopped: a
 * call not yet claimed stays ready, and the next sweep to run anywhere
 * answers it.
 */
export async function answer(answer: () => Promise<void>): Promise<void> {
  if (stopped) return;
  const answered = answer();
  answering.add(answered);
  try {
    await answered;
  } finally {
    answering.delete(answered);
  }
}

/** Starts no more, and resolves once the ones being answered have ended. */
export async function stop(): Promise<void> {
  stopped = true;
  await Promise.allSettled(answering);
}
