import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, test } from "bun:test";

import { ENTITY_NAME_MAX_LENGTH } from "@stll/api-contract";
import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import messages from "@/i18n/langs/en.json" with { type: "json" };

GlobalRegistrator.register({ url: "http://localhost:3000" });
const { act, cleanup, fireEvent, render, screen } =
  await import("@testing-library/react");
const { IntlProvider } = await import("use-intl");
const { FormattingProvider } = await import("@/i18n/formatting-context");
const { TaskNameField } = await import("./task-name-field");
const { dropDraftsOfMissingTabs, tabDraft } =
  await import("@/components/inspector/tab-drafts");

const TAB = "task";

afterEach(() => {
  cleanup();
  dropDraftsOfMissingTabs(new Set());
});
afterAll(async () => {
  await unregisterDomEnvironment();
});

const renderField = (onRename: (name: string) => Promise<string | null>) =>
  render(
    <IntlProvider locale="en" messages={messages} timeZone="UTC">
      <FormattingProvider locale="en" timeZone="UTC">
        <TaskNameField
          updatedAt="2026-01-01T00:00:00.000Z"
          autoEdit={false}
          tabId={TAB}
          name="File the reply"
          onRename={onRename}
        />
      </FormattingProvider>
    </IntlProvider>,
  );

const editName = async (value: string) => {
  fireEvent.click(await screen.findByRole("button"));
  const input = await screen.findByRole("textbox");
  fireEvent.change(input, { target: { value } });
  return input;
};

test("the input stops at the name limit and shows its length near it", async () => {
  renderField(async () => await Promise.resolve(null));
  const input = await editName("x".repeat(ENTITY_NAME_MAX_LENGTH - 1));

  expect(input.getAttribute("maxlength")).toBe(String(ENTITY_NAME_MAX_LENGTH));
  expect(screen.getByText(/254\/255/u)).toBeDefined();
});

test("a refused name stays in the input with the reason beside it", async () => {
  const answer = Promise.withResolvers<string | null>();
  renderField(async () => await answer.promise);
  const typed = "Reply to the statement of defence";
  fireEvent.keyDown(await editName(typed), { key: "Enter" });
  await act(async () => {
    await Promise.resolve();
  });
  expect(screen.queryByRole("textbox")).toBeNull();

  await act(async () => {
    answer.resolve("Too long");
    await answer.promise;
  });

  const input = await screen.findByRole("textbox");
  expect(input).toHaveProperty("value", typed);
  expect(screen.getByRole("alert").textContent).toBe("Too long");
});

test("clearing a task name commits an empty value", async () => {
  const saved: string[] = [];
  renderField(async (name) => {
    saved.push(name);
    return await Promise.resolve(null);
  });
  fireEvent.keyDown(await editName("   "), { key: "Enter" });
  await act(async () => {
    await Promise.resolve();
  });
  expect(saved).toEqual([""]);
});

test("Enter saves a pasted multiline title as one line", async () => {
  const saved: string[] = [];
  renderField(async (value) => {
    saved.push(value);
    return await Promise.resolve(null);
  });
  const field = await editName("First\r\nsecond\u2028third");
  fireEvent.keyDown(field, { key: "Enter" });
  expect(saved).toEqual(["First second third"]);
});

test("a name typed before the field left the page waits there unfocused", async () => {
  const saved: string[] = [];
  const save = async (value: string) => {
    saved.push(value);
    return await Promise.resolve(null);
  };
  const { unmount } = renderField(save);
  await editName("Reply to the claim");
  unmount();

  renderField(save);
  const field = await screen.findByRole("textbox");
  expect(field).toHaveProperty("value", "Reply to the claim");
  expect(document.activeElement === field).toBe(false);
  fireEvent.keyDown(field, { key: "Enter" });
  await act(async () => {
    await Promise.resolve();
  });
  expect(saved).toEqual(["Reply to the claim"]);
  expect(tabDraft(TAB)).toBeUndefined();
});

test("a name refused after the field left the page is not lost", async () => {
  const answer = Promise.withResolvers<string | null>();
  const { unmount } = renderField(async () => await answer.promise);
  fireEvent.keyDown(await editName("Reply to the claim"), { key: "Enter" });
  unmount();
  await act(async () => {
    answer.resolve("Changed meanwhile");
    await answer.promise;
  });

  renderField(async () => await Promise.resolve(null));
  expect(await screen.findByRole("textbox")).toHaveProperty(
    "value",
    "Reply to the claim",
  );
});

test("Escape takes a typed name back", async () => {
  renderField(async () => await Promise.resolve(null));
  fireEvent.keyDown(await editName("Reply to the claim"), { key: "Escape" });
  expect(screen.queryByRole("textbox")).toBeNull();
  expect(tabDraft(TAB)).toBeUndefined();
});

test("a tab closed while its new name is saved closes once the name is stored", async () => {
  const { requestTabDraftLeave, useTabDraftLeave } =
    await import("@/components/inspector/tab-drafts");
  const answer = Promise.withResolvers<string | null>();
  renderField(async () => await answer.promise);
  fireEvent.keyDown(await editName("Reply to the claim"), { key: "Enter" });
  let closed = 0;
  requestTabDraftLeave({
    tabId: TAB,
    proceed: () => {
      closed += 1;
    },
  });
  expect(closed).toBe(0);
  expect(useTabDraftLeave.getState().type).toBe("confirm");
  await act(async () => {
    answer.resolve(null);
    await answer.promise;
  });
  expect(closed).toBe(1);
  expect(useTabDraftLeave.getState().type).toBe("idle");
});
