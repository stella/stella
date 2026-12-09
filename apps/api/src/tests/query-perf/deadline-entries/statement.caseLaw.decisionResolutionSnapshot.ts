import { sharedPoolTimeoutPolicy } from "@/api/db/shared-pool-timeouts";

// The row write runs on the shared pool under its statement timeout.
export default sharedPoolTimeoutPolicy.effectiveStatementTimeoutMs ?? undefined;
