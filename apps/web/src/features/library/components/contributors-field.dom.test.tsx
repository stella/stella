import { useState } from "react";

import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, test } from "bun:test";

import type { LibraryContributor } from "@stll/api-contract/library-contributors";
import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import {
  contributorsOfRows,
  rowsOf,
} from "@/features/library/contributors.logic";

GlobalRegistrator.register();
const { cleanup, fireEvent, render, screen, waitFor } =
  await import("@testing-library/react");
const { IntlProvider } = await import("use-intl");
const { ContributorsField } = await import("./contributors-field");
const messages = (await import("@/i18n/langs/en.json")).default;
afterEach(cleanup);
afterAll(async () => await unregisterDomEnvironment());

const texts = messages.internalLibrary.contributors;

// Invented people.
const JANA = {
  role: "author",
  name: { type: "person", family: "Smyšlená", given: "Jana" },
} as const satisfies LibraryContributor;
const PETR = {
  role: "editor",
  name: { type: "person", family: "Ukázka", given: "Petr" },
} as const satisfies LibraryContributor;

const Form = ({ initial }: { initial: readonly LibraryContributor[] }) => {
  const [people, setPeople] = useState(() => rowsOf(initial));
  return (
    <>
      <ContributorsField
        onPeopleChange={(next) => setPeople([...next])}
        people={people}
      />
      <button type="button">{messages.common.save}</button>
      <output>{JSON.stringify(contributorsOfRows(people))}</output>
    </>
  );
};

const show = (initial: readonly LibraryContributor[]) =>
  render(
    <IntlProvider locale="en" messages={messages} timeZone="UTC">
      <Form initial={initial} />
    </IntlProvider>,
  );

/** The people the form holds, as they would be stored. */
const heldPeople = (view: ReturnType<typeof show>): unknown =>
  JSON.parse(view.container.querySelector("output")?.textContent ?? "null");

test("an added row left empty goes, and one with a name stays", async () => {
  const view = show([JANA]);
  fireEvent.click(screen.getByRole("button", { name: texts.addPerson }));
  expect(screen.getAllByRole("listitem")).toHaveLength(2);
  screen.getByRole("button", { name: messages.common.save }).focus();
  await waitFor(() => {
    expect(screen.getAllByRole("listitem").length).toBe(1);
  });

  fireEvent.click(screen.getByRole("button", { name: texts.addPerson }));
  const added = screen.getAllByLabelText(texts.surname).at(-1);
  if (added !== undefined) {
    fireEvent.change(added, { target: { value: "Zkušební" } });
  }
  screen.getByRole("button", { name: messages.common.save }).focus();
  expect(heldPeople(view)).toEqual([
    JANA,
    {
      role: "author",
      name: { type: "person", family: "Zkušební", given: "" },
    },
  ]);
});

test("a removed person comes back in place with Undo", () => {
  const view = show([JANA, PETR]);
  fireEvent.click(
    screen.getByRole("button", {
      name: `${messages.common.remove}: Jana Smyšlená`,
    }),
  );
  expect(heldPeople(view)).toEqual([PETR]);
  fireEvent.click(screen.getByRole("button", { name: messages.common.undo }));
  expect(heldPeople(view)).toEqual([JANA, PETR]);
});

test("a whole name splits only when the person says so", () => {
  const stored = {
    role: "author",
    name: { type: "unsplit", name: "Jana Smyšlená" },
  } as const satisfies LibraryContributor;
  const view = show([stored]);
  expect(heldPeople(view)).toEqual([stored]);
  fireEvent.click(screen.getByRole("button", { name: texts.split }));
  expect(heldPeople(view)).toEqual([JANA]);
});

test("a row's actions name the person only once there is one", () => {
  show([JANA]);
  fireEvent.click(screen.getByRole("button", { name: texts.addPerson }));
  for (const action of [
    texts.reorder,
    texts.nameActions,
    messages.common.remove,
  ]) {
    const labels = screen
      .getAllByRole("button")
      .map((button) => button.getAttribute("aria-label"))
      .filter((label) => label?.startsWith(action));
    expect(labels).toEqual([`${action}: Jana Smyšlená`, action]);
  }
});
