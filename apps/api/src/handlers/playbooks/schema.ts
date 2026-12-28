import * as v from "valibot";

import { displayNameSchema, resourceIdSchema } from "@/api/lib/custom-schema";
import { expectedUpdatedAtSchema } from "@/api/lib/optimistic-concurrency";
import {
  playbookPositionsSchema,
  playbookScopeSchema,
} from "@/api/lib/workflow/playbook-positions";

const playbookDefinitionFields = {
  name: displayNameSchema(),
  description: v.exactOptional(v.pipe(v.string(), v.maxLength(2000))),
  scope: v.exactOptional(playbookScopeSchema),
  positions: playbookPositionsSchema,
};

export const playbookDefinitionBodySchema = v.object(playbookDefinitionFields);

export const updatePlaybookDefinitionBodySchema = v.object({
  ...playbookDefinitionFields,
  expectedUpdatedAt: expectedUpdatedAtSchema,
});

export const approvePlaybookDefinitionBodySchema = v.object({
  expectedUpdatedAt: expectedUpdatedAtSchema,
});

export const playbookDefinitionParamsSchema = v.object({
  playbookId: resourceIdSchema("playbookDefinition"),
});
