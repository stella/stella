import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, mock, spyOn, test } from "bun:test";

import { ACTION_ADMISSION_CODES } from "@stll/api-contract/action-admission";
import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";
import { rejectionOf } from "@stll/property-testing/rejection";

GlobalRegistrator.register({ url: "http://localhost:3000/" });

const { CancelledError } = await import("@tanstack/react-query");
const { stellaToast } = await import("@stll/ui/toast");
const { getAnalytics } = await import("@/lib/analytics/provider");
const { APIError } = await import("@/lib/errors/api");
const {
  notifyUserProblem,
  notifyUserError,
  resetUserErrorReportDedupeForTests,
} = await import("@/lib/errors/user-toast");
const { PublicLawUnavailableError } = await import("@/lib/public-law-api");
const { CriticalQueryTimeoutError, createAppQueryClient } =
  await import("@/lib/react-query");

afterEach(() => {
  resetUserErrorReportDedupeForTests();
  mock.restore();
});

afterAll(async () => {
  await unregisterDomEnvironment();
});

const captureReports = () =>
  spyOn(getAnalytics(), "captureError").mockImplementation(() => undefined);

test("only the final read failure is reported, even if the view also shows a toast", async () => {
  const capture = captureReports();
  const toast = spyOn(stellaToast, "add").mockReturnValue("failure-toast");
  const client = createAppQueryClient();
  const failure = new APIError({ status: 503, message: "Unavailable" });
  let attempts = 0;
  const queryFn = async () => {
    attempts += 1;
    if (attempts === 1) {
      throw new TypeError("Connection lost");
    }
    throw failure;
  };
  const read = client.query({
    queryKey: ["read"],
    queryFn,
    retry: 1,
    retryDelay: 0,
  });

  expect(await rejectionOf(read)).toBe(failure);
  expect(attempts).toBe(2);
  expect(toast).not.toHaveBeenCalled();
  expect(capture).toHaveBeenCalledWith(
    failure,
    expect.objectContaining({
      context: expect.objectContaining({
        type: "user-visible",
        feature: "query",
      }),
    }),
  );
  notifyUserError(failure, "Read failed");
  expect(toast).toHaveBeenCalledTimes(1);
  expect(capture).toHaveBeenCalledTimes(1);
  client.clear();
});

const failWrite = async (error: Error) => {
  const client = createAppQueryClient();
  const mutation = client.getMutationCache().build(client, {
    mutationFn: async () => {
      throw error;
    },
  });
  expect(await rejectionOf(mutation.execute(undefined))).toBe(error);
  client.clear();
};

test("a failed write is reported without a local handler", async () => {
  const capture = captureReports();
  const error = new APIError({
    status: 0,
    message: "Network unavailable",
    transportKind: "network",
  });
  await failWrite(error);
  expect(capture).toHaveBeenCalledWith(
    error,
    expect.objectContaining({
      context: expect.objectContaining({
        type: "user-visible",
        feature: "mutation",
      }),
    }),
  );
});

test("cancellations and business refusals do not create cache reports", async () => {
  const capture = captureReports();
  for (const error of [
    new CancelledError(),
    new DOMException("Aborted", "AbortError"),
    new APIError({ status: 0, transportKind: "aborted", message: "Aborted" }),
    new APIError({ status: 404, message: "Not found" }),
    new APIError({
      status: 503,
      code: ACTION_ADMISSION_CODES.featureDisabled,
      message: "Disabled",
    }),
    new PublicLawUnavailableError({
      action: "read",
      area: "public-law",
      message: "Unavailable",
    }),
  ]) {
    await failWrite(error);
  }
  expect(capture).not.toHaveBeenCalled();
});

test("failure signals reach the browser with only the operation name", () => {
  const capture = captureReports();
  spyOn(stellaToast, "add").mockReturnValue("failure-toast");
  const events: unknown[] = [];
  const listener = (event: Event) => {
    if (event instanceof CustomEvent) {
      events.push(event.detail);
    }
  };
  window.addEventListener("stella:action-failure", listener);
  try {
    notifyUserProblem("expected", "Private validation");
    notifyUserProblem("template-save", "Private title", {
      description: "Private details",
    });
    notifyUserProblem("reported", "Private message");
    expect(events).toEqual(["template-save", "reported"]);
    expect(capture).toHaveBeenCalledTimes(1);
    expect(capture).toHaveBeenCalledWith(
      expect.objectContaining({ area: "template-save" }),
      {
        fingerprintKey: "action:template-save",
        scope: { type: "handler", handlerId: "template-save" },
      },
    );
    expect(JSON.stringify(capture.mock.calls)).not.toContain("Private");
  } finally {
    window.removeEventListener("stella:action-failure", listener);
  }
});

test("typed runtime failures report without exposing the query key", async () => {
  const capture = captureReports();
  const client = createAppQueryClient();
  const read = client.query({
    queryKey: ["private-matter"],
    queryFn: async ({ queryKey }) => {
      throw new CriticalQueryTimeoutError({
        message: "private-matter",
        queryKey,
        timeoutMs: 100,
      });
    },
    retry: false,
  });
  expect(await rejectionOf(read)).toBeInstanceOf(CriticalQueryTimeoutError);
  expect(capture).toHaveBeenCalledWith(
    expect.objectContaining({ area: "query" }),
    expect.objectContaining({ fingerprintKey: "action:query" }),
  );
  expect(JSON.stringify(capture.mock.calls)).not.toContain("private-matter");
  client.clear();
});
