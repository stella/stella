import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, describe, expect, test } from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import {
  contextMenuBelongsTo,
  resolveContextMenuTarget,
} from "./context-menu-target";

GlobalRegistrator.register();
afterAll(async () => {
  await unregisterDomEnvironment();
});

describe("context actions belong to the nearest marked row", () => {
  for (const depth of [1, 2, 5, 10]) {
    test(`nested targets cannot invoke any of their ${depth} ancestor menus`, () => {
      const root = document.createElement("ul");
      let parent = document.createElement("li");
      root.append(parent);
      const owners = [];
      for (let index = 0; index <= depth; index += 1) {
        const row = document.createElement("li");
        row.dataset["contextMenuTarget"] = `row-${index}`;
        const list = document.createElement("ul");
        parent.append(list);
        list.append(row);
        owners.push(row);
        parent = row;
      }
      const button = document.createElement("button");
      const icon = document.createElement("svg");
      const text = document.createTextNode("Child name");
      button.append(icon, text);
      parent.append(button);

      for (const target of [button, icon, text]) {
        for (const owner of owners) {
          expect(contextMenuBelongsTo({ currentTarget: owner, target })).toBe(
            owner === parent,
          );
        }
        expect(contextMenuBelongsTo({ currentTarget: button, target })).toBe(
          true,
        );
      }
    });
  }

  test("unmarked targets work while portaled descendants cannot invoke their React ancestor", () => {
    const row = document.createElement("div");
    const button = document.createElement("button");
    row.append(button);
    expect(contextMenuBelongsTo({ currentTarget: row, target: button })).toBe(
      true,
    );
    expect(
      contextMenuBelongsTo({
        currentTarget: row,
        target: document.createElement("button"),
      }),
    ).toBe(false);
    expect(contextMenuBelongsTo({ currentTarget: null, target: null })).toBe(
      false,
    );
  });
});

test("the nearest nested entity owns a context-menu event", () => {
  const matter = document.createElement("li");
  matter.dataset["entityKind"] = "matter";
  matter.dataset["entityId"] = "matter-1";
  const documentRow = document.createElement("button");
  documentRow.dataset["entityKind"] = "document";
  documentRow.dataset["entityId"] = "document-1";
  const label = document.createElement("span");
  documentRow.append(label);
  matter.append(documentRow);

  expect(resolveContextMenuTarget({ target: label })).toEqual({
    id: "document-1",
    kind: "document",
  });
  expect(
    contextMenuBelongsTo(
      { target: label },
      { id: "document-1", kind: "document" },
    ),
  ).toBe(true);
  expect(
    contextMenuBelongsTo({ target: label }, { id: "matter-1", kind: "matter" }),
  ).toBe(false);
});

test("task rows resolve independently from their matter", () => {
  const task = document.createElement("button");
  task.dataset["entityKind"] = "task";
  task.dataset["entityId"] = "task-1";

  expect(resolveContextMenuTarget({ target: task })).toEqual({
    id: "task-1",
    kind: "task",
  });
});
