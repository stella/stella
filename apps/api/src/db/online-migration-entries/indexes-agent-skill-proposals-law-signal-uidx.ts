import type { OnlineMigrationEntry } from "../online-migration-entry";
import { SKILL_LAW_PROPOSAL_UNIQUE_INDEXES } from "../online-unique-indexes";

export default {
  id: "indexes-agent-skill-proposals-law-signal-uidx",
  introducedBy: "20261226060000_skill_law_proposal_signal_index",
  lifecycle: "pending",
  type: "indexes",
  values: [...SKILL_LAW_PROPOSAL_UNIQUE_INDEXES],
} satisfies OnlineMigrationEntry;
