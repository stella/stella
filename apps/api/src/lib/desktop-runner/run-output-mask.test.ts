import { EventType } from "@tanstack/ai";
import { panic } from "better-result";
import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";

import { assertProperty } from "@stll/property-testing";

import { appCallArgumentsHash } from "@/api/lib/desktop-runner/app-calls";
import {
  createRunOutputMask,
  type MaskedRunMessage,
  maskRunMessage,
  maskStepText,
  type SequencedRunMessage,
} from "@/api/lib/desktop-runner/run-output-mask";
import { sanitizeOutputCredentials } from "@/api/lib/observability/credential-text";
import {
  AWS_SECRET_KEY,
  CREDENTIALS,
  OPAQUE_TOKEN,
} from "@/api/tests/helpers/credential-fixtures";

const REDACTED = "[redacted-secret]";
const RUN_ID = "0197c1f0-5a3e-7c44-9b1d-3f6a2e8d7c10";
const OTHER_RUN_ID = "0197c1f0-5a3e-7c44-9b1d-3f6a2e8d7c11";

type Chunk = Extract<SequencedRunMessage, { type: "run.event" }>["chunk"];

const event = (
  seq: number,
  chunk: Chunk,
  runId = RUN_ID,
): SequencedRunMessage => ({ type: "run.event", runId, seq, chunk });

const text = (delta: string, messageId = "answer"): Chunk => ({
  type: EventType.TEXT_MESSAGE_CONTENT,
  messageId,
  delta,
});

/** A socket's mask, answering the messages to store as a list. */
const outputMask = () => {
  const mask = createRunOutputMask();
  return {
    next: (message: SequencedRunMessage): MaskedRunMessage[] => {
      const { earlier, current } = mask.next(message);
      return [earlier, current].filter((settled) => settled !== null);
    },
  };
};

const deltaOf = (message: MaskedRunMessage): string => {
  const delta =
    message.type === "run.event" ? message.chunk["delta"] : undefined;
  return typeof delta === "string" ? delta : panic("The message has no text");
};

const seqsOf = (messages: readonly MaskedRunMessage[]) =>
  messages.map(({ seq }) => seq);

describe("a run's text in pieces", () => {
  test("reads as the whole text masked, however it was cut", async () => {
    const pieces = fc.constantFrom(
      ...Object.values(CREDENTIALS),
      `Authorization: Bearer ${OPAQUE_TOKEN}`,
      `export AWS_SECRET_ACCESS_KEY="${AWS_SECRET_KEY}"`,
      `https://spis:${OPAQUE_TOKEN}@db.kancelar.cz/spisy`,
      "Smlouva je účinná od 1. 1. 2025:",
      "- bod a",
      "sk-SK",
      "https://justice.cz",
    );
    await assertProperty(
      "reads as the whole text masked, however it was cut",
      fc.property(
        fc.array(pieces, { minLength: 1, maxLength: 4 }),
        fc.array(fc.nat(), { maxLength: 6 }),
        (parts, cuts) => {
          const whole = parts.join(" ");
          const edges = [
            0,
            ...cuts.map((cut) => cut % whole.length).toSorted((a, b) => a - b),
            whole.length,
          ];
          const mask = outputMask();
          const stored = edges
            .slice(1)
            .flatMap((end, index) =>
              mask.next(event(index + 1, text(whole.slice(edges[index], end)))),
            );
          const ended = mask.next(
            event(edges.length, {
              type: EventType.TEXT_MESSAGE_END,
              messageId: "answer",
            }),
          );
          const all = [...stored, ...ended];
          // Every message is stored once and in order, so acks stay exact.
          expect(seqsOf(all)).toEqual(edges.map((_, index) => index + 1));
          expect(all.slice(0, -1).map(deltaOf).join("")).toBe(
            sanitizeOutputCredentials(whole),
          );
        },
      ),
      { numRuns: 1000 },
    );
  });

  test("a piece that ends plainly is passed on at once", () => {
    const mask = outputMask();
    const [first] = mask.next(event(1, text("Kupní cena je splatná. ")));
    expect(first && deltaOf(first)).toBe("Kupní cena je splatná. ");
  });

  test("a piece kept back comes out before whatever follows it", () => {
    const mask = outputMask();
    expect(mask.next(event(1, text("Two reasons:")))).toEqual([]);
    const finished = mask.next({
      type: "run.finished",
      runId: RUN_ID,
      seq: 2,
      outcome: "limit_reached",
      harnessSessionId: null,
      harnessSessionLost: null,
      harnessBoundary: null,
    });
    expect(seqsOf(finished)).toEqual([1, 2]);
    expect(finished[0] && deltaOf(finished[0])).toBe("Two reasons:");
  });

  test("a message between two pieces does not let the rest through", () => {
    const { github } = CREDENTIALS;
    const mask = outputMask();
    const messages = [
      event(1, text(`token ${github.slice(0, 10)}`)),
      event(2, text("Reading the file. ", "aside")),
      event(3, text(github.slice(10, 25))),
      event(4, text(`${github.slice(25)} works`)),
    ].flatMap((message) => mask.next(message));
    expect(seqsOf(messages)).toEqual([1, 2, 3, 4]);
    const stored = JSON.stringify(messages);
    expect(stored).not.toContain(github.slice(25));
    expect(stored).toContain(`${REDACTED} works`);
  });

  test("two runs of one computer do not mix", () => {
    const { npm } = CREDENTIALS;
    const mask = outputMask();
    expect(mask.next(event(1, text(npm.slice(0, 12))))).toEqual([]);
    const other = mask.next(event(1, text("Hotovo. "), OTHER_RUN_ID));
    expect(other.map(({ runId }) => runId)).toEqual([OTHER_RUN_ID]);
    const rest = mask.next(event(2, text(`${npm.slice(12)} done`)));
    expect(rest.map(deltaOf).join("")).toBe(`${REDACTED} done`);
  });

  test("a computer that sends an unacknowledged piece again is masked the same", () => {
    const { slack } = CREDENTIALS;
    const first = event(1, text(`key ${slack.slice(0, 9)}`));
    const second = event(2, text(`${slack.slice(9)} ok`));
    expect(outputMask().next(first)).toEqual([]);
    // The socket closed with the piece neither stored nor acknowledged.
    const mask = outputMask();
    const messages = [first, second].flatMap((message) => mask.next(message));
    expect(messages.map(deltaOf).join("")).toBe(`key ${REDACTED} ok`);
  });
});

