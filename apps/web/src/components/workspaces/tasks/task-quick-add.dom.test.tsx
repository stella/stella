import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, test } from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import messages from "@/i18n/langs/en.json";

import type { TypedTaskInput } from "./task-quick-add";

GlobalRegistrator.register({ url: "http://localhost:3000/" });

const { act, cleanup, fireEvent, render, screen, waitFor } =
  await import("@testing-library/react");
const { IntlProvider } = await import("use-intl");
const { TaskQuickAdd, useTaskQuickAdd } = await import("./task-quick-add");

afterEach(cleanup);
afterAll(unregisterDomEnvironment);

const LABEL = "New task";

const renderList = () => {
  const sent: (TypedTaskInput & { reply: PromiseWithResolvers<null> })[] = [];
  const List = () => {
    const quickAdd = useTaskQuickAdd(async (task) => {
      const reply = Promise.withResolvers<null>();
      sent.push({ ...task, reply });
      return await reply.promise;
    });
    return (
      <>
        <button
          aria-label="open"
          id={quickAdd.triggerId}
          onClick={quickAdd.open}
          type="button"
        />
        <TaskQuickAdd label={LABEL} layout="card" quickAdd={quickAdd} />
      </>
    );
  };
  render(
    <IntlProvider locale="en" messages={messages} timeZone="UTC">
      <List />
    </IntlProvider>,
  );
  fireEvent.click(screen.getByRole("button", { name: "open" }));
  return sent;
};

const field = () => screen.getByRole("textbox", { name: LABEL });
const type = (value: string) =>
  fireEvent.change(field(), { target: { value } });

test("Enter saves each line once and leaves an empty field for the next", async () => {
  const sent = renderList();
  expect(document.activeElement).toBe(field());
  for (const name of ["Same words", "Same words"]) {
    type(` ${name} `);
    fireEvent.keyDown(field(), { key: "Enter" });
    expect(field()).toHaveProperty("value", "");
    expect(document.activeElement).toBe(field());
  }
  expect(sent.map(({ name }) => name)).toEqual(["Same words", "Same words"]);
  expect(new Set(sent.map(({ draftId }) => draftId)).size).toBe(2);
  expect(screen.getAllByText("Same words")).toHaveLength(2);

  fireEvent.blur(field());
  expect(screen.queryByRole("textbox")).toBeNull();
  await act(async () => {
    for (const { reply } of sent) {
      reply.resolve(null);
    }
  });
  await waitFor(() =>
    expect(screen.queryByText("Same words") === null).toBe(true),
  );
  expect(sent).toHaveLength(2);
});

test.each<{ leaving: string; typed: string; saved: string[] }>([
  { leaving: "blur", typed: "File the reply", saved: ["File the reply"] },
  { leaving: "blur", typed: "   ", saved: [] },
  { leaving: "Escape", typed: "File the reply", saved: [] },
  { leaving: "Enter", typed: "   ", saved: [] },
])(
  "$leaving on '$typed' saves $saved and closes",
  ({ leaving, typed, saved }) => {
    const sent = renderList();
    type(typed);
    if (leaving === "blur") {
      fireEvent.blur(field());
    } else {
      fireEvent.keyDown(field(), { key: leaving });
    }
    expect(sent.map(({ name }) => name)).toEqual(saved);
    expect(screen.queryByRole("textbox")).toBeNull();
    expect(
      document.activeElement === screen.getByRole("button", { name: "open" }),
    ).toBe(leaving !== "blur");
  },
);

test("a refused line keeps its words, and trying again repeats the same draft", async () => {
  const sent = renderList();
  type("File the reply");
  fireEvent.blur(field());
  await act(async () => {
    sent.at(0)?.reply.reject(new TypeError("offline"));
  });
  const retry = await screen.findByRole("button", {
    name: messages.common.retry,
  });
  screen.getByText("File the reply");
  fireEvent.click(retry);
  expect(sent).toHaveLength(2);
  expect(sent.at(1)?.draftId).toBe(sent.at(0)?.draftId);
  await act(async () => {
    sent.at(1)?.reply.resolve(null);
  });
  await waitFor(() =>
    expect(screen.queryByText("File the reply") === null).toBe(true),
  );
});
