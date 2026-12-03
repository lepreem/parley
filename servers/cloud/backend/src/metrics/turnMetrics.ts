import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import type { TurnStep } from "@parley/contract";
import { logger } from "@parley/server-kit/runtime/logger";

export type RecordedStep = TurnStep & {
  operationId: string;
  parentOperationId: string | undefined;
};

type StepContext = {
  log: Pick<typeof logger, "info">;
  startedAt: number;
  parentOperationId?: string;
  depth?: number;
  /** Each step as it completes, for a turn that reports its stats. */
  steps?: RecordedStep[];
};

const stepContext = new AsyncLocalStorage<StepContext>();

/**
 * Durations are reported to two decimals throughout: finer than that is noise
 * from the timer itself, and coarser loses the sub-millisecond steps.
 */
const roundMs = (ms: number) => Math.round(ms * 100) / 100;

/** Milliseconds since a `performance.now()` mark, rounded the same way. */
export const msSince = (mark: number) => roundMs(performance.now() - mark);

export function withStepMetrics<T>(context: StepContext, run: () => T): T {
  return stepContext.run(context, run);
}

/** A turn's timings: its log, when its request came in, and each step so far. */
export type TurnMetrics = {
  log: Pick<typeof logger, "info">;
  startedAt: number;
  steps: RecordedStep[];
};

/**
 * Times every step of a turn from here (after auth and body validation).
 * Each step logs "Message preparation operation completed"; the claims and
 * the reads that run beside them share a promiseAllId, so the slowest of them
 * is what the turn waited for. The steps are kept too, for the stats the
 * turn's `done` carries.
 */
export function withTurnMetrics<T>(
  conversationId: string,
  run: (metrics: TurnMetrics) => T,
): T {
  const metrics: TurnMetrics = {
    log: logger.child({
      controller: "messages",
      requestId: randomUUID(),
      conversationId,
    }),
    startedAt: performance.now(),
    steps: [],
  };
  return withStepMetrics(metrics, () => run(metrics));
}

export async function measureStep<T>(
  operation: string,
  promiseAllId: string | undefined,
  run: () => PromiseLike<T>,
  details?: Record<string, number | boolean>,
): Promise<T> {
  const context = stepContext.getStore();
  if (!context) return await run();

  const operationId = randomUUID();
  const startedAt = performance.now();
  let outcome = "fulfilled";
  try {
    return await stepContext.run(
      {
        ...context,
        parentOperationId: operationId,
        depth: (context.depth ?? 0) + 1,
      },
      run,
    );
  } catch (error) {
    outcome = "rejected";
    throw error;
  } finally {
    const finishedAt = performance.now();
    const step = {
      operation,
      operationId,
      parentOperationId: context.parentOperationId,
      depth: context.depth ?? 0,
      startOffsetMs: roundMs(startedAt - context.startedAt),
      durationMs: roundMs(finishedAt - startedAt),
    };
    context.steps?.push(step);
    context.log.info("Message preparation operation completed", {
      operation,
      operationId,
      parentOperationId: step.parentOperationId,
      promiseAllId,
      outcome,
      durationMs: step.durationMs,
      startOffsetMs: step.startOffsetMs,
      completedAfterMs: roundMs(finishedAt - context.startedAt),
      ...details,
    });
  }
}

/**
 * Recorded steps as a tree read top to bottom: by when they started, each
 * followed by the steps it ran. Sorting by start alone would put a step's
 * own steps under whichever step started beside it.
 */
export function stepsInOrder(steps: readonly RecordedStep[]): TurnStep[] {
  const byStart = steps.toSorted((a, b) => a.startOffsetMs - b.startOffsetMs);
  const ordered: TurnStep[] = [];
  const visit = (parentOperationId: string | undefined) => {
    for (const step of byStart) {
      if (step.parentOperationId !== parentOperationId) continue;
      const { operation, depth, startOffsetMs, durationMs } = step;
      ordered.push({ operation, depth, startOffsetMs, durationMs });
      visit(step.operationId);
    }
  };
  visit(undefined);
  return ordered;
}
