/**
 * Parley's own routes as tools the chat model can call for the user whose
 * turn it's answering: `agentTools.<what>`.
 *
 * A route becomes one by being wrapped in agentTool where it's declared. Once
 * the app is built, install() finds every wrapped route under its full path;
 * a turn then offers them to the model and runs each call the model makes by
 * sending the route's request to the app, in this process, as that user (see
 * agentCallUser.ts for why nothing from outside can do the same).
 *
 * A tool marked `async` leaves work going after it answers; asyncWork.ts says
 * how its result reaches the model later.
 */

import type { Hono } from "hono";
import { logger } from "@parley/server-kit/runtime/logger";
import type { chat } from "../ai";
import * as data from "../data";
import type { AgentCallUser } from "./agentCallUser";
import {
  readyCallsFor,
  STARTED_NOTE,
  type AsyncResult,
  type AsyncSource,
  type StartedAsyncCall,
} from "./asyncWork";
import { collectAgentTools, definitionsFor, type AgentTool } from "./registry";
import { runAgentTool } from "./run";

export { agentTool } from "./agentTool";
export { readAgentCallUser } from "./agentCallUser";
export {
  workMayBeDone,
  type AsyncSource,
  type StartedAsyncCall,
} from "./asyncWork";

const log = logger.child({ component: "agent-tools" });

let installed:
  | {
      app: Hono;
      tools: Map<string, AgentTool>;
      sources: Map<string, AsyncSource>;
    }
  | undefined;

/**
 * Finds the tools among the app's routes, and takes the sources of the work
 * the async ones start. Called once, after the last app.route(): the turn
 * code is imported by the routes, so it can't import the app back.
 */
export function install(app: Hono, sources: readonly AsyncSource[]): void {
  const tools = collectAgentTools(app);
  const byKind = new Map(sources.map((source) => [source.kind, source]));
  for (const tool of tools.values()) {
    if (tool.async && !byKind.has(tool.async.waitsFor))
      throw new Error(
        `Agent tool ${tool.name} waits for ${tool.async.waitsFor}, which has no source`,
      );
  }
  installed = { app, tools, sources: byKind };
}

/** Which turn the tools are for. */
export type Turn = {
  /** Whose turn it is: every call runs as them. */
  user: AgentCallUser;
  /** The chat it's in, which the model is told so it needn't look it up. */
  conversationId: string;
  /** Hears of each call to an offered tool as it starts. */
  onCall: (name: string) => void;
  /**
   * Hears of each call to an async tool whose work started, for the reply to
   * save. Without it, async tools aren't offered: a reply to a background
   * tool's result doesn't start more.
   */
  onAsyncStarted?: (call: StartedAsyncCall) => void;
};

/** The tools for one turn; none before install(). */
export function forTurn({
  user,
  conversationId,
  onCall,
  onAsyncStarted,
}: Turn): chat.FunctionTools {
  const current = installed;
  if (!current) return { definitions: [], instructions: "", run: notInstalled };

  const definitions = definitionsFor(current.tools, user.tier, {
    async: onAsyncStarted !== undefined,
  });
  const offered = new Set(definitions.map((definition) => definition.name));
  return {
    definitions,
    // The same from turn to turn of a chat, so it sits in the cached prefix.
    instructions: `You are inside Parley, a chat app, and can act in it for the user with your tools. Only do what the user asked for. This chat's id is ${conversationId}.`,
    run: async (name, rawArguments, signal) => {
      log.info("Agent tool called", { conversationId, tool: name });
      const tool = current.tools.get(name);
      // Offered or not is checked again here: a model can name any tool.
      if (!tool || !offered.has(name))
        return JSON.stringify({
          status: 404,
          body: { message: `There's no tool called ${name}` },
        });
      onCall(name);
      const output = await runAgentTool(
        current.app,
        tool,
        rawArguments,
        user,
        signal,
      );
      if (!tool.async || !onAsyncStarted) return output;

      const resourceId = startedWorkId(output, tool.async.idFrom);
      // Turned away, or an answer without the id: nothing is under way.
      if (resourceId === undefined) return output;
      onAsyncStarted({
        toolName: tool.name,
        kind: tool.async.waitsFor,
        resourceId,
      });
      return `${output}\n${STARTED_NOTE}`;
    },
  };
}

/** The work's id from a successful answer, as runAgentTool gives it. */
function startedWorkId(output: string, idFrom: string): string | undefined {
  try {
    const { status, body } = JSON.parse(output) as {
      status: number;
      body: unknown;
    };
    if (status < 200 || status >= 300) return undefined;
    const id = (body as Record<string, unknown> | null)?.[idFrom];
    return typeof id === "string" ? id : undefined;
  } catch {
    // Cut for length, so not an answer that only carries an id.
    return undefined;
  }
}

/**
 * The calls ready for the model once the work they wait on may be over,
 * from a message on the queue (see asyncWork.ts).
 */
export async function readyCalls(work: {
  kind: string;
  resourceId: string;
  userId: string;
}): Promise<string[]> {
  return readyCallsFor(installedSources(), work);
}

/**
 * Marks ready the calls whose work is over but whose news never came, and
 * returns every call due to the model: the sweep's half of asyncWork.ts.
 */
export async function sweepCalls(): Promise<string[]> {
  const sources = installedSources();
  for (const work of await data.asyncToolCalls.findPending()) {
    await readyCallsFor(sources, work);
  }
  return data.asyncToolCalls.findResumable();
}

/** What came of a call's work, for the message the model is asked with. */
export async function resultOf(call: {
  kind: string;
  resourceId: string;
  userId: string;
}): Promise<AsyncResult> {
  const source = installedSources().get(call.kind);
  if (!source) throw new Error(`No source for ${call.kind} work`);
  return source.resultOf(call.userId, call.resourceId);
}

function installedSources() {
  if (!installed) throw new Error("agentTools.install() hasn't been called");
  return installed.sources;
}

async function notInstalled(): Promise<string> {
  throw new Error("agentTools.install() hasn't been called");
}
