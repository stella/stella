import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { Result } from "better-result";
import { afterAll, afterEach, expect, spyOn, test } from "bun:test";

import { AI_FAILURE_CODES } from "@stll/api-contract/ai-errors";
import { API_VALIDATION_ERROR_CODE } from "@stll/api-contract/error";
import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import { isDisabledControl } from "@/__fixtures__/disabled-control";

import { createWebTestEnvironment } from "../../../../tests/environment.test-fixtures";
import type { acceptAnswerEdit, AnswerEditProposal } from "./answer-edit-api";

GlobalRegistrator.register({ url: "https://app.example.test/chat/thread" });
const testEnvironment = createWebTestEnvironment({ file: import.meta.path });
testEnvironment.setEnvIfAbsent("VITE_API_URL", "https://api.example.test");
const { act, cleanup, fireEvent, render, waitFor } =
  await import("@testing-library/react");
const { IntlProvider } = await import("use-intl");
const { default: messages } = await import("@/i18n/langs/en.json");
const { AnswerEditPanel } = await import("./answer-edit-panel");
const { getAnalytics } = await import("@/lib/analytics/provider");
const { APIError, toAPIError } = await import("@/lib/errors/api");

const anchor = {
  messageId: "message-1",
  baseRevision: 2,
  start: 7,
  end: 15,
  selectedSource: "old text",
};
const proposal = {
  replacement: "new text",
  content: {
    version: 3,
    data: [{ type: "text", content: "prefix new text suffix" }],
  },
  edit: {
    type: "ai_span",
    start: 7,
    end: 15,
    instruction: "Make this clearer",
    model: "fixture",
    keySource: "instance",
  },
  ranOn: { target: "cloud" },
} as const satisfies AnswerEditProposal;

afterEach(async () => {
  await act(async () => cleanup());
});
afterAll(async () => {
  await unregisterDomEnvironment();
});

test("asks for instructions, previews the exact span diff and accepts the anchored revision", async () => {
  const requests: unknown[] = [];
  const saves: unknown[] = [];
  let refreshed = 0;
  let cancelled = 0;
  const view = render(
    <IntlProvider locale="en" messages={messages} timeZone="UTC">
      <AnswerEditPanel
        anchor={anchor}
        threadId="thread-1"
        disabled={false}
        onCancel={() => {
          cancelled++;
        }}
        onAnswerEdited={async () => {
          refreshed++;
        }}
        request={async (...args) => {
          requests.push(args);
          return Result.ok(proposal);
        }}
        accept={async (...args) => {
          saves.push(args);
          return Result.ok({ revision: 3, edited: true });
        }}
      />
    </IntlProvider>,
  );
  fireEvent.click(view.getByRole("button", { name: "Request change" }));
  await waitFor(() =>
    expect(view.getByRole("alert").textContent).toContain("Describe how"),
  );
  expect(requests).toHaveLength(0);
  fireEvent.change(view.getByRole("textbox"), {
    target: { value: "Make this clearer" },
  });
  fireEvent.keyDown(view.getByRole("textbox"), { key: "Enter" });
  await waitFor(() => expect(view.getByText("Suggested change")).toBeTruthy());
  expect(requests).toEqual([
    [
      {
        threadId: "thread-1",
        anchor,
        instruction: "Make this clearer",
        signal: expect.any(AbortSignal),
      },
    ],
  ]);
  expect(view.container.querySelector("del")?.textContent).toBe("old text");
  expect(view.container.querySelector("ins")?.textContent).toBe("new text");
  fireEvent.click(view.getByRole("button", { name: "Accept" }));
  await waitFor(() => expect(refreshed).toBe(1));
  expect(saves).toEqual([[{ threadId: "thread-1", anchor, proposal }]]);
  expect(cancelled).toBe(1);
});

test("undo discards a proposal and Escape cancels instructions without saving", async () => {
  let saves = 0;
  let cancelled = 0;
  const view = render(
    <IntlProvider locale="en" messages={messages} timeZone="UTC">
      <AnswerEditPanel
        anchor={anchor}
        threadId="thread-1"
        disabled={false}
        onCancel={() => {
          cancelled++;
        }}
        onAnswerEdited={async () => undefined}
        request={async () => Result.ok(proposal)}
        accept={async () => {
          saves++;
          return Result.ok({ revision: 3, edited: true });
        }}
      />
    </IntlProvider>,
  );
  fireEvent.keyDown(view.getByRole("textbox"), { key: "Escape" });
  expect(cancelled).toBe(1);
  fireEvent.change(view.getByRole("textbox"), {
    target: { value: "Make this clearer" },
  });
  fireEvent.keyDown(view.getByRole("textbox"), { key: "Enter" });
  await waitFor(() => expect(view.getByText("Suggested change")).toBeTruthy());
  fireEvent.click(view.getByRole("button", { name: "Undo" }));
  expect(cancelled).toBe(2);
  expect(saves).toBe(0);
});

