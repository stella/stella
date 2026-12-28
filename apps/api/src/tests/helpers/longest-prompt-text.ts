import { panic } from "better-result";
import type { AnyColumn } from "drizzle-orm";

import { desktopRunnerAttachmentPath } from "@stll/api-contract/desktop-runner";
import { COUNTRY_CODES } from "@stll/country-codes";
import type { CountryCode } from "@stll/country-codes";
import { listSkillMetadata } from "@stll/skills";

import type { UserContext } from "@/api/handlers/chat/chat-prompt";
import { userContextSchema } from "@/api/handlers/chat/chat-schema";
import type { LocalRunSkillTool } from "@/api/handlers/chat/local-run-skills";
import { CHAT_SKILL_SOURCE } from "@/api/lib/agent-skills/skills";
import { LIMITS } from "@/api/lib/limits";
import { namespaceSkillToolName } from "@/api/lib/mcp-upstream/namespace";
import { sanitizeFilename } from "@/api/lib/sanitize-filename";

/**
 * The longest values a prompt can be built from, each read from the column,
 * the request schema or the function that limits it.
 */

/** Twice as long once a prompt quotes it, and past every cut a section makes. */
export const LONGEST_NAME = '"'.repeat(600);

/** The most characters `column` stores. */
export const columnMaxChars = (column: AnyColumn): number =>
  "length" in column && typeof column.length === "number"
    ? column.length
    : panic(`Column ${column.name} has no length limit`);

/** `column` filled with a character that quoting doubles. */
export const longestIn = (column: AnyColumn): string =>
  '"'.repeat(columnMaxChars(column));

/** The most characters a bounded text of a request schema takes. */
const schemaMaxChars = (schema: { pipe: readonly object[] }): number =>
  schema.pipe
    .flatMap((action) =>
      "type" in action &&
      action.type === "max_length" &&
      "requirement" in action &&
      typeof action.requirement === "number"
        ? [action.requirement]
        : [],
    )
    .at(0) ?? panic("The schema bounds no length");

const { entries } = userContextSchema;

export const LONGEST_USER_CONTEXT: UserContext = {
  userName: "n".repeat(schemaMaxChars(entries.userName)),
  locale: "l".repeat(schemaMaxChars(entries.locale)),
  timezone: "z".repeat(schemaMaxChars(entries.timezone)),
  wordEditAuthorName: "a".repeat(
    schemaMaxChars(entries.wordEditAuthorName.wrapped),
  ),
  wordEditShortcut: "s".repeat(
    schemaMaxChars(entries.wordEditShortcut.wrapped),
  ),
};

const STORED_FILE_ID = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";

/** The names a stored file can have whose paths are the longest: of letters,
 *  of characters of two units, and one the prompt does not write out. */
export const LONGEST_FILE_PATHS = ["n", "\u{1f4c4}", "`"].map((character) =>
  desktopRunnerAttachmentPath(
    STORED_FILE_ID,
    sanitizeFilename(character.repeat(600)),
  ),
);

const regionNames = new Intl.DisplayNames(["en"], { type: "region" });

/** As many jurisdictions as an organization may have, the longest names. */
export const LONGEST_JURISDICTIONS = COUNTRY_CODES.map(
  (countryCode: CountryCode) => ({
    chars: (regionNames.of(countryCode) ?? countryCode).length,
    countryCode,
  }),
)
  .toSorted((one, other) => other.chars - one.chars)
  .slice(0, LIMITS.practiceJurisdictionsPerOrganization)
  .map(({ countryCode }, index) => ({ countryCode, isPrimary: index === 0 }));

/** stella's own skills, as a run's MCP server serves them. */
export const BUILT_IN_SKILL_TOOLS: readonly LocalRunSkillTool[] =
  listSkillMetadata().map(({ description, name }) => ({
    description,
    name,
    source: CHAT_SKILL_SOURCE.builtIn,
    toolName: namespaceSkillToolName(name),
  }));

/** An installed skill whose slug and tool name are as long as they can be. */
export const installedSkillTool = (
  slug: string,
  slugMaxChars: number,
): LocalRunSkillTool => {
  const name = slug.padEnd(slugMaxChars, "x").slice(0, slugMaxChars);
  return {
    description: "Reviews a lease against the firm's positions. ".repeat(20),
    name,
    source: CHAT_SKILL_SOURCE.installed,
    toolName: namespaceSkillToolName(name),
  };
};
