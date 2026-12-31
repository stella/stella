// @stll/oxlint-plugin's no-thinned-neutral plugin, gated by its dated
// changed-lines rollout in scripts/guard-rollouts/no-thinned-neutral.json.
import plugin from "@stll/oxlint-plugin/no-thinned-neutral";

import { withGuardRollout } from "./with-guard-rollout.ts";

export default withGuardRollout({
  plugin,
  rollout: "no-thinned-neutral",
});
