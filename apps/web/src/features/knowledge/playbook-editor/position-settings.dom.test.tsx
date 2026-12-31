import { useState } from "react";

import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { panic } from "better-result";
import { afterAll, afterEach, expect, test } from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import messages from "@/i18n/langs/en.json";
import type { Position } from "@/lib/knowledge/playbook-types";

GlobalRegistrator.register({ url: "http://localhost:3000/" });
const { render, cleanup, fireEvent } = await import("@testing-library/react");
const { IntlProvider } = await import("use-intl");
const { PositionSettings } = await import("./position-editor");
const { newGradedPosition, newExtractPosition } =
  await import("@/lib/knowledge/playbook-types");

afterEach(() => {
  cleanup();
});
afterAll(async () => {
  await unregisterDomEnvironment();
});

const { buildPlaybookSavePayload } = await import("./playbook-editor.logic");
const savedItem = (position: Position) =>
  buildPlaybookSavePayload({
    draft: {
      name: "Contract review",
      description: "",
      documentTypeKey: null,
      perspective: null,
      trigger: null,
      positions: [position],
    },
    persistedIds: new Set([position.sourceId]),
  }).positions.items.at(0);

const labels = messages.knowledge.playbooks;

test("configured settings open together and removing guidance preserves the check and question", () => {
  const initial = {
    ...newGradedPosition(),
    issue: "Liability cap",
    guidance: "Compare against fees",
    ask: {
      mode: "manual",
      question: "What is the cap?",
      content: { version: 1, type: "text" },
    },
    check: { kind: "presence", expectation: "required" },
  } as const satisfies Position;
  let saved = savedItem(initial);
  const Editor = () => {
    const [position, setPosition] = useState<Position>(initial);
    return (
      <PositionSettings
        position={position}
        onChange={(next) => {
          setPosition(next);
          saved = savedItem(next);
        }}
        onConvertMode={() => {
          panic("Unexpected conversion");
        }}
      />
    );
  };
  const view = render(
    <IntlProvider locale="en" messages={messages}>
      <Editor />
    </IntlProvider>,
  );
  const toggle = view.getByRole("button", {
    name: messages.knowledge.playbooks.positionSettings,
  });
  expect(toggle.getAttribute("aria-expanded")).toBe("false");
  fireEvent.click(toggle);
  expect(toggle.getAttribute("aria-expanded")).toBe("true");
  const check = view.getByRole("button", { name: labels.removeCheck });
  const question = view.getByDisplayValue(initial.ask.question);
  expect(view.getByDisplayValue(initial.guidance)).not.toBeNull();
  fireEvent.click(view.getByRole("button", { name: labels.removeGuidance }));
  expect(view.queryByDisplayValue(initial.guidance)).toBeNull();
  expect(saved).not.toHaveProperty("guidance");
  expect(saved).toMatchObject({
    ask: initial.ask,
    check: initial.check,
    sourceId: initial.sourceId,
  });
  expect(question.isConnected).toBe(true);
  fireEvent.click(check);
  expect(saved).not.toHaveProperty("check");
  expect(saved).toMatchObject({ ask: initial.ask, sourceId: initial.sourceId });
});

test("clearing guidance removes it from both saved position modes", () => {
  for (const position of [newGradedPosition(), newExtractPosition()]) {
    expect(savedItem({ ...position, guidance: " \n " })).toEqual(
      savedItem(position),
    );
  }
});
