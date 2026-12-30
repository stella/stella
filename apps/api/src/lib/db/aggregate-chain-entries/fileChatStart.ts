import type { AggregateName } from "../aggregate-lock";

export default [
  "fileChatStart",
  "chatThread",
] as const satisfies readonly AggregateName[];
