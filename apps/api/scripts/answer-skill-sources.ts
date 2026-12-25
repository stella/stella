// Dev-only preload the end-to-end stack adds to the API server for journeys
// that add a skill from the catalogue: its files are on GitHub, so
// `src/dev/mock-skill-source.ts` answers in GitHub's place. Everything up to
// the request and after the answer is the product's own code.
import { requireLocalDevOpen } from "@/api/runtime-mode";

// Refuse before importing the environment-owning modules.
requireLocalDevOpen("Test skill sources");

const { answerSkillSources } = await import("@/api/dev/mock-skill-source");
const { safeOutboundFetchBytes } =
  await import("@/api/lib/auth/authorized-outbound-fetch");
const { registerSkillSourceFetch } =
  await import("@/api/lib/skills/skill-package");

registerSkillSourceFetch(answerSkillSources(safeOutboundFetchBytes));
