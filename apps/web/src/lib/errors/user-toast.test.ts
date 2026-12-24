import { CancelledError } from "@tanstack/react-query";
import { Result } from "better-result";
import { afterEach, describe, expect, mock, spyOn, test } from "bun:test";

import { MCP_HANDOFF_STEP_UP_REQUIRED } from "@stll/api-contract/mcp-web-handoff";
import { stellaToast } from "@stll/ui/toast";

import { getCoreTranslator } from "@/i18n/translator";
import { getAnalytics } from "@/lib/analytics/provider";
import { reportErrorOnce } from "@/lib/analytics/reported-error";
import { toAPIError } from "@/lib/errors/api";
import { GENERIC_FAILURE_TEXT_KEYS } from "@/lib/errors/generic-failure-texts";
import {
  detachedUserAction,
  fieldIssueOrToast,
  notifyUserError,
  notifyUserProblem,
  resetUserErrorReportDedupeForTests,
} from "@/lib/errors/user-toast";

const FAILURE = "That did not work";

/**
 * The reports this module makes. Other work in the process may report through
 * the same analytics singleton, so assertions count only user-visible reports.
 */
const userVisibleReports = (capture: {
  mock: { calls: readonly (readonly unknown[])[] };
}) =>
  capture.mock.calls.filter(([, options]) => {
    if (
      typeof options !== "object" ||
      options === null ||
      !("context" in options)
    ) {
      return false;
    }
    const { context } = options;
    return (
      typeof context === "object" &&
      context !== null &&
      "type" in context &&
      context.type === "user-visible"
    );
  });

/** Let the detached rejection handler run. */
const settle = async () => {
  for (let i = 0; i < 4; i += 1) {
    await Promise.resolve();
  }
};

afterEach(() => {
  resetUserErrorReportDedupeForTests();
  mock.restore();
});

describe("a failure a form shows itself", () => {
  const refused = () =>
    toAPIError({
      status: 400,
      value: { code: "some_refusal", message: "Refused" },
    });

  test("an issue on the field is returned and no toast is raised", () => {
    const add = spyOn(stellaToast, "add").mockReturnValue("failure-toast");
    const error = toAPIError({
      status: 422,
      value: {
        code: "validation",
        message: "Invalid request",
        issues: [{ field: "name", constraint: "required" }],
      },
    });

    expect(fieldIssueOrToast(error, "name", FAILURE)).toBeString();
    expect(add).not.toHaveBeenCalled();
  });

  test("an issue on a form that closed meanwhile becomes a toast", () => {
    spyOn(getAnalytics(), "captureError").mockImplementation(() => undefined);
    const add = spyOn(stellaToast, "add").mockReturnValue("failure-toast");
    const error = toAPIError({
      status: 422,
      value: {
        code: "validation",
        message: "Invalid request",
        issues: [{ field: "name", constraint: "required" }],
      },
    });

    expect(
      fieldIssueOrToast(error, "name", FAILURE, () => false),
    ).toBeUndefined();
    expect(add).toHaveBeenCalledTimes(1);
  });

  test("a failure no field can show becomes a toast", () => {
    spyOn(getAnalytics(), "captureError").mockImplementation(() => undefined);
    const add = spyOn(stellaToast, "add").mockReturnValue("failure-toast");

    expect(fieldIssueOrToast(refused(), "name", FAILURE)).toBeUndefined();
    expect(add).toHaveBeenCalledTimes(1);
  });
});

describe("notifyUserProblem", () => {
  test("shows expected validation without reporting it", () => {
    const capture = spyOn(getAnalytics(), "captureError").mockImplementation(
      () => undefined,
    );
    const add = spyOn(stellaToast, "add").mockReturnValue("problem-toast");

    notifyUserProblem("expected", FAILURE, { description: "Check the date." });

    expect(add).toHaveBeenCalledTimes(1);
    expect(add.mock.calls.at(0)?.[0]).toMatchObject({
      title: FAILURE,
      description: "Check the date.",
      type: "error",
    });
    expect(userVisibleReports(capture)).toEqual([]);
  });

  test("replaces the toast it is given", () => {
    const update = spyOn(stellaToast, "update").mockImplementation(
      () => undefined,
    );
    const add = spyOn(stellaToast, "add").mockReturnValue("problem-toast");

    notifyUserProblem("expected", FAILURE, { toastId: "upload-progress" });

    expect(add).not.toHaveBeenCalled();
    expect(update.mock.calls.at(0)?.[0]).toBe("upload-progress");
  });
});

