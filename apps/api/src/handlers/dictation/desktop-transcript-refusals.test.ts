import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  expect,
  test,
} from "bun:test";

import { readDesktopTranscriptMatter } from "@/api/lib/dictation/desktop-transcript-access";
import { changedRows } from "@/api/tests/helpers/changed-rows";
import {
  AUDIO,
  CLEANED,
  FOLDER,
  openTranscriptSaves,
} from "@/api/tests/helpers/desktop-transcript-saves";
import type {
  Desktop,
  TranscriptSaves,
} from "@/api/tests/helpers/desktop-transcript-saves";
import { getTestDb, releaseTestDb } from "@/api/tests/security/test-utils";
import type { TestDatabase } from "@/api/tests/security/test-utils";

// Apart from the saves that are filed: each of these compares every stored row
// before and after, which takes memory of its own.

let database: TestDatabase;
let saves: TranscriptSaves;

// timeout: migrates and seeds the shared test database on a first run.
beforeAll(async () => {
  database = await getTestDb();
}, 120_000);

beforeEach(async () => {
  saves = await openTranscriptSaves(database);
});

afterEach(async () => {
  await saves.close();
});

afterAll(async () => {
  await releaseTestDb();
});

test("a matter archived after the save was allowed receives nothing", async () => {
  const { archiveMatter, ids, save, store } = saves;
  const { changes, result } = await changedRows(database, {
    act: async () =>
      await save(
        { folder: FOLDER },
        {
          readMatter: async (...matter) => {
            const allowed = await readDesktopTranscriptMatter(...matter);
            await archiveMatter();
            return allowed;
          },
        },
      ),
    neighbors: [ids.wsA2],
  });

  expect(result.status).toBe(409);
  expect(Object.keys(changes)).toEqual(["workspaces"]);
  expect(store.requests).toEqual([]);
});

type Refusal = {
  because: string;
  body?: () => Record<string, unknown>;
  desktop?: Desktop;
  status: number;
};

const REFUSALS: Refusal[] = [
  {
    because: "without the dictation decision",
    desktop: { emailVerified: false },
    status: 403,
  },
  {
    because: "without the right to create documents",
    desktop: { readOnly: true },
    status: 403,
  },
  {
    because: "for a matter the member does not see",
    body: () => ({ matterId: saves.ids.wsA2 }),
    status: 404,
  },
  {
    because: "without paragraphs",
    body: () => ({ paragraphs: [] }),
    status: 422,
  },
  { because: "without a title", body: () => ({ title: "   " }), status: 422 },
  {
    because: "past four hours",
    body: () => ({
      paragraphs: [{ startMs: 4 * 60 * 60 * 1000 + 1, text: "late" }],
    }),
    status: 422,
  },
  {
    because: "with cleaned-up text and no folder",
    body: () => ({ cleaned: CLEANED }),
    status: 422,
  },
  {
    because: "with a recording and no folder",
    body: () => ({ audio: AUDIO }),
    status: 422,
  },
  {
    because: "with a folder that has no label",
    body: () => ({ folder: { ...FOLDER, instructionsLabel: "" } }),
    status: 422,
  },
  {
    because: "with an unknown field",
    body: () => ({ cleaned: { ...CLEANED, extra: true }, folder: FOLDER }),
    status: 422,
  },
];

test.each(REFUSALS)(
  "a save $because is refused and stores nothing",
  async ({ body = () => ({}), desktop, status }) => {
    const { changes, result } = await changedRows(database, {
      act: async () => await saves.save(body(), desktop),
    });

    expect(result.status).toBe(status);
    expect(changes).toEqual({});
    expect(saves.store.requests).toEqual([]);
  },
);
