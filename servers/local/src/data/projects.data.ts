import { MAX_PROJECTS } from "@parley/contract/limits";
import { count, desc, eq } from "drizzle-orm";
import { Conversations, db, Projects } from "../db";

const projectColumns = {
  id: Projects.id,
  name: Projects.name,
  instructions: Projects.instructions,
  createdAt: Projects.createdAt,
  updatedAt: Projects.updatedAt,
};

export type ProjectRow = Pick<
  typeof Projects.$inferSelect,
  keyof typeof projectColumns
>;

/** Most recently made first. */
export async function findProjects() {
  return db
    .select(projectColumns)
    .from(Projects)
    .orderBy(desc(Projects.createdAt), desc(Projects.id));
}

/**
 * Null when there are already MAX_PROJECTS, the most the app's sidebar
 * offers. Counted and inserted in one transaction, which SQLite runs alone.
 */
export async function createProject(project: {
  name: string;
  instructions?: string | undefined;
}) {
  return db.transaction(async (tx) => {
    const [existing] = await tx.select({ count: count() }).from(Projects);
    if ((existing?.count ?? 0) >= MAX_PROJECTS) return null;

    const [row] = await tx
      .insert(Projects)
      .values({
        name: project.name,
        ...(project.instructions !== undefined
          ? { instructions: project.instructions }
          : {}),
      })
      .returning(projectColumns);
    return row ?? null;
  });
}

/** Null when there's no such project, which the caller reports as a 404. */
export async function updateProject(
  projectId: string,
  changes: { name?: string | undefined; instructions?: string | undefined },
) {
  const [row] = await db
    .update(Projects)
    .set({
      ...(changes.name !== undefined ? { name: changes.name } : {}),
      ...(changes.instructions !== undefined
        ? { instructions: changes.instructions }
        : {}),
      updatedAt: new Date(),
    })
    .where(eq(Projects.id, projectId))
    .returning(projectColumns);
  return row ?? null;
}

/**
 * Deletes the project for good. Its chats stay, in no project: the
 * conversations' foreign key sets their project_id to null.
 */
export async function deleteProject(projectId: string) {
  const [row] = await db
    .delete(Projects)
    .where(eq(Projects.id, projectId))
    .returning({ id: Projects.id });
  return row ?? null;
}

/**
 * What a turn in this conversation is answered with: its project's
 * instructions, or "" for a chat in no project.
 */
export async function findConversationInstructions(
  conversationId: string,
): Promise<string> {
  const [row] = await db
    .select({ instructions: Projects.instructions })
    .from(Conversations)
    .innerJoin(Projects, eq(Projects.id, Conversations.projectId))
    .where(eq(Conversations.id, conversationId))
    .limit(1);
  return row?.instructions ?? "";
}
