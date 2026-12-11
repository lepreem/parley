import { z } from "zod";
import type { CreateProjectBody, UpdateProjectBody } from "@parley/contract";
import {
  MAX_PROJECT_INSTRUCTIONS_LENGTH,
  MAX_PROJECT_NAME_LENGTH,
} from "@parley/contract/limits";
import { takesBody } from "@parley/server-kit/http/takesBody";
import { CTX_KEYS } from "../keys";

export const projectReqParamSchema = z.object({
  [CTX_KEYS.projectId]: z.string().uuid(),
});

const nameSchema = z
  .string()
  .trim()
  .min(1, "Name must not be empty")
  .max(MAX_PROJECT_NAME_LENGTH, "Name is too long");

const instructionsSchema = z
  .string()
  .max(MAX_PROJECT_INSTRUCTIONS_LENGTH, "Instructions are too long");

/** Body for POST /projects. */
export const projectCreateBodySchema = takesBody<CreateProjectBody>()(
  z.object({
    [CTX_KEYS.projectName]: nameSchema,
    [CTX_KEYS.projectInstructions]: instructionsSchema.optional(),
  }),
);

/** Body for PATCH /projects/:projectId: at least one thing to change. */
export const projectUpdateBodySchema = takesBody<UpdateProjectBody>()(
  z
    .object({
      [CTX_KEYS.projectName]: nameSchema.optional(),
      [CTX_KEYS.projectInstructions]: instructionsSchema.optional(),
    })
    .refine(
      (body) =>
        body[CTX_KEYS.projectName] !== undefined ||
        body[CTX_KEYS.projectInstructions] !== undefined,
      "Nothing to change",
    ),
);
