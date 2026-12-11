import { Hono } from "hono";
import * as conversationsController from "../controllers/conversations.controller";
import {
  validateReqParams,
  validateReqBody,
} from "../middleware/validate.middleware";
import { CTX_KEYS } from "../keys";
import {
  conversationReqParamSchema,
  conversationCreateBodySchema,
  conversationPatchBodySchema,
  conversationMoveBodySchema,
} from "../schema/conversations.schema";
import { messagesRouter } from "./messages.router";
import { toolApprovalsRouter } from "./toolApprovals.router";

export const conversationsRouter = new Hono();

conversationsRouter.get("/", conversationsController.handleListConversations);

conversationsRouter.post(
  "/",
  validateReqBody(conversationCreateBodySchema),
  conversationsController.handleCreateConversation,
);

conversationsRouter.get(
  `/:${CTX_KEYS.conversationId}`,
  validateReqParams(conversationReqParamSchema),
  conversationsController.handleGetConversation,
);

conversationsRouter.patch(
  `/:${CTX_KEYS.conversationId}`,
  validateReqParams(conversationReqParamSchema),
  validateReqBody(conversationPatchBodySchema),
  conversationsController.handlePatchConversation,
);

conversationsRouter.put(
  `/:${CTX_KEYS.conversationId}/project`,
  validateReqParams(conversationReqParamSchema),
  validateReqBody(conversationMoveBodySchema),
  conversationsController.handleMoveConversation,
);

conversationsRouter.delete(
  `/:${CTX_KEYS.conversationId}`,
  validateReqParams(conversationReqParamSchema),
  conversationsController.handleDeleteConversation,
);

conversationsRouter.route(
  `/:${CTX_KEYS.conversationId}/messages`,
  messagesRouter,
);

conversationsRouter.route(
  `/:${CTX_KEYS.conversationId}/tool-approvals`,
  toolApprovalsRouter,
);
