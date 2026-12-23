import * as v from "valibot";

/** What a memory asserts. */
export const MEMORY_KINDS = [
  "preference",
  "instruction",
  "fact",
  "decision",
  "relationship",
] as const;

/** Never the whole firm's: a member manages firm memory in Settings. */
const REMEMBER_SCOPES = ["user", "matter"] as const;

const REMEMBER_CONTENT_MAX_CHARS = 2000;

/**
 * What `remember` takes. The server parses a call with it and the approval
 * card reads the same call with it, so the card names every argument the tool
 * acts on.
 */
export const rememberInputSchema = v.strictObject({
  content: v.pipe(
    v.string(),
    v.minLength(1),
    v.maxLength(REMEMBER_CONTENT_MAX_CHARS),
    v.description("The fact, preference, instruction or decision to remember"),
  ),
  kind: v.optional(
    v.pipe(
      v.picklist(MEMORY_KINDS),
      v.description(
        "What it is; `fact`, `decision` and `relationship` need scope `matter`",
      ),
    ),
    "preference",
  ),
  scope: v.optional(
    v.pipe(
      v.picklist(REMEMBER_SCOPES),
      v.description(
        "`user` (default): the member's own. `matter`: this chat's matter, for matter-specific memories",
      ),
    ),
    "user",
  ),
  replaces: v.optional(
    v.pipe(
      v.string(),
      v.uuid(),
      v.description(
        "memoryId of a saved memory of the same scope that this one replaces; it is archived",
      ),
    ),
  ),
});
