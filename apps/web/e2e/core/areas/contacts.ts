import type { WorkflowArea } from "./area";

const tags = {} as const;

export const contactsArea = {
  tags,
  required: {},
  writes: {},
  asks: {},
  reads: {},
} as const satisfies WorkflowArea<typeof tags>;
