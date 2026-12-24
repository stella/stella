import { Result } from "better-result";

import type { CustomerCompletionDeps } from "@/api/lib/ai-execution/customer-completion";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";

/**
 * The AI action owner's collaborators for a test that drives a call site's
 * cloud generation: the organization keeps AI off members' computers and has a
 * cloud model, so the owner answers there without reading a runner.
 */
export const cloudOnlyCompletionDeps = (): CustomerCompletionDeps => ({
  control: asTestRaw<CustomerCompletionDeps["control"]>({}),
  runBell: asTestRaw<CustomerCompletionDeps["runBell"]>({}),
  readAccess: async () => await Promise.resolve("organization_off"),
  readCloud: () => ({ type: "usable" }),
  readSeat: async () => await Promise.resolve(Result.ok(undefined)),
  now: () => 0,
  answerMs: 60_000,
  pollMs: 1000,
});
