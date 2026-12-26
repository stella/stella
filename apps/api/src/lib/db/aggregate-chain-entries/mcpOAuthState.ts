import type { AggregateName } from "../aggregate-lock";

// A connector, then what goes with it: its removal and a member who connects
// serialize in this order.
export default [
  "mcpConnector",
  "mcpOAuthState",
] as const satisfies readonly AggregateName[];
