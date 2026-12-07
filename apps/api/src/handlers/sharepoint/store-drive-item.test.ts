import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import {
  DRIVE_ITEM_SURFACE,
  STORE_THREW,
  storeOrFail,
} from "@/api/handlers/sharepoint/store-drive-item";
import { DatabaseError } from "@/api/lib/errors/tagged-errors";
import {
  installRecordingLogger,
  type RecordingLogger,
} from "@/api/tests/helpers/recording-telemetry";

let logs: RecordingLogger;

beforeEach(() => {
  logs = installRecordingLogger();
});

afterEach(() => {
  logs.restore();
});

describe("a SharePoint file store that throws", () => {
  test.each([
    [DRIVE_ITEM_SURFACE.import, "sharepoint_import.store_threw"],
    [DRIVE_ITEM_SURFACE.pull, "sharepoint_pull.store_threw"],
  ] as const)(
    "in the %s is reported under that flow",
    async (surface, sink) => {
      expect(
        await storeOrFail(surface, async () => {
          await Promise.resolve();
          throw new DatabaseError({ message: "Connection lost" });
        }),
      ).toBe(STORE_THREW);

      expect(logs.records.map(({ message }) => message)).toContain(sink);
    },
  );
});
