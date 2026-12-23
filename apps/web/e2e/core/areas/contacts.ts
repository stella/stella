import type { WorkflowArea } from "./area";

const tags = {} as const;

export const contactsArea = {
  tags,
  required: {},
  writes: {},
  reads: {},
} as const satisfies WorkflowArea;