describe("detachedUserAction", () => {
  test("a failed press is reported and shown", async () => {
    const capture = spyOn(getAnalytics(), "captureError").mockImplementation(
      () => undefined,
    );
    const add = spyOn(stellaToast, "add").mockReturnValue("failure-toast");
    const failure = new Error("navigation refused");

    detachedUserAction(Promise.reject(failure), {
      context: "test.press",
      failureMessage: FAILURE,
    });
    await settle();

    expect(capture).toHaveBeenCalledWith(failure, {
      fingerprintKey: "reportUserVisibleError:failure",
      scope: { type: "request", method: "GET", routeTemplate: "unknown" },
      context: {
        feature: "web",
        routeTemplate: "unknown",
        type: "user-visible",
      },
    });
    expect(add).toHaveBeenCalledTimes(1);
    expect(add.mock.calls.at(0)?.[0]).toMatchObject({ type: "error" });
  });

  test("a press that succeeds stays quiet", async () => {
    const capture = spyOn(getAnalytics(), "captureError").mockImplementation(
      () => undefined,
    );
    const add = spyOn(stellaToast, "add").mockReturnValue("failure-toast");

    detachedUserAction(Promise.resolve(), {
      context: "test.press",
      failureMessage: FAILURE,
    });
    await settle();

    expect(userVisibleReports(capture)).toEqual([]);
    expect(add).not.toHaveBeenCalled();
  });
});

