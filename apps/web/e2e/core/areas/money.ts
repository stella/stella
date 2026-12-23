import type { WorkflowArea } from "./area";

const tags = {} as const;

export const moneyArea = {
  tags,
  required: {},
  writes: {},
  asks: {},
  reads: {},
} as const satisfies WorkflowArea<typeof tags>;
