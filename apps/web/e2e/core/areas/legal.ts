import type { WorkflowArea } from "./area";

const tags = {} as const;

export const legalArea = {
  tags,
  required: {},
  writes: {},
  reads: {},
} as const satisfies WorkflowArea;