test("a revision conflict refreshes the answer and asks for a new selection", async () => {
  let refreshed = 0;
  const view = render(
    <IntlProvider locale="en" messages={messages} timeZone="UTC">
      <AnswerEditPanel
        anchor={anchor}
        threadId="thread-1"
        disabled={false}
        onCancel={() => undefined}
        onAnswerEdited={async () => {
          refreshed++;
        }}
        request={async () =>
          Result.err(new APIError({ status: 409, message: "Changed" }))
        }
      />
    </IntlProvider>,
  );
  fireEvent.change(view.getByRole("textbox"), {
    target: { value: "Make this clearer" },
  });
  fireEvent.keyDown(view.getByRole("textbox"), { key: "Enter" });
  await waitFor(() =>
    expect(view.getByRole("alert").textContent).toContain(
      "Select the text again",
    ),
  );
  expect(refreshed).toBe(1);
  expect(view.queryByRole("button", { name: "Accept" })).toBeNull();
});

test("a 409 computer refusal shows its localized reason without marking the answer stale", async () => {
  const capture = spyOn(getAnalytics(), "captureError").mockImplementation(
    () => undefined,
  );
  try {
    let refreshed = 0;
    const view = render(
      <IntlProvider locale="en" messages={messages} timeZone="UTC">
        <AnswerEditPanel
          anchor={anchor}
          threadId="thread-1"
          disabled={false}
          onCancel={() => undefined}
          onAnswerEdited={async () => {
            refreshed++;
          }}
          request={async () =>
            Result.err(
              toAPIError({
                status: 409,
                value: {
                  code: AI_FAILURE_CODES.local_runner_no_computer,
                  message: "No computer is connected",
                },
              }),
            )
          }
        />
      </IntlProvider>,
    );
    fireEvent.change(view.getByRole("textbox"), {
      target: { value: "Make this clearer" },
    });
    fireEvent.keyDown(view.getByRole("textbox"), { key: "Enter" });
    await waitFor(() =>
      expect(view.getByRole("alert").textContent).toBe(
        messages.chat.localRun.refusalNoComputer,
      ),
    );
    expect(refreshed).toBe(0);
    expect(capture).not.toHaveBeenCalled();
    expect(view.getByRole("textbox")).toBeTruthy();
  } finally {
    capture.mockRestore();
  }
});

test("a 5xx AI failure shows its localized message and still reports to analytics", async () => {
  const capture = spyOn(getAnalytics(), "captureError").mockImplementation(
    () => undefined,
  );
  try {
    const view = render(
      <IntlProvider locale="en" messages={messages} timeZone="UTC">
        <AnswerEditPanel
          anchor={anchor}
          threadId="thread-1"
          disabled={false}
          onCancel={() => undefined}
          onAnswerEdited={async () => undefined}
          request={async () =>
            Result.err(
              toAPIError({
                status: 502,
                value: {
                  code: AI_FAILURE_CODES.local_runner_failed,
                  message: "Runner failed",
                },
              }),
            )
          }
        />
      </IntlProvider>,
    );
    fireEvent.change(view.getByRole("textbox"), {
      target: { value: "Make this clearer" },
    });
    fireEvent.keyDown(view.getByRole("textbox"), { key: "Enter" });
    await waitFor(() =>
      expect(view.getByRole("alert").textContent).toBe(
        messages.chat.localRun.errorFailed,
      ),
    );
    expect(capture).toHaveBeenCalledTimes(1);
  } finally {
    capture.mockRestore();
  }
});

test("a validation refusal shows its localized message and still reports to analytics", async () => {
  const capture = spyOn(getAnalytics(), "captureError").mockImplementation(
    () => undefined,
  );
  try {
    const view = render(
      <IntlProvider locale="en" messages={messages} timeZone="UTC">
        <AnswerEditPanel
          anchor={anchor}
          threadId="thread-1"
          disabled={false}
          onCancel={() => undefined}
          onAnswerEdited={async () => undefined}
          request={async () =>
            Result.err(
              toAPIError({
                status: 400,
                value: {
                  code: API_VALIDATION_ERROR_CODE,
                  message: "Invalid request",
                },
              }),
            )
          }
        />
      </IntlProvider>,
    );
    fireEvent.change(view.getByRole("textbox"), {
      target: { value: "Make this clearer" },
    });
    fireEvent.keyDown(view.getByRole("textbox"), { key: "Enter" });
    await waitFor(() =>
      expect(view.getByRole("alert").textContent).toBe(
        messages.errors.api.validation,
      ),
    );
    expect(capture).toHaveBeenCalledTimes(1);
  } finally {
    capture.mockRestore();
  }
});

