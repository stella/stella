import { expect, spyOn, test } from "bun:test";

import { remainingCycleMs } from "@/api/lib/legal-search/cycle-deadline";

import {
  createSourceStoredTotalAdmission,
  SOURCE_STORED_TOTAL_OPERATION_BUDGET_MS,
} from "./source-total-admission";

test("one cycle admits at most one long-read unit even when three units fit its budget", async () => {
  const clock = spyOn(performance, "now").mockReturnValue(0);
  try {
    const deadline = {
      expiresAt: 3 * SOURCE_STORED_TOTAL_OPERATION_BUDGET_MS,
      signal: new AbortController().signal,
    };
    let reads = 0;
    const admit = createSourceStoredTotalAdmission({
      readVerdict: async () => {
        reads += 1;
        return { kind: "normal", signals: [] };
      },
    });
    expect(await admit({ deadline })).toBe("granted");
    expect(remainingCycleMs(deadline)).toBe(
      2 * SOURCE_STORED_TOTAL_OPERATION_BUDGET_MS,
    );
    expect(await admit({ deadline })).toBe("out_of_time");
    expect(await admit({ deadline })).toBe("out_of_time");
    expect(remainingCycleMs(deadline)).toBe(
      2 * SOURCE_STORED_TOTAL_OPERATION_BUDGET_MS,
    );
    expect(reads).toBe(1);
  } finally {
    clock.mockRestore();
  }
});

for (const kind of ["stop", "unknown", "degraded"] as const) {
  test(`fresh ${kind} load verdict controls count admission`, async () => {
    const clock = spyOn(performance, "now").mockReturnValue(0);
    try {
      const deadline = {
        expiresAt: SOURCE_STORED_TOTAL_OPERATION_BUDGET_MS + 5000,
        signal: new AbortController().signal,
      };
      const admit = createSourceStoredTotalAdmission({
        readVerdict: async () => ({ kind, signals: [] }),
      });
      const expectedAdmission = {
        stop: "held",
        unknown: "unknown",
        degraded: "granted",
      } as const;
      expect(await admit({ deadline })).toBe(expectedAdmission[kind]);
      expect(remainingCycleMs(deadline)).toBe(
        kind === "degraded"
          ? 5000
          : SOURCE_STORED_TOTAL_OPERATION_BUDGET_MS + 5000,
      );
    } finally {
      clock.mockRestore();
    }
  });
}

test("an absent, exhausted or aborted cycle cannot read load or admit housekeeping", async () => {
  const clock = spyOn(performance, "now").mockReturnValue(0);
  try {
    let reads = 0;
    const admit = createSourceStoredTotalAdmission({
      readVerdict: async () => {
        reads += 1;
        return { kind: "normal", signals: [] };
      },
    });
    const aborted = new AbortController();
    aborted.abort();
    for (const deadline of [
      {
        expiresAt: SOURCE_STORED_TOTAL_OPERATION_BUDGET_MS - 1,
        signal: new AbortController().signal,
      },
      {
        expiresAt: SOURCE_STORED_TOTAL_OPERATION_BUDGET_MS + 5000,
        signal: aborted.signal,
      },
    ]) {
      expect(await admit({ deadline })).toBe("out_of_time");
    }
    expect(reads).toBe(0);
  } finally {
    clock.mockRestore();
  }
});

test.each(["abort", "elapsed"] as const)(
  "%s during the load read is rechecked before charging",
  async (condition) => {
    let now = 0;
    const clock = spyOn(performance, "now").mockImplementation(() => now);
    try {
      const controller = new AbortController();
      const deadline = {
        expiresAt: SOURCE_STORED_TOTAL_OPERATION_BUDGET_MS + 5000,
        signal: controller.signal,
      };
      const admit = createSourceStoredTotalAdmission({
        readVerdict: async () => {
          if (condition === "abort") {
            controller.abort();
          } else {
            now = 6000;
          }
          return { kind: "normal", signals: [] };
        },
      });
      expect(await admit({ deadline })).toBe("out_of_time");
      expect(remainingCycleMs(deadline)).toBe(
        condition === "abort"
          ? SOURCE_STORED_TOTAL_OPERATION_BUDGET_MS + 5000
          : SOURCE_STORED_TOTAL_OPERATION_BUDGET_MS - 1000,
      );
    } finally {
      clock.mockRestore();
    }
  },
);