describe("notifyUserError", () => {
  test("accepts caught unknowns and errors as causes", () => {
    spyOn(getAnalytics(), "captureError").mockImplementation(() => undefined);
    const add = spyOn(stellaToast, "add").mockReturnValue("failure-toast");
    const caught: unknown = new Error("caught");

    notifyUserError(caught, FAILURE);
    notifyUserError(new Error("plain"), FAILURE);

    expect(add).toHaveBeenCalledTimes(2);
  });

  test("only a missing write response replaces the usual error guidance", () => {
    spyOn(getAnalytics(), "captureError").mockImplementation(() => undefined);
    const add = spyOn(stellaToast, "add").mockReturnValue("failure-toast");
    const options = { unconfirmedWriteMessage: "Check the ledger first." };
    notifyUserError(
      toAPIError({ status: 0, value: null, kind: "timeout" }),
      FAILURE,
      options,
    );
    const refusedWrite = toAPIError({
      status: 400,
      value: { code: "some_refusal" },
    });
    notifyUserError(refusedWrite, FAILURE, options);
    expect(add.mock.calls).toEqual([
      [expect.objectContaining({ title: options.unconfirmedWriteMessage })],
      [expect.objectContaining({ title: FAILURE })],
    ]);
  });

  test("aborted fetches and silently cancelled reads are neither shown nor reported", () => {
    const capture = spyOn(getAnalytics(), "captureError").mockImplementation(
      () => undefined,
    );
    const add = spyOn(stellaToast, "add").mockReturnValue("failure-toast");
    const abort = new DOMException("Cancelled", "AbortError");
    const error = toAPIError({
      status: 0,
      value: null,
      kind: "aborted",
      cause: abort,
    });

    expect(notifyUserError(error, FAILURE)).toBe(false);
    expect(notifyUserError(abort, FAILURE)).toBe(false);
    const cancelled = new CancelledError({ silent: true });
    expect(notifyUserError(cancelled, FAILURE)).toBe(false);
    expect(userVisibleReports(capture)).toEqual([]);
    expect(add).not.toHaveBeenCalled();
  });

  test("a missing optional cause still reports the failed action", () => {
    const capture = spyOn(getAnalytics(), "captureError").mockImplementation(
      () => undefined,
    );
    const add = spyOn(stellaToast, "add").mockReturnValue("failure-toast");
    const optional = (cause: Error | undefined) => {
      notifyUserError(cause, FAILURE, { description: "Try again." });
    };

    optional(undefined);
    expect(capture).toHaveBeenCalledWith(
      expect.objectContaining({ area: "missing-cause" }),
      expect.objectContaining({ fingerprintKey: "action:missing-cause" }),
    );
    optional(new Error("refused"));

    expect(add).toHaveBeenCalledTimes(2);
    expect(add.mock.calls.at(0)?.[0]).toMatchObject({
      title: FAILURE,
      description: "Try again.",
      type: "error",
    });
    expect(userVisibleReports(capture)).toHaveLength(1);
  });

  test("reports two different notices of one cause", () => {
    const capture = spyOn(getAnalytics(), "captureError").mockImplementation(
      () => undefined,
    );
    spyOn(stellaToast, "add").mockReturnValue("failure-toast");
    const failure = new Error("save refused");

    notifyUserError(failure, "First notice");
    notifyUserError(failure, "Second notice");

    expect(userVisibleReports(capture)).toHaveLength(2);
  });

  test("reports the same notice of one cause once", () => {
    const capture = spyOn(getAnalytics(), "captureError").mockImplementation(
      () => undefined,
    );
    spyOn(stellaToast, "add").mockReturnValue("failure-toast");
    const failure = new Error("save refused");

    notifyUserError(failure, FAILURE);
    notifyUserError(failure, FAILURE);

    expect(userVisibleReports(capture)).toHaveLength(1);
  });

  test("reports the same notice once per occurrence", () => {
    const capture = spyOn(getAnalytics(), "captureError").mockImplementation(
      () => undefined,
    );
    spyOn(stellaToast, "add").mockReturnValue("failure-toast");
    const failure = new Error("save refused");

    notifyUserError(failure, FAILURE, { occurrence: "first" });
    notifyUserError(failure, FAILURE, { occurrence: "first" });
    notifyUserError(failure, FAILURE, { occurrence: "second" });

    expect(userVisibleReports(capture)).toHaveLength(2);
  });

  test("does not report a boundary error again at the root", () => {
    const capture = spyOn(getAnalytics(), "captureError").mockImplementation(
      () => undefined,
    );
    const failure = new Error("render failed");
    const report = (error: unknown) =>
      capture(error, {
        fingerprintKey: "notifyUserError:boundary",
        scope: { type: "handler", handlerId: "notifyUserError:boundary" },
      });

    reportErrorOnce(failure, report);
    reportErrorOnce(failure, report);

    expect(
      capture.mock.calls.filter(([reported]) => reported === failure),
    ).toHaveLength(1);
  });

  test("reports a visible error once with explicit route metadata", () => {
    const capture = spyOn(getAnalytics(), "captureError").mockImplementation(
      () => undefined,
    );
    spyOn(stellaToast, "add").mockReturnValue("failure-toast");
    const failure = new Error("private detail");

    notifyUserError(failure, FAILURE, {
      feature: "auth",
      routeTemplate: "/auth/error",
    });
    notifyUserError(failure, FAILURE, {
      feature: "auth",
      routeTemplate: "/auth/error",
    });

    expect(userVisibleReports(capture)).toHaveLength(1);
    expect(capture).toHaveBeenCalledWith(failure, {
      fingerprintKey: "reportUserVisibleError:failure",
      scope: { type: "request", method: "GET", routeTemplate: "/auth/error" },
      context: {
        feature: "auth",
        routeTemplate: "/auth/error",
        type: "user-visible",
      },
    });
  });

  test("reports an admission refusal while keeping its own notice", () => {
    const capture = spyOn(getAnalytics(), "captureError").mockImplementation(
      () => undefined,
    );
    const add = spyOn(stellaToast, "add").mockReturnValue("refusal-toast");
    const refusal = toAPIError({
      status: 403,
      value: { code: "action_not_enabled", message: "private detail" },
    });

    expect(notifyUserError(refusal, FAILURE)).toBe(false);

    expect(userVisibleReports(capture)).toHaveLength(1);
    expect(add.mock.calls.at(0)?.at(0)).toMatchObject({
      id: "action_not_enabled",
      type: "info",
    });
  });
});

