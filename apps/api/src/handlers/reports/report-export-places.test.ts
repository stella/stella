import { panic } from "better-result";
import { describe, expect, test } from "bun:test";

import { rejectionOf } from "@stll/property-testing/rejection";

import {
  createReportExportPlaces,
  REPORT_EXPORT_PLACES,
} from "@/api/handlers/reports/report-export-places";
import type { MemberCallsStart } from "@/api/lib/ai-execution/member-action";

type Places = ReturnType<typeof createReportExportPlaces>;

/** An export that holds its place until it is ended. */
const holdPlace = async (places: Places, kind: MemberCallsStart) => {
  const running = Promise.withResolvers<undefined>();
  const end = Promise.withResolvers<undefined>();
  const settled = places.run({
    startsOn: async () => await Promise.resolve(kind),
    run: async () => {
      running.resolve(undefined);
      await end.promise;
    },
  });
  await running.promise;
  return async () => {
    end.resolve(undefined);
    return await settled;
  };
};

const tryPlace = async (places: Places, kind: MemberCallsStart) =>
  await places.run({
    startsOn: async () => await Promise.resolve(kind),
    run: async () => {
      await Promise.resolve();
    },
  });

describe("the places of a process's exports", () => {
  test("exports on computers leave every place of the cloud's free", async () => {
    const places = createReportExportPlaces();
    const onComputers = await Promise.all(
      Array.from(
        { length: REPORT_EXPORT_PLACES.computer },
        async () => await holdPlace(places, "computer"),
      ),
    );
    expect(await tryPlace(places, "computer")).toBe("no_place");
    const inCloud = await Promise.all(
      Array.from(
        { length: REPORT_EXPORT_PLACES.cloud },
        async () => await holdPlace(places, "cloud"),
      ),
    );
    // With every place taken, not even its kind is read.
    expect(
      await places.run({
        startsOn: () => panic("read without a place"),
        run: () => panic("run without a place"),
      }),
    ).toBe("no_place");
    const ended = await Promise.all(
      [...onComputers, ...inCloud].map(async (end) => await end()),
    );
    expect(new Set(ended)).toEqual(new Set(["ran"]));
    expect(await tryPlace(places, "computer")).toBe("ran");
  });

  test("an export that failed gives its place back", async () => {
    const places = createReportExportPlaces();
    const stopped = new DOMException("stopped");
    const failed = await Promise.all(
      Array.from(
        { length: REPORT_EXPORT_PLACES.cloud },
        async () =>
          await rejectionOf(
            places.run({
              startsOn: async () => await Promise.resolve("cloud"),
              run: async () => await Promise.reject(stopped),
            }),
          ),
      ),
    );
    expect(new Set(failed)).toEqual(new Set([stopped]));
    expect(await tryPlace(places, "cloud")).toBe("ran");
  });
});
