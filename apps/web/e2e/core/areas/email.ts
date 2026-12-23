import type { WorkflowArea } from "./area";

const tags = {} as const;

export const emailArea = {
  tags,
  required: {},
  writes: {},
  asks: {},
  reads: {},
} as const satisfies WorkflowArea<typeof tags>;
