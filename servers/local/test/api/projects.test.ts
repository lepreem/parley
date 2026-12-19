import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../src/db", async () =>
  (await import("../helpers/inMemoryDb")).inMemoryDbModule(),
);

import { MAX_PROJECTS } from "@parley/contract/limits";
import { db } from "../../src/db";
import { createApp } from "../../src/app";
import { findConversationInstructions } from "../../src/data/projects.data";
import { originHeaders } from "../helpers/headers";
import { deleteAllRows } from "../helpers/inMemoryDb";

const MISSING = "00000000-0000-4000-8000-000000000000";

async function request(path: string, init: RequestInit = {}) {
  return (await createApp()).request(`http://localhost${path}`, {
    ...init,
    headers: { ...originHeaders(), ...init.headers },
  });
}

function sendJson(path: string, method: string, body: unknown) {
  return request(path, {
    method,
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

async function createdProject(name = "Thesis", instructions?: string) {
  const res = await sendJson("/projects", "POST", { name, instructions });
  expect(res.status).toBe(201);
  return (await res.json()) as { id: string; instructions: string };
}

async function conversation(id: string) {
  const res = await request(`/conversations/${id}`);
  return (await res.json()) as { projectId: string | null };
}

beforeEach(async () => {
  await deleteAllRows(db);
});

describe("/projects", () => {
  it("makes, lists, changes and deletes a project", async () => {
    const project = await createdProject("Thesis", "Cite sources.");
    expect(project).toMatchObject({ instructions: "Cite sources." });

    const patched = await sendJson(`/projects/${project.id}`, "PATCH", {
      name: "Thesis 2",
    });
    expect(await patched.json()).toMatchObject({
      name: "Thesis 2",
      instructions: "Cite sources.",
    });

    const listed = (await (await request("/projects")).json()) as {
      projects: unknown[];
    };
    expect(listed.projects).toHaveLength(1);

    expect(
      (await request(`/projects/${project.id}`, { method: "DELETE" })).status,
    ).toBe(200);
    expect(await (await request("/projects")).json()).toEqual({ projects: [] });
  });

  it("starts a project with no instructions", async () => {
    expect(await createdProject("Plain")).toMatchObject({ instructions: "" });
  });

  it("refuses a name that's blank and a change that changes nothing", async () => {
    expect((await sendJson("/projects", "POST", { name: "  " })).status).toBe(
      400,
    );
    const { id } = await createdProject();
    expect((await sendJson(`/projects/${id}`, "PATCH", {})).status).toBe(400);
  });

  it(`stops at ${MAX_PROJECTS} projects`, async () => {
    for (let n = 0; n < MAX_PROJECTS; n++) await createdProject(`P${n}`);

    const res = await sendJson("/projects", "POST", { name: "One more" });

    expect(res.status).toBe(409);
  });

  it("answers 404 for a project that isn't there", async () => {
    expect(
      (await sendJson(`/projects/${MISSING}`, "PATCH", { name: "x" })).status,
    ).toBe(404);
    expect(
      (await request(`/projects/${MISSING}`, { method: "DELETE" })).status,
    ).toBe(404);
  });
});

describe("a chat's project", () => {
  it("starts a chat in a project, and answers with its instructions", async () => {
    const project = await createdProject("Thesis", "Cite sources.");

    const res = await sendJson("/conversations", "POST", {
      projectId: project.id,
    });
    const chat = (await res.json()) as { id: string; projectId: string };

    expect(chat.projectId).toBe(project.id);
    expect(await findConversationInstructions(chat.id)).toBe("Cite sources.");
  });

  it("won't start a chat in a project that isn't there", async () => {
    const res = await sendJson("/conversations", "POST", {
      projectId: MISSING,
    });
    expect(res.status).toBe(404);
  });

  it("moves a chat in and out, and leaves it in none when the project goes", async () => {
    const project = await createdProject();
    const chat = (await (
      await sendJson("/conversations", "POST", {})
    ).json()) as {
      id: string;
      projectId: string | null;
    };
    expect(chat.projectId).toBeNull();
    expect(await findConversationInstructions(chat.id)).toBe("");

    const moved = await sendJson(`/conversations/${chat.id}/project`, "PUT", {
      projectId: project.id,
    });
    expect(await moved.json()).toMatchObject({ projectId: project.id });

    await request(`/projects/${project.id}`, { method: "DELETE" });
    expect(await conversation(chat.id)).toMatchObject({ projectId: null });

    const out = await sendJson(`/conversations/${chat.id}/project`, "PUT", {
      projectId: null,
    });
    expect(out.status).toBe(200);
  });

  it("won't move a chat into a project that isn't there", async () => {
    const chat = (await (
      await sendJson("/conversations", "POST", {})
    ).json()) as {
      id: string;
    };
    const res = await sendJson(`/conversations/${chat.id}/project`, "PUT", {
      projectId: MISSING,
    });
    expect(res.status).toBe(404);
  });
});