test("streaming disables submitting an edit", async () => {
  let requests = 0;
  const view = render(
    <IntlProvider locale="en" messages={messages} timeZone="UTC">
      <AnswerEditPanel
        anchor={anchor}
        threadId="thread-1"
        disabled
        onCancel={() => undefined}
        onAnswerEdited={async () => undefined}
        request={async () => {
          requests++;
          return Result.ok(proposal);
        }}
      />
    </IntlProvider>,
  );
  expect(isDisabledControl(view.getByRole("textbox"))).toBe(true);
  expect(
    view
      .getByRole("button", { name: "Request change" })
      .getAttribute("aria-disabled"),
  ).toBe("true");
  fireEvent.keyDown(view.getByRole("textbox"), { key: "Enter" });
  await act(async () => undefined);
  expect(requests).toBe(0);
});

test("Escape cancels a pending request after focus leaves the removed instruction input", async () => {
  let cancelled = 0;
  const signals: AbortSignal[] = [];
  const view = render(
    <IntlProvider locale="en" messages={messages} timeZone="UTC">
      <AnswerEditPanel
        anchor={anchor}
        threadId="thread-1"
        disabled={false}
        onCancel={() => {
          cancelled++;
        }}
        onAnswerEdited={async () => undefined}
        request={async ({ signal }) =>
          await new Promise((resolve) => {
            signals.push(signal);
            signal.addEventListener(
              "abort",
              () =>
                resolve(
                  Result.err(
                    new APIError({ status: 499, message: "Cancelled" }),
                  ),
                ),
              { once: true },
            );
          })
        }
      />
    </IntlProvider>,
  );
  fireEvent.change(view.getByRole("textbox"), {
    target: { value: "Make this clearer" },
  });
  fireEvent.keyDown(view.getByRole("textbox"), { key: "Enter" });
  await waitFor(() =>
    expect(view.getByRole("status").textContent).toContain("Preparing changes"),
  );
  const active = document.activeElement;
  if (active === null || active === document.body) {
    throw new TypeError("The pending panel must retain keyboard focus");
  }
  fireEvent.keyDown(active, { key: "Escape" });
  expect(cancelled).toBe(1);
  expect(signals.at(0)?.aborted).toBe(true);
});

test("acceptance keeps focus and ignores Escape while the revision write is pending", async () => {
  let cancelled = 0;
  const view = render(
    <IntlProvider locale="en" messages={messages} timeZone="UTC">
      <AnswerEditPanel
        anchor={anchor}
        threadId="thread-1"
        disabled={false}
        onCancel={() => {
          cancelled++;
        }}
        onAnswerEdited={async () => undefined}
        request={async () => Result.ok(proposal)}
        accept={async () =>
          await new Promise(() => {
            /* Keep the revision write pending while testing keyboard ownership. */
          })
        }
      />
    </IntlProvider>,
  );
  fireEvent.change(view.getByRole("textbox"), {
    target: { value: "Make this clearer" },
  });
  fireEvent.keyDown(view.getByRole("textbox"), { key: "Enter" });
  await waitFor(() => expect(view.getByText("Suggested change")).toBeTruthy());
  fireEvent.click(view.getByRole("button", { name: "Accept" }));
  await waitFor(() =>
    expect(
      view
        .getByRole("button", { name: "Accept" })
        .getAttribute("aria-disabled"),
    ).toBe("true"),
  );
  const active = document.activeElement;
  if (active === null || active === document.body) {
    throw new TypeError("The accepting panel must retain keyboard focus");
  }
  fireEvent.keyDown(active, { key: "Escape" });
  expect(cancelled).toBe(0);
});

