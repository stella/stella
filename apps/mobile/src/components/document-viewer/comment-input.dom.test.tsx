import { act, createRef, useState } from "react";

import { afterAll, afterEach, expect, test } from "bun:test";

import { takePeopleNamed } from "@stll/api-contract/document-comment";
import {
  registerDomEnvironment,
  unregisterDomEnvironment,
} from "@stll/property-testing/dom-environment";

import type { CommentDrafts, CommentPeople } from "./comment-people";

registerDomEnvironment({ url: "http://localhost:3000/" });
Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);

// React DOM looks at the document as it loads.
const { createRoot } = await import("react-dom/client");
const { CommentInput, CommentInputContext } = await import("./comment-input");

const person = (userId: string, name: string) => ({
  userId,
  name,
  email: `${userId}@example.test`,
});
const EVA = person("eva", "Eva Nova");
const PEOPLE: CommentPeople = {
  type: "people",
  people: [
    person("adam", "Adam Kral"),
    EVA,
    person("jan-1", "Jan Dvorak"),
    person("jan-2", "Jan Dvorak"),
  ],
};
const WORDS = { failed: "Failed", nobody: "Nobody", retry: "Again" };

let unmount: () => Promise<void> = async () => undefined;
afterEach(async () => {
  await unmount();
  unmount = async () => undefined;
});
afterAll(async () => {
  await unregisterDomEnvironment();
});

const show = async (listPeople: () => Promise<CommentPeople>) => {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  unmount = async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
  };
  const drafts: CommentDrafts = new Map();
  const draftsRef = { current: drafts };
  const field = createRef<HTMLTextAreaElement>();
  const reachedEditor: string[] = [];
  const Composer = () => {
    const [text, setText] = useState("");
    return (
      <CommentInputContext value={{ draftsRef, listPeople, words: WORDS }}>
        <CommentInput
          aria-label="Comment"
          inputRef={(node: HTMLTextAreaElement | null) => {
            field.current = node;
          }}
          kind="comment"
          onChange={setText}
          onKeyDown={({ key }) => {
            reachedEditor.push(key);
          }}
          placeholder="Comment"
          value={text}
        />
      </CommentInputContext>
    );
  };
  await act(async () => {
    root.render(<Composer />);
  });
  const buttons = () => [...container.querySelectorAll("button")];
  return {
    container,
    draftsRef,
    field,
    marked: () =>
      container.querySelector("button[aria-current=true]")?.textContent,
    reachedEditor,
    key: async (key: string) => {
      await act(async () => {
        field.current?.dispatchEvent(
          new KeyboardEvent("keydown", {
            bubbles: true,
            cancelable: true,
            key,
          }),
        );
      });
    },
    names: () => buttons().map(({ textContent }) => textContent),
    press: async (name: string) => {
      await act(async () => {
        buttons()
          .find(({ textContent }) => textContent.includes(name))
          ?.click();
      });
    },
    type: async (value: string) => {
      await act(async () => {
        const node = field.current;
        if (node === null) {
          return;
        }
        // React reads a value set past its own tracker.
        Object.getOwnPropertyDescriptor(
          HTMLTextAreaElement.prototype,
          "value",
        )?.set?.call(node, value);
        node.setSelectionRange(value.length, value.length);
        node.dispatchEvent(new Event("input", { bubbles: true }));
      });
    },
  };
};

test("a pressed name is written into the comment and goes with it", async () => {
  const { draftsRef, field, names, press, type } = await show(
    async () => PEOPLE,
  );
  await type("Ask @ev");
  expect(names()).toEqual(["ENEva Nova"]);
  await press("Eva Nova");
  const text = field.current?.value ?? "";
  expect(text.trim()).toBe("Ask @Eva Nova");
  expect(names()).toEqual([]);
  expect(takePeopleNamed(draftsRef.current, text)).toEqual([EVA.userId]);
});

test("an address tells apart only people of one name", async () => {
  const { container, type } = await show(async () => PEOPLE);
  await type("@");
  expect(container.textContent).toContain("jan-1@example.test");
  expect(container.textContent).toContain("jan-2@example.test");
  expect(container.textContent).not.toContain("eva@example.test");
});

test("people who cannot be read are said to be missing, and come back on retry", async () => {
  let readable = false;
  const { container, names, press, type } = await show(async () =>
    readable ? PEOPLE : { type: "failed" },
  );
  await type("@ev");
  expect(container.textContent).toContain(WORDS.failed);
  readable = true;
  await press(WORDS.retry);
  expect(names()).toEqual(["ENEva Nova"]);
});

test("a keyboard works the open list, and its keys never send the comment", async () => {
  const { field, key, marked, names, reachedEditor, type } = await show(
    async () => PEOPLE,
  );
  await type("@");
  expect(marked()).toContain("Adam Kral");
  await key("ArrowDown");
  expect(marked()).toContain("Eva Nova");
  await key("ArrowUp");
  expect(marked()).toContain("Adam Kral");
  await key("Escape");
  expect(names()).toEqual([]);

  await type("Ask @ev");
  await key("Tab");
  expect(field.current?.value.trim()).toBe("Ask @Eva Nova");
  await type("Ask @ad");
  await key("Enter");
  expect(field.current?.value.trim()).toBe("Ask @Adam Kral");
  expect(reachedEditor).toEqual([]);
  await key("Enter");
  expect(reachedEditor).toEqual(["Enter"]);
});

test("Enter waits while the people are being read", async () => {
  const { promise, resolve } = Promise.withResolvers<CommentPeople>();
  const { key, reachedEditor, type } = await show(async () => await promise);
  await type("@ev");
  await key("Enter");
  expect(reachedEditor).toEqual([]);
  await act(async () => {
    resolve(PEOPLE);
    await promise;
  });
});

test("a comment put away takes along whom it named", async () => {
  const { draftsRef, press, type } = await show(async () => PEOPLE);
  await type("@ev");
  await press("Eva Nova");
  expect(draftsRef.current.size).toBe(1);
  await unmount();
  unmount = async () => undefined;
  expect(draftsRef.current.size).toBe(0);
});
