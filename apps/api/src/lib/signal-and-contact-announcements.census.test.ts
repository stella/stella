import { describe, expect, test } from "bun:test";
import path from "node:path";

/**
 * Whoever writes `signals` or `contacts` tells the organization's open tabs
 * that the set changed (`announceSignalSetChanged`,
 * `announceContactSetChanged`, or the `realtime` declaration of a handler), or
 * they keep showing rows that were deleted or changed. A writer either
 * announces itself, is announced by the handler that commits its transaction,
 * or is exempt for a stated reason. A new writer fails here until it picks one.
 *
 * It reads each file for a direct Drizzle write and for the announcement, so
 * it does not see:
 * - a second write in a file that already announces one;
 * - a table imported under another name or passed on as a value;
 * - raw SQL;
 * - rows the database removes or clears itself: a matter takes its signals
 *   along, an account its name on them;
 * - a change of who may see a row. A law signal shows while its skill does, so
 *   whatever deletes a skill announces the signals too: `skills/delete.ts`, a
 *   client's deletion (its bound skills go with it) and the account deletion.
 */
type AnnouncedSet = {
  writes: RegExp;
  announces: RegExp;
  /** Writers that run inside a caller's transaction: each caller announces. */
  announcedByCallers: Record<string, string[]>;
  exempt: Record<string, string>;
};

const ANNOUNCED_SETS: Record<string, AnnouncedSet> = {
  contacts: {
    writes: /\.(?:insert|update|delete)\(\s*contacts\s*\)/u,
    announces:
      /\bannounceContact(?:SetChanged|Deletion)\(|\brealtime: (?:contact(?:Delete)?RealtimeUpdates\b|organizationResourceSetUpdates\([^)]*\bRESOURCE_TYPE\.CONTACT\b)/u,
    announcedByCallers: {
      "handlers/contacts/create.ts": [
        "handlers/contacts/create.ts",
        "lib/review-organization/seed.ts",
      ],
      "handlers/contacts/delete.ts": [
        "handlers/contacts/delete.ts",
        "lib/review-organization/reset.ts",
      ],
      "handlers/contacts/update.ts": ["handlers/contacts/update.ts"],
      "lib/imports/upsert-by-external-id.ts": ["handlers/contacts/import.ts"],
      "lib/member-assignment-offboarding.ts": [
        "lib/auth/organization-member-removal.ts",
        "lib/delete-account.ts",
      ],
    },
    exempt: {
      "handlers/dev/routes.ts":
        "Development-only reset of a local organization.",
    },
  },
  signals: {
    writes: /\.(?:insert|update|delete)\(\s*signals\s*\)/u,
    announces: /\bannounceSignalSetChanged\(/u,
    announcedByCallers: {},
    exempt: {},
  },
};

const API_SRC = path.resolve(import.meta.dir, "..");

const isSource = (file: string) =>
  !file.endsWith(".test.ts") && !file.startsWith("tests/");

const readSource = async (file: string) =>
  await Bun.file(path.join(API_SRC, file)).text();

const writersOf = async (writes: RegExp) => {
  const writers: string[] = [];
  for await (const file of new Bun.Glob("**/*.ts").scan(API_SRC)) {
    if (isSource(file) && writes.test(await readSource(file))) {
      writers.push(file);
    }
  }
  return writers.toSorted();
};

describe.each(Object.entries(ANNOUNCED_SETS))(
  "%s announcements",
  (_table, { writes, announces, announcedByCallers, exempt }) => {
    test("every writer announces, is announced by its caller, or is exempt", async () => {
      const writers = await writersOf(writes);
      expect(writers).not.toEqual([]);
      const unannounced: string[] = [];
      for (const file of writers) {
        if (Object.hasOwn(exempt, file)) {
          continue;
        }
        for (const announcer of announcedByCallers[file] ?? [file]) {
          if (!announces.test(await readSource(announcer))) {
            unannounced.push(`${file} via ${announcer}`);
          }
        }
      }
      expect(unannounced).toEqual([]);
    });

    test("a shared contact writer names every file that calls it", async () => {
      for (const [file, callers] of Object.entries(announcedByCallers)) {
        if (!callers.includes(file)) {
          continue;
        }
        const writer = `import \\{[^}]*Handler\\b[^}]*\\} from "@/api/${file.slice(0, -".ts".length)}"`;
        const importers = await writersOf(new RegExp(writer, "u"));
        // The tools announce through `WRITE_TOOL_REALTIME`, which
        // `mcp-coverage-guard` holds equal to the routes' declarations.
        expect(
          importers.filter((importer) => !importer.startsWith("mcp/")),
        ).toEqual(callers.filter((caller) => caller !== file));
      }
    });

    test("the census names only files that still write the table", async () => {
      const writers = new Set(await writersOf(writes));
      const listed = [
        ...Object.keys(announcedByCallers),
        ...Object.keys(exempt),
      ];
      expect(listed.filter((file) => !writers.has(file))).toEqual([]);
    });
  },
);
