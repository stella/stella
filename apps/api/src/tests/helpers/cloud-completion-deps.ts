import type { CustomerCompletionDeps } from "@/api/lib/ai-execution/customer-completion";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";

/**
 * The AI action owner's collaborators for a test that drives a call site's
 * cloud generation: the organization keeps AI off members' computers, so the
 * owner answers from the cloud without reading a runner.
 */
export const cloudOnlyCompletionDeps = (): CustomerCompletionDeps => ({
  control: asTestRaw<CustomerCompletionDeps["control"]>({}),
  runBell: asTestRaw<CustomerCompletionDeps["runBell"]>({}),
  readPolicy: async () => await Promise.resolve("off"),
  now: () => 0,
  answerMs: 60_000,
  pollMs: 1000,
});