test("concurrent admissions cannot reserve the same remaining operation budget", async () => {
  const clock = spyOn(performance, "now").mockReturnValue(0);
  try {
    const deadline = {
      expiresAt: 3 * SOURCE_STORED_TOTAL_OPERATION_BUDGET_MS,
      signal: new AbortController().signal,
    };
    const release = Promise.withResolvers<undefined>();
    let reads = 0;
    const admit = createSourceStoredTotalAdmission({
      readVerdict: async () => {
        reads += 1;
        await release.promise;
        return { kind: "normal", signals: [] };
      },
    });
    const first = admit({ deadline });
    const second = admit({ deadline });
    expect(reads).toBe(2);
    release.resolve(undefined);
    expect(await Promise.all([first, second])).toEqual([
      "granted",
      "out_of_time",
    ]);
    expect(remainingCycleMs(deadline)).toBe(
      2 * SOURCE_STORED_TOTAL_OPERATION_BUDGET_MS,
    );
  } finally {
    clock.mockRestore();
  }
});

test("a long-read admission reserves 130 seconds rather than a planner-sized charge", async () => {
  const clock = spyOn(performance, "now").mockReturnValue(0);
  try {
    const deadline = {
      expiresAt: 200_000,
      signal: new AbortController().signal,
    };
    const admit = createSourceStoredTotalAdmission({
      readVerdict: async () => ({ kind: "normal", signals: [] }),
    });
    expect(await admit({ deadline })).toBe("granted");
    expect(remainingCycleMs(deadline)).toBe(70_000);
  } finally {
    clock.mockRestore();
  }
});

test("start revalidation spends one reservation and rejects a later stop verdict", async () => {
  const clock = spyOn(performance, "now").mockReturnValue(0);
  try {
    const deadline = {
      expiresAt: 135_000,
      signal: new AbortController().signal,
    };
    let stopped = false;
    let reads = 0;
    const admit = createSourceStoredTotalAdmission({
      readVerdict: async () => {
        reads += 1;
        return { kind: stopped ? "stop" : "normal", signals: [] };
      },
    });
    expect(await admit({ deadline, phase: "start" })).toBe("out_of_time");
    expect(reads).toBe(0);
    expect(await admit({ deadline })).toBe("granted");
    expect(remainingCycleMs(deadline)).toBe(5000);
    expect(await admit({ deadline, phase: "start" })).toBe("granted");
    expect(remainingCycleMs(deadline)).toBe(5000);
    stopped = true;
    expect(await admit({ deadline, phase: "start" })).toBe("held");
    expect(remainingCycleMs(deadline)).toBe(5000);
    expect(reads).toBe(3);
  } finally {
    clock.mockRestore();
  }
});

for (const ending of ["elapsed", "aborted"] as const) {
  test(`a granted reservation cannot start after its ${ending} cycle budget`, async () => {
    const clock = spyOn(performance, "now").mockReturnValue(0);
    try {
      const abort = new AbortController();
      const deadline = { expiresAt: 135_000, signal: abort.signal };
      let reads = 0;
      const admit = createSourceStoredTotalAdmission({
        readVerdict: async () => {
          reads += 1;
          return { kind: "normal", signals: [] };
        },
      });
      expect(await admit({ deadline })).toBe("granted");
      if (ending === "elapsed") {
        clock.mockReturnValue(5001);
      } else {
        abort.abort();
      }
      expect(await admit({ deadline, phase: "start" })).toBe("out_of_time");
      expect(reads).toBe(1);
    } finally {
      clock.mockRestore();
    }
  });
}

for (const kind of ["stop", "unknown"] as const) {
  test(`a ${kind} verdict read after the cycle's time ran short is out of time`, async () => {
    const clock = spyOn(performance, "now").mockReturnValue(0);
    try {
      const deadline = {
        expiresAt: 135_000,
        signal: new AbortController().signal,
      };
      // The read itself spends six seconds: 129 are left, under the 130 a
      // count needs.
      const admit = createSourceStoredTotalAdmission({
        readVerdict: async () => {
          clock.mockReturnValue(6000);
          return { kind, signals: [] };
        },
      });
      expect(await admit({ deadline })).toBe("out_of_time");
      expect(remainingCycleMs(deadline)).toBe(129_000);
    } finally {
      clock.mockRestore();
    }
  });

  test(`a ${kind} verdict read past the end of a granted cycle is out of time at its start`, async () => {
    const clock = spyOn(performance, "now").mockReturnValue(0);
    try {
      const deadline = {
        expiresAt: 135_000,
        signal: new AbortController().signal,
      };
      let starting = false;
      const admit = createSourceStoredTotalAdmission({
        readVerdict: async () => {
          if (!starting) {
            return { kind: "normal", signals: [] };
          }
          clock.mockReturnValue(5001);
          return { kind, signals: [] };
        },
      });
      expect(await admit({ deadline })).toBe("granted");
      starting = true;
      expect(await admit({ deadline, phase: "start" })).toBe("out_of_time");
    } finally {
      clock.mockRestore();
    }
  });
}