describe("a run message on its own", () => {
  test("is masked in every text it carries", () => {
    const { anthropic, jwt } = CREDENTIALS;
    const chunks: Chunk[] = [
      {
        type: EventType.TOOL_CALL_RESULT,
        messageId: "result",
        toolCallId: "call",
        content: JSON.stringify({ output: `KEY=${anthropic}\n` }),
      },
      { type: EventType.RUN_ERROR, message: `401 for ${jwt}` },
      {
        type: EventType.TOOL_CALL_END,
        toolCallId: "call",
        metadata: { tanstack: { input: { command: [`echo ${anthropic}`] } } },
      },
      {
        type: EventType.TOOL_CALL_ARGS,
        toolCallId: "call",
        delta: JSON.stringify({ command: `echo ${jwt}` }),
      },
    ];
    for (const chunk of chunks) {
      const [stored] = outputMask().next(event(1, chunk));
      const written = JSON.stringify(stored);
      expect(written).toContain(REDACTED);
      expect(written).not.toContain(anthropic);
      expect(written).not.toContain(jwt);
    }
    const asked = maskRunMessage({
      type: "run.approval_request",
      runId: RUN_ID,
      seq: 1,
      requestId: OTHER_RUN_ID,
      kind: "command",
      summary: `curl -H "x-api-key: ${anthropic}"`,
    });
    expect(asked).toMatchObject({
      requestId: OTHER_RUN_ID,
      summary: `curl -H "x-api-key: ${REDACTED}"`,
    });
  });

  test("masked arguments still name the call the server answered", () => {
    const args = {
      SecretAccessKey: AWS_SECRET_KEY,
      title: "Obnovit přístup",
      note: `Authorization: Bearer ${OPAQUE_TOKEN}\nplatí do pátku`,
    };
    const stored = maskRunMessage(
      event(1, {
        type: EventType.TOOL_CALL_ARGS,
        toolCallId: "call",
        delta: JSON.stringify(args),
      }),
    );
    const reported: unknown = JSON.parse(deltaOf(stored));
    expect(reported).not.toEqual(args);
    expect(appCallArgumentsHash(reported)).toBe(appCallArgumentsHash(args));
    expect(appCallArgumentsHash({ ...args, title: "Jiný" })).not.toBe(
      appCallArgumentsHash(args),
    );
  });
});

describe("a step's text", () => {
  test("sizes count what is stored, and only a cut text is shown as cut", () => {
    const output = `$ env\nTOKEN=${CREDENTIALS.gitlab}\nhotovo ✓\n`;
    const masked = `$ env\nTOKEN=${REDACTED}\nhotovo ✓\n`;
    const totalBytes = Buffer.byteLength(output);
    const storedBytes = Buffer.byteLength(masked);
    expect(maskStepText({ text: output, totalBytes })).toMatchObject({
      text: masked,
      storedBytes,
      totalBytes: storedBytes,
    });
    expect(
      maskStepText({ text: output, totalBytes: totalBytes + 500 }),
    ).toMatchObject({ storedBytes, totalBytes: storedBytes + 500 });
  });

  test("a text cut inside a credential keeps no part of it", () => {
    for (const credential of Object.values(CREDENTIALS)) {
      const whole = `first line\n${credential}\n`;
      const totalBytes = Buffer.byteLength(whole);
      for (let end = "first line\n".length + 1; end < whole.length; end += 1) {
        const { text: stored, ...sizes } = maskStepText({
          text: whole.slice(0, end),
          totalBytes,
        });
        expect(["first line\n", `first line\n${REDACTED}`]).toContain(stored);
        expect(sizes.storedBytes).toBeLessThanOrEqual(sizes.totalBytes);
      }
    }
  });

  test("a step cut inside a Google OAuth token drops the unfinished token", () => {
    const whole = `{"access_token":"${CREDENTIALS.googleOAuth}"}\n`;
    const cut = whole.slice(0, '{"access_token":"ya29.a0q7Rf'.length);
    const masked = maskStepText({
      text: cut,
      totalBytes: Buffer.byteLength(whole),
    });
    expect(masked.text).toBe('{"access_token":"');
    expect(masked.storedBytes).toBe(Buffer.byteLength('{"access_token":"'));
    expect(masked.totalBytes).toBe(Buffer.byteLength(whole));
  });
});
