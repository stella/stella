import { Result } from "better-result";
import { and, eq } from "drizzle-orm";
import * as v from "valibot";

import { newNotificationRealtimeEvent } from "@stll/api-contract";

import { resultTx } from "@/api/db/safe-db";
import { comments } from "@/api/db/schema";
import { taskRealtimeUpdates } from "@/api/handlers/realtime-resource-sets";
import { ACCOUNT_ACCESS, createSafeHandler } from "@/api/lib/api-handlers";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import { resourceIdSchema } from "@/api/lib/custom-schema";
import { readTaskCommentInboxes } from "@/api/lib/entities/comments/audience";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { TASK_COMMENT_AUDIT_CHANGE } from "@/api/lib/tasks/task-change-audit";
