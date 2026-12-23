import type { WorkflowArea } from "./area";

const tags = {} as const;

export const emailArea = {
  tags,
  required: {},
  writes: {},
  reads: {},
} as const satisfies WorkflowArea;
