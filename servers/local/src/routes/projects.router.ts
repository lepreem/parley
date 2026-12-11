import { Hono } from "hono";
import * as projectsController from "../controllers/projects.controller";
import { CTX_KEYS } from "../keys";
import {
  validateReqBody,
  validateReqParams,
} from "../middleware/validate.middleware";
import {
  projectCreateBodySchema,
  projectReqParamSchema,
  projectUpdateBodySchema,
} from "../schema/projects.schema";

export const projectsRouter = new Hono();

projectsRouter.get("/", projectsController.handleListProjects);

projectsRouter.post(
  "/",
  validateReqBody(projectCreateBodySchema),
  projectsController.handleCreateProject,
);

projectsRouter.patch(
  `/:${CTX_KEYS.projectId}`,
  validateReqParams(projectReqParamSchema),
  validateReqBody(projectUpdateBodySchema),
  projectsController.handleUpdateProject,
);

projectsRouter.delete(
  `/:${CTX_KEYS.projectId}`,
  validateReqParams(projectReqParamSchema),
  projectsController.handleDeleteProject,
);
