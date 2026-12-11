import type { Context } from "hono";
import type { Project, ProjectsResponse } from "@parley/contract";
import { MAX_PROJECTS } from "@parley/contract/limits";
import { CTX_KEYS } from "../keys";
import * as data from "../data";

function toProjectJson(row: data.projects.ProjectRow): Project {
  return {
    id: row.id,
    name: row.name,
    instructions: row.instructions,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

/** GET /projects — most recently made first. */
export async function handleListProjects(c: Context) {
  const rows = await data.projects.findProjects();
  return c.json({
    projects: rows.map(toProjectJson),
  } satisfies ProjectsResponse);
}

/** POST /projects */
export async function handleCreateProject(c: Context) {
  const row = await data.projects.createProject({
    name: c.get(CTX_KEYS.projectName),
    instructions: c.get(CTX_KEYS.projectInstructions),
  });
  if (!row) {
    return c.json(
      {
        message: `You can have ${MAX_PROJECTS} projects. Delete one to make another.`,
      },
      409,
    );
  }
  return c.json(toProjectJson(row), 201);
}

/** PATCH /projects/:projectId — rename, or change the instructions. */
export async function handleUpdateProject(c: Context) {
  const row = await data.projects.updateProject(c.get(CTX_KEYS.projectId), {
    name: c.get(CTX_KEYS.projectName),
    instructions: c.get(CTX_KEYS.projectInstructions),
  });
  if (!row) return c.json({ message: "Project not found" }, 404);
  return c.json(toProjectJson(row));
}

/** DELETE /projects/:projectId — its chats stay, in no project. */
export async function handleDeleteProject(c: Context) {
  const row = await data.projects.deleteProject(c.get(CTX_KEYS.projectId));
  if (!row) return c.json({ message: "Project not found" }, 404);
  return c.json({ message: "Project deleted" }, 200);
}
