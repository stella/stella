import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { panic } from "better-result";
import { afterAll, expect, test } from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

GlobalRegistrator.register();
const { anchorOwnersOf } = await import("./anchor-owners");

afterAll(async () => {
  await unregisterDomEnvironment();
});

test("elements sharing an anchor each keep their own text", () => {
  const root = document.createElement("article");
  for (const { anchor, id, text } of [
    { anchor: "a", id: "first", text: "First paragraph." },
    { anchor: "a", id: "second", text: "Second paragraph." },
    { anchor: "b", id: "third", text: "Third paragraph." },
  ]) {
    const paragraph = document.createElement("p");
    paragraph.dataset["anchor"] = anchor;
    paragraph.id = id;
    paragraph.textContent = text;
    root.append(paragraph);
  }
  document.body.append(root);
  const selection = document.getSelection() ?? panic("Missing selection");
  expect(anchorOwnersOf(root, selection)).toEqual([
    { anchorId: "a", id: "first", text: "First paragraph." },
    { anchorId: "a", id: "second", text: "Second paragraph." },
    { anchorId: "b", id: "third", text: "Third paragraph." },
  ]);
  root.remove();
});
