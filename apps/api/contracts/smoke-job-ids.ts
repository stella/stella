import type { DECLARED_SCHEDULER_JOBS } from "@/api/lib/scheduler/jobs";
import type { SmokeJobId } from "@/api/lib/smoke-session/store";

type DeclaredJobId = (typeof DECLARED_SCHEDULER_JOBS)[number]["id"];
type RequireDeclared<Id extends DeclaredJobId> = Id;

export type SmokeJobIdProof = RequireDeclared<SmokeJobId>;
