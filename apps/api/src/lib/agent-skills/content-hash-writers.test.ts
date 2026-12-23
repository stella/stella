import { describe, expect, test } from "bun:test";
import path from "node:path";

// Everybody runs what these tables hold, so few modules may write them: an
// edit goes through writeSkillFolder, which keeps a published skill's changes
// in its draft. A module that writes content also derives the stored content
// hash from its owner; content-hash.db.test.ts proves the hash stays fresh.
const SRC_ROOT = path.join(import.meta.dir, "../..");
const SKILL_CONTENT_WRITE =
  /\.(?:insert|update)\(\s*agentSkills\s*\)|\.(?:insert|update|delete)\(\s*agentSkillResources\s*\)|INSERT INTO (?:public\.)?agent_skill(?:s|_resources)\b/u;
const CONTENT_HASH_IMPORT =
  /from "(?:@\/api\/lib\/agent-skills\/content-hash|\.\/content-hash)"/u;

type Writer = { content: "hashed" | "none"; why: string };

const WRITERS: Readonly<Record<string, Writer>> = {
  "handlers/skills/create.ts": {
    content: "hashed",
    why: "A new skill, which starts unpublished.",
  },
  "handlers/skills/update.ts": {
    content: "none",
    why: "On, off and invocation: settings of the skill, not its content.",
  },
  "lib/agent-skills/default-skills.ts": {
    content: "hashed",
    why: "Starter skills of a new member.",
  },
  "lib/agent-skills/publish-proposal.ts": {
    content: "hashed",
    why: "An accepted proposal goes live at once.",
  },
  "lib/agent-skills/skill-folder-write.ts": {
    content: "hashed",
    why: "Publishes a draft and edits a skill nobody has published.",
  },
  "lib/skills/install.ts": {
    content: "hashed",
    why: "A new skill from a package.",
  },
};

const skillContentWriters = async () => {
  const writers = new Map<string, string>();
  for await (const file of new Bun.Glob("**/*.ts").scan(SRC_ROOT)) {
    if (file.endsWith(".test.ts") || file.startsWith("tests/")) {
      continue;
    }
    const source = await Bun.file(path.join(SRC_ROOT, file)).text();
    if (SKILL_CONTENT_WRITE.test(source)) {
      writers.set(file, source);
    }
  }
  return writers;
};

describe("skill content writers", () => {
  test("only the listed modules write what everybody runs", async () => {
    const writers = await skillContentWriters();
    expect([...writers.keys()].toSorted()).toEqual(
      Object.keys(WRITERS).toSorted(),
    );
    const unhashed = [...writers].flatMap(([file, source]) =>
      WRITERS[file]?.content === "hashed" && !CONTENT_HASH_IMPORT.test(source)
        ? [file]
        : [],
    );
    expect(unhashed).toEqual([]);
  });
});
