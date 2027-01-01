import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";

import { assertProperty } from "@stll/property-testing";

import { MARKED_DOCX_TEXT } from "@/api/tests/helpers/marked-docx-text";
import { savedReading } from "@/api/tests/helpers/saved-document-reading";

import {
  createDocumentReadingProjection,
  EARLIER_READING_NOTE,
  withoutTaggedReadings,
} from "./document-reading-projection";

const NOTE = JSON.stringify(EARLIER_READING_NOTE);

const readsAs = (parts: readonly unknown[]) =>
  createDocumentReadingProjection([parts]).parts(parts);

describe("a saved answer with review tags", () => {
  test.each([
    "execute_typescript",
    "execute-typescript",
    "run-stella-query",
    "read_content_across_matters",
    "fetch",
    "expand-chat-history",
    "mcp__stella__read_content_across_matters",
  ])("%s: the call and its result both become the note", (toolName) => {
    const parts = savedReading({
      id: "call-1",
      text: MARKED_DOCX_TEXT.stored,
      toolName,
    });
    const before = JSON.stringify(parts);

    const [call, result] = readsAs(parts);

    expect(call).toEqual({ ...parts[0], output: EARLIER_READING_NOTE });
    expect(result).toEqual({ ...parts[1], content: NOTE });
    expect(JSON.stringify(parts)).toBe(before);
  });

  test.each([
    ["an opening tag", '<review-delete author="A">ten'],
    ["a closing tag alone", "ten</review-delete> twelve"],
    ["a cut tag", "twelve <review-del"],
    ["a cut closing tag", "ten</review-"],
    ["an escaped angle bracket", '\\u003creview-insert author="A">twelve'],
    ["an escaped bracket in JSON in JSON", "\\\\u003c/review-comment>"],
    ["JSON that escapes the slash", "ten<\\/review-delete>"],
  ])("%s is enough", (_name, text) => {
    const parts = savedReading({ id: "call-1", text });
    expect(JSON.stringify(readsAs(parts))).not.toContain("twelve");
    expect(readsAs(parts)).not.toBe(parts);
  });

  test("a result held apart from its call is found by the full batch", () => {
    const [call, result] = savedReading({
      id: "call-1",
      text: MARKED_DOCX_TEXT.stored,
    });
    const held: readonly unknown[] = [result];
    const projection = createDocumentReadingProjection([[call], held]);
    expect(projection.parts(held)).toEqual([{ ...result, content: NOTE }]);
  });

  test("a tag in one half leaves out both", () => {
    const [call, result] = savedReading({
      id: "call-1",
      text: MARKED_DOCX_TEXT.stored,
    });
    const cut = { ...result, content: "answer too long, cut" };
    expect(readsAs([call, cut])).toEqual([
      { ...call, output: EARLIER_READING_NOTE },
      { ...cut, content: NOTE },
    ]);
  });

  test.each([
    ["live", (parts: readonly unknown[]) => ({ parts })],
    [
      "stored",
      (parts: readonly unknown[]) => ({ content: { data: parts, version: 3 } }),
    ],
  ])("a %s sub-agent's own reading is left out", (_name, message) => {
    const text = { type: "text", content: "The fee is twelve." };
    const reading = savedReading({
      id: "child-call",
      text: MARKED_DOCX_TEXT.stored,
    });
    const part = (parts: readonly unknown[]) => ({
      type: "subagent",
      subagent: { id: "child", messages: [message(parts)], name: "research" },
    });
    expect(readsAs([part([text, ...reading])])).toEqual([
      part([
        text,
        { ...reading[0], output: EARLIER_READING_NOTE },
        { ...reading[1], content: NOTE },
      ]),
    ]);
  });

  test("the same answer reads the same every time", () => {
    const messages = [
      { parts: savedReading({ id: "a", text: MARKED_DOCX_TEXT.stored }) },
    ];
    const once = withoutTaggedReadings(messages);
    expect(JSON.stringify(withoutTaggedReadings(messages))).toBe(
      JSON.stringify(once),
    );
    expect(withoutTaggedReadings(once)).toBe(once);
  });
});

describe("everything else stays as it is", () => {
  const subagentWith = (parts: readonly unknown[]) => ({
    type: "subagent",
    subagent: { id: "child", messages: [{ parts }], name: "research" },
  });

  test("a sub-agent's answer under a call id its parent used too", () => {
    const child = subagentWith(
      savedReading({
        id: "call_0",
        text: "The fee is ten.",
        toolName: "browser_control",
      }),
    );
    const tagged = savedReading({
      id: "call_0",
      text: MARKED_DOCX_TEXT.stored,
    });
    expect(readsAs([...tagged, child]).at(-1)).toBe(child);
  });

  test("its parent's answer under a call id the sub-agent used too", () => {
    const plain = savedReading({ id: "call_0", text: "The fee is ten." });
    const child = subagentWith(
      savedReading({ id: "call_0", text: MARKED_DOCX_TEXT.stored }),
    );
    const read = readsAs([...plain, child]);
    expect(read.slice(0, 2)).toEqual(plain);
    expect(JSON.stringify(read.at(-1))).not.toContain("gross-up");
  });

  test("a long run of backslashes, read in one pass", () => {
    const text = `${"\\".repeat(100_000)}review-`;
    const parts = savedReading({ id: "call-1", text });
    expect(readsAs(parts)).toBe(parts);
  });

  test("words a person or the model wrote", () => {
    const messages = [
      { parts: [{ type: "text", content: MARKED_DOCX_TEXT.stored }] },
    ];
    expect(withoutTaggedReadings(messages)).toBe(messages);
  });

  test.each(["web_search", "mcp__other__fetch"])(
    "an answer of %s, which reads no stored document",
    (toolName) => {
      const text = MARKED_DOCX_TEXT.stored;
      const messages = [{ parts: savedReading({ id: "a", text, toolName }) }];
      expect(withoutTaggedReadings(messages)).toBe(messages);
    },
  );

  test.each([
    "Pay in twelve instalments.",
    "the <review-board> decides",
    "a peer-review-inserted note",
    "&lt;review-insert> as the document wrote it",
    "<reviewer>",
  ])("a reading without a tag: %s", (text) => {
    const messages = [{ parts: savedReading({ id: "call-1", text }) }];
    expect(withoutTaggedReadings(messages)).toBe(messages);
  });

  test("an untagged reading beside a tagged one keeps its parts", () => {
    const tagged = savedReading({ id: "a", text: MARKED_DOCX_TEXT.stored });
    const plain = savedReading({ id: "b", text: MARKED_DOCX_TEXT.accepted });
    const read = readsAs([...tagged, ...plain]);
    expect(read[2]).toBe(plain[0]);
    expect(read[3]).toBe(plain[1]);
  });

  test("chat.document-reading.untagged-identity", async () => {
    await assertProperty(
      "chat.document-reading.untagged-identity",
      fc.property(
        fc.array(fc.string().filter((text) => !text.includes("review-"))),
        (texts) => {
          const messages = texts.map((text, index) => ({
            parts: savedReading({ id: `call-${String(index)}`, text }),
          }));
          expect(withoutTaggedReadings(messages)).toBe(messages);
        },
      ),
    );
  });
});