describe("a lost connection", () => {
  const OWN_DESCRIPTION = "Your edits are kept";

  const shown = async (
    kind: "network" | "timeout" | "aborted",
    wrapped: boolean,
    fallback: string,
    options?: Parameters<typeof notifyUserError>[2],
  ) => {
    spyOn(getAnalytics(), "captureError").mockImplementation(() => undefined);
    const add = spyOn(stellaToast, "add").mockReturnValue("failure-toast");
    const failure = toAPIError({ status: 0, value: null, kind, cause: null });
    const caught = await Result.tryPromise(async () => {
      await Promise.resolve();
      throw failure;
    });
    if (!Result.isError(caught)) {
      throw new TypeError("Expected the call to fail");
    }
    notifyUserError(wrapped ? caught.error : failure, fallback, options);
    return {
      notices: add.mock.calls.map(([{ description, title }]) => ({
        description,
        title,
      })),
      sentence: failure.message,
    };
  };

  for (const { kind, name, wrapped } of [
    { kind: "network", name: "network, caught", wrapped: true },
    { kind: "network", name: "network, thrown", wrapped: false },
    { kind: "timeout", name: "timeout, caught", wrapped: true },
    { kind: "timeout", name: "timeout, thrown", wrapped: false },
  ] as const) {
    test(`${name}: the caller's own title stays, with the cause below`, async () => {
      const { notices, sentence } = await shown(kind, wrapped, FAILURE);
      expect(notices).toEqual([{ description: sentence, title: FAILURE }]);
    });

    test(`${name}: the caller's own description stays`, async () => {
      const { notices } = await shown(kind, wrapped, FAILURE, {
        description: OWN_DESCRIPTION,
      });
      expect(notices).toEqual([
        { description: OWN_DESCRIPTION, title: FAILURE },
      ]);
    });

    test(`${name}: a verified outcome stays beside the cause`, async () => {
      const { notices, sentence } = await shown(kind, wrapped, FAILURE, {
        description: FAILURE,
      });
      expect(notices).toEqual([{ description: FAILURE, title: sentence }]);
    });

    test(`${name}: a verified outcome stays under a generic title`, async () => {
      const { notices, sentence } = await shown(
        kind,
        wrapped,
        getCoreTranslator()("errors.actionFailed"),
        { description: OWN_DESCRIPTION },
      );
      expect(notices).toEqual([
        { description: OWN_DESCRIPTION, title: sentence },
      ]);
    });

    for (const key of GENERIC_FAILURE_TEXT_KEYS) {
      const generic = getCoreTranslator()(key);
      test(`${name}: the cause replaces "${generic}"`, async () => {
        const asTitle = await shown(kind, wrapped, generic, {
          description: generic,
        });
        expect(asTitle.notices).toEqual([
          { description: undefined, title: asTitle.sentence },
        ]);
        mock.restore();
        const asDescription = await shown(kind, wrapped, FAILURE, {
          description: generic,
        });
        expect(asDescription.notices).toEqual([
          { description: asDescription.sentence, title: FAILURE },
        ]);
      });
    }

    test(`${name}: a write that may have landed keeps its own advice`, async () => {
      const { notices } = await shown(kind, wrapped, FAILURE, {
        unconfirmedWriteMessage: "Check the list first",
      });
      expect(notices).toEqual([
        { description: undefined, title: "Check the list first" },
      ]);
    });
  }

  test.each([true, false])(
    "work that was called off shows nothing and ends its progress toast (caught: %p)",
    async (wrapped) => {
      const close = spyOn(stellaToast, "close").mockReturnValue(undefined);
      const { notices } = await shown("aborted", wrapped, FAILURE, {
        toastId: "progress",
      });
      expect(notices).toEqual([]);
      expect(close.mock.calls).toEqual([["progress"]]);
    },
  );
});

describe("notifyUserError with a progress toast", () => {
  test("a re-authentication notice closes the caller's toast", () => {
    const error = { code: MCP_HANDOFF_STEP_UP_REQUIRED };
    spyOn(getAnalytics(), "captureError").mockImplementation(() => undefined);
    const add = spyOn(stellaToast, "add").mockReturnValue("sign-in-toast");
    const update = spyOn(stellaToast, "update").mockImplementation(
      () => undefined,
    );
    const close = spyOn(stellaToast, "close").mockImplementation(
      () => undefined,
    );

    expect(
      notifyUserError(error, FAILURE, { toastId: "signing-progress" }),
    ).toBe(false);

    expect(add).toHaveBeenCalled();
    expect(update).not.toHaveBeenCalled();
    expect(close.mock.calls.map(([id]) => id)).toContain("signing-progress");
  });
});

// A user-facing error names its cause; a message with none is a problem notice.
// Exported so the compiler keeps checking constructions nothing calls.
export const missingCauseContract = () => {
  // @ts-expect-error no cause: use notifyUserProblem for a message with nothing to report
  notifyUserError(undefined, FAILURE);
  // @ts-expect-error a null cause is no cause either
  notifyUserError(null, FAILURE);
};