test("accepting a stale proposal refreshes the answer and removes the save action", async () => {
  let refreshed = 0;
  const view = render(
    <IntlProvider locale="en" messages={messages} timeZone="UTC">
      <AnswerEditPanel
        anchor={anchor}
        threadId="thread-1"
        disabled={false}
        onCancel={() => undefined}
        onAnswerEdited={async () => {
          refreshed++;
        }}
        request={async () => Result.ok(proposal)}
        accept={async () =>
          Result.err(new APIError({ status: 409, message: "Changed" }))
        }
      />
    </IntlProvider>,
  );
  fireEvent.change(view.getByRole("textbox"), {
    target: { value: "Make this clearer" },
  });
  fireEvent.keyDown(view.getByRole("textbox"), { key: "Enter" });
  await waitFor(() => expect(view.getByText("Suggested change")).toBeTruthy());
  fireEvent.click(view.getByRole("button", { name: "Accept" }));
  await waitFor(() =>
    expect(view.getByRole("alert").textContent).toContain(
      "Select the text again",
    ),
  );
  expect(refreshed).toBe(1);
  expect(view.queryByRole("button", { name: "Accept" })).toBeNull();
});

test("Cancel aborts the pending proposal request and ignores its cancellation result", async () => {
  const signals: AbortSignal[] = [];
  let cancelled = 0;
  const view = render(
    <IntlProvider locale="en" messages={messages} timeZone="UTC">
      <AnswerEditPanel
        anchor={anchor}
        threadId="thread-1"
        disabled={false}
        onCancel={() => {
          cancelled++;
        }}
        onAnswerEdited={async () => undefined}
        request={async ({ signal }) =>
          await new Promise((resolve) => {
            signals.push(signal);
            signal.addEventListener(
              "abort",
              () =>
                resolve(
                  Result.err(
                    new APIError({ status: 499, message: "Cancelled" }),
                  ),
                ),
              { once: true },
            );
          })
        }
      />
    </IntlProvider>,
  );
  fireEvent.change(view.getByRole("textbox"), { target: { value: "Clarify" } });
  fireEvent.keyDown(view.getByRole("textbox"), { key: "Enter" });
  await waitFor(() => expect(signals).toHaveLength(1));
  fireEvent.click(view.getByRole("button", { name: messages.common.cancel }));
  await waitFor(() => expect(signals.at(0)?.aborted).toBe(true));
  expect(cancelled).toBe(1);
  expect(view.queryByRole("alert")).toBeNull();
});

test("unmounting the proposal owner aborts the request signal", async () => {
  const signals: AbortSignal[] = [];
  const view = render(
    <IntlProvider locale="en" messages={messages} timeZone="UTC">
      <AnswerEditPanel
        anchor={anchor}
        threadId="thread-1"
        disabled={false}
        onCancel={() => undefined}
        onAnswerEdited={async () => undefined}
        request={async ({ signal }) =>
          await new Promise((resolve) => {
            signals.push(signal);
            signal.addEventListener(
              "abort",
              () =>
                resolve(
                  Result.err(
                    new APIError({ status: 499, message: "Cancelled" }),
                  ),
                ),
              { once: true },
            );
          })
        }
      />
    </IntlProvider>,
  );
  fireEvent.change(view.getByRole("textbox"), { target: { value: "Clarify" } });
  fireEvent.keyDown(view.getByRole("textbox"), { key: "Enter" });
  await waitFor(() => expect(signals).toHaveLength(1));
  view.unmount();
  expect(signals.at(0)?.aborted).toBe(true);
});

test("a committed revision refreshes its original answer after the panel unmounts", async () => {
  const accepted =
    Promise.withResolvers<Awaited<ReturnType<typeof acceptAnswerEdit>>>();
  let refreshed = 0;
  let cancelled = 0;
  const view = render(
    <IntlProvider locale="en" messages={messages} timeZone="UTC">
      <AnswerEditPanel
        anchor={anchor}
        threadId="thread-1"
        disabled={false}
        onCancel={() => {
          cancelled++;
        }}
        onAnswerEdited={async () => {
          refreshed++;
        }}
        request={async () => Result.ok(proposal)}
        accept={async () => await accepted.promise}
      />
    </IntlProvider>,
  );
  fireEvent.change(view.getByRole("textbox"), { target: { value: "Clarify" } });
  fireEvent.keyDown(view.getByRole("textbox"), { key: "Enter" });
  await waitFor(() =>
    expect(
      view.getByRole("button", { name: messages.common.accept }),
    ).toBeTruthy(),
  );
  fireEvent.click(view.getByRole("button", { name: messages.common.accept }));
  await waitFor(() =>
    expect(
      view
        .getByRole("button", { name: messages.common.accept })
        .getAttribute("aria-disabled"),
    ).toBe("true"),
  );
  view.unmount();
  await act(async () => {
    accepted.resolve(Result.ok({ revision: 3, edited: true }));
  });
  await waitFor(() => expect(refreshed).toBe(1));
  expect(cancelled).toBe(0);
});
