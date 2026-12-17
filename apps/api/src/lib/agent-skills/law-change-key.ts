import { SCOUT_KEY } from "@stll/api-contract/signals";
import { sha256Hex } from "@stll/sha256/bun";

type Provision = {
  skillId: string;
  country: string;
  eli: string;
  anchor: string;
};

export const provisionKey = (row: Provision) =>
  JSON.stringify([row.skillId, row.country, row.eli, row.anchor]);

export const lawChangeDedupeKey = (citation: Provision, versionKey: string) =>
  `${SCOUT_KEY.LAW_CHANGE}:${sha256Hex(JSON.stringify([provisionKey(citation), versionKey]))}`;
