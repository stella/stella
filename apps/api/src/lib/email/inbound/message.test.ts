import { panic } from "better-result";
import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";
import assert from "node:assert/strict";
import PostalMime from "postal-mime";

import { compareCodeUnit } from "@stll/collation";
import { assertProperty } from "@stll/property-testing";
import { createTestState } from "@stll/test-state";

import { sanitizeFilename } from "@/api/lib/sanitize-filename";

import { INBOUND_MAIL_LIMITS } from "./limits";
import type { InboundRefusal } from "./message";
import { parseInboundMessage, parseOneMailbox } from "./message";

const testState = createTestState({ file: import.meta.path, config: {} });

const parseValidInboundMessage = async (raw: Uint8Array) => {
  const result = await parseInboundMessage(raw);
  expect(result.isOk()).toBe(true);
  if (result.isErr()) {
    return panic(`Expected a valid inbound message: ${result.error.reason}`);
  }
  return result.value;
};

const parseInboundMessageError = async (raw: Uint8Array) => {
  const result = await parseInboundMessage(raw);
  expect(result.isErr()).toBe(true);
  if (result.isOk()) {
    throw new Error("Expected an invalid inbound message");
  }
  return result.error;
};

const bytes = (value: string): Uint8Array => new TextEncoder().encode(value);
const fixture = async (name: string): Promise<Uint8Array> =>
  new Uint8Array(
    await Bun.file(new URL(`fixtures/${name}`, import.meta.url)).arrayBuffer(),
  );

const message = (headers: string, body: string): Uint8Array =>
  bytes(`${headers.replace(/\n/gu, "\r\n")}\r\n\r\n${body}`);

const baseHeaders = [
  "From: Member <member@example.test>",
  "To: Matter <matter@example.test>",
  "Subject: Filed message",
  "Date: Sat, 26 Sep 2026 12:00:00 +0000",
  "Message-ID: <wrapper@example.test>",
].join("\n");

/** Headers dense in the marks an address list gives a meaning. */
const addressHeader = fc.oneof(
  fc.string(),
  fc
    .array(
      fc.constantFrom(
        ...Array.from('@":;<>()[]\\,. \té'),
        "member",
        "example.test",
        "member@example.test",
      ),
      { maxLength: 14 },
    )
    .map((parts) => parts.join("")),
);

describe("single mailbox headers", () => {
  test("inbound-mailbox.reads-back-as-itself", async () => {
    await assertProperty(
      "inbound-mailbox.reads-back-as-itself",
      fc.property(addressHeader, (header) => {
        const mailbox = parseOneMailbox(header);
        if (mailbox !== null) {
          expect(parseOneMailbox(mailbox)).toBe(mailbox);
        }
      }),
    );
  });

  test.each([
    ["Member <MEMBER@Example.test>", "member@example.test"],
    ['"Doe, Jan" <j.doe@example.test>', "j.doe@example.test"],
    ['"a:b"@example.test', '"a:b"@example.test'],
    ["žofie@příklad.test", "žofie@příklad.test"],
    ["member@[192.0.2.1]", "member@[192.0.2.1]"],
    ['Member <"j.doe"@example.test>', "j.doe@example.test"],
    ['"Doe <home>" <j.doe@example.test>', "j.doe@example.test"],
    ['@":', null],
    ["<a@example.test> <b@example.test>", null],
    ["a@example.test b@example.test", null],
    ["b@example.test: a@example.test;", null],
    ["a@example.test: ;", null],
    ["a@example.test, b@example.test", null],
  ])("reads %s", (header, mailbox) => {
    expect(parseOneMailbox(header)).toBe(mailbox);
  });
});

describe("inbound MIME normalization", () => {
  test.each(["attachment", "inline", "x-document"])(
    "preserves encoded headers and multipart attachment bytes with disposition %s",
    async (disposition) => {
      const raw = message(
        [
          'From: "=?UTF-8?Q?Ji=C5=99=C3=AD_Nov=C3=A1k?=" <member@example.test>',
          "To: =?UTF-8?Q?Pr=C3=A1vn=C3=AD_t=C3=BDm?= <matter@example.test>",
          "Cc: recipient@example.net",
          "Subject: =?UTF-8?Q?N=C3=A1vrh_smlouvy?=",
          "Date: Sat, 26 Sep 2026 14:00:00 +0200",
          "Message-ID: <multipart@example.test>",
          "MIME-Version: 1.0",
          'Content-Type: multipart/mixed; boundary="mixed"',
        ].join("\n"),
        [
          "--mixed",
          'Content-Type: multipart/alternative; boundary="alternative"',
          "",
          "--alternative",
          "Content-Type: text/plain; charset=utf-8",
          "Content-Transfer-Encoding: quoted-printable",
          "",
          "P=C5=99ilo=C5=BEen=C3=BD n=C3=A1vrh.",
          "--alternative",
          "Content-Type: text/html; charset=utf-8",
          "Content-Transfer-Encoding: base64",
          "",
          Buffer.from("<p>Přiložený návrh.</p>").toBase64(),
          "--alternative--",
          "--mixed",
          "Content-Type: application/pdf",
          `Content-Disposition: ${disposition}; filename*=utf-8''n%C3%A1vrh.pdf`,
          "Content-Transfer-Encoding: base64",
          "",
          Buffer.from("%PDF-1.7\nfixture\n").toBase64(),
          "--mixed--",
          "",
        ].join("\r\n"),
      );
      const parsed = await parseValidInboundMessage(raw);
      expect(parsed.forwardSource).toBe("none");
      expect(parsed.outerSender).toBe("member@example.test");
      expect(parsed.message).toMatchObject({
        from: "member@example.test",
        to: ["matter@example.test"],
        cc: ["recipient@example.net"],
        subject: "Návrh smlouvy",
        text: "Přiložený návrh.",
        messageId: "<multipart@example.test>",
      });
      assert.ok(
        parsed.message.html !== null,
        "Expected the multipart HTML alternative",
      );
      expect(parsed.message.html).toContain("Přiložený návrh.");
      expect(parsed.message.attachments).toEqual([
        {
          fileName: sanitizeFilename("návrh.pdf"),
          mimeType: "application/pdf",
          statedMimeType: "application/pdf",
          bytes: bytes("%PDF-1.7\nfixture\n"),
        },
      ]);
    },
  );

  test("keeps a member's CC filing as their own message", async () => {
    const parsed = await parseValidInboundMessage(
      await fixture("member-cc.eml"),
    );
    expect(parsed.forwardSource).toBe("none");
    expect(parsed.outerSender).toBe("member@example.test");
    expect(parsed.message.from).toBe("member@example.test");
    expect(parsed.message.cc).toEqual(["matter@example.test"]);
    expect(parsed.message.messageId).toBe("<member-message@example.test>");
  });

  test("extracts the original from an attached email fixture", async () => {
    const parsed = await parseValidInboundMessage(
      await fixture("attached-forward.eml"),
    );
    expect(parsed.forwardSource).toBe("attached");
    expect(parsed.outerSender).toBe("member@example.test");
    expect(parsed.message.from).toBe("author@outside.test");
    expect(parsed.message.to).toEqual(["member@example.test"]);
    expect(parsed.message.messageId).toBe("<original@outside.test>");
    expect(parsed.message.text).toBe("Original body.");
  });

  test("extracts a localized inline forward fixture", async () => {
    const parsed = await parseValidInboundMessage(
      await fixture("inline-forward-cs.eml"),
    );
    expect(parsed.forwardSource).toBe("inline");
    expect(parsed.outerSender).toBe("member@example.test");
    expect(parsed.message.from).toBe("author@outside.test");
    expect(parsed.message.text).toBe("Original body.");
  });

  test.each([
    [
      "outlook-reply-en.eml",
      "I reject the proposed settlement.",
      "<reply-outlook@example.test>",
    ],
    [
      "outlook-reply-cs.eml",
      "Návrh dohody nepřijímám.",
      "<reply-outlook-cs@example.test>",
    ],
  ])(
    "preserves the reply and quoted original in %s",
    async (name, reply, id) => {
      const parsed = await parseValidInboundMessage(await fixture(name));
      expect(parsed.forwardSource).toBe("none");
      expect(parsed.message.from).toBe("member@example.test");
      expect(parsed.message.messageId).toBe(id);
      expect(parsed.message.inReplyTo).not.toBeNull();
      expect(parsed.message.references).toHaveLength(1);
      expect(parsed.message.text).toContain(reply);
      expect(parsed.message.text).toContain("counsel@outside.test");
    },
  );

  for (const threadHeader of ["In-Reply-To", "References", "both"]) {
    test.each([
      ["pt-BR", "Rejeito a proposta de acordo."],
      ["hu", "Elutasítom az egyezségi javaslatot."],
      ["nl", "Ik wijs het schikkingsvoorstel af."],
    ])(
      `preserves a localized %s reply with ${threadHeader}`,
      async (locale, reply) => {
        let raw = new TextDecoder().decode(
          await fixture(`threaded-reply-${locale}.eml`),
        );
        if (threadHeader !== "both") {
          raw = raw.replace(
            threadHeader === "In-Reply-To"
              ? /^References:.*\r?\n/mu
              : /^In-Reply-To:.*\r?\n/mu,
            "",
          );
        }
        // The quote is extractable when explicitly forwarded, so this fixture
        // reaches the discrimination boundary rather than an unsupported marker.
        const forwarded = await parseValidInboundMessage(
          bytes(
            raw.replace(/^Subject:.*$/mu, "Subject: Fwd: Settlement proposal"),
          ),
        );
        expect(forwarded.forwardSource).toBe("inline");
        expect(forwarded.message.from).toBe("counsel@outside.test");

        const parsed = await parseValidInboundMessage(bytes(raw));
        expect(parsed.forwardSource).toBe("none");
        expect(parsed.message.from).toBe("member@example.test");
        expect(parsed.message.messageId).toBe(`<reply-${locale}@example.test>`);
        expect(parsed.message.text).toContain(reply);
        expect(parsed.message.text).toContain("We propose settlement.");
        expect(parsed.message.inReplyTo).toBe(
          threadHeader === "References" ? null : "<proposal@outside.test>",
        );
        expect(parsed.message.references).toEqual(
          threadHeader === "In-Reply-To" ? [] : ["<proposal@outside.test>"],
        );
      },
    );
  }

  test.each(["In-Reply-To", "References"])(
    "retains an attached original in a prefix-free reply with %s",
    async (threadHeader) => {
      const raw = new TextDecoder().decode(
        await fixture("attached-forward.eml"),
      );
      const parsed = await parseValidInboundMessage(
        bytes(
          raw.replace(
            "Subject: Fwd: Original subject",
            () =>
              `Subject: Original subject\r\n${threadHeader}: <prior@outside.test>`,
          ),
        ),
      );
      expect(parsed.forwardSource).toBe("none");
      expect(parsed.message.from).toBe("member@example.test");
      expect(parsed.message.messageId).toBe("<forward-wrapper@example.test>");
      expect(parsed.message.text).toContain("Please file this message.");
      expect(parsed.message.attachments).toMatchObject([
        { mimeType: "message/rfc822" },
      ]);
    },
  );

  test.each([
    ["outlook-forward-de.eml", "Vertragsentwurf"],
    ["gmail-forward-en.eml", "Filing deadline"],
    ["apple-forward-fr.eml", "Projet de contrat"],
  ])("extracts the original from %s", async (name, subject) => {
    const parsed = await parseValidInboundMessage(await fixture(name));
    expect(parsed.forwardSource).toBe("inline");
    expect(parsed.outerSender).toBe("member@example.test");
    expect(parsed.message.from).toBe("author@outside.test");
    expect(parsed.message.subject).toBe(subject);
    expect(parsed.message.date).toBe("2026-09-25T11:00:00.000Z");
  });

  test("rejects a forged duplicate From fixture", async () => {
    expect(
      await parseInboundMessageError(await fixture("forged-from.eml")),
    ).toMatchObject({
      reason: "invalidFrom",
    } satisfies Partial<InboundRefusal>);
  });

  test("normalizes message metadata and sanitizes active HTML", async () => {
    const raw = message(
      `${baseHeaders}\nCc: Colleague <colleague@example.test>\nIn-Reply-To: <FIRST@EXAMPLE.TEST>\nReferences: <FIRST@EXAMPLE.TEST> <SECOND@example.test>\nContent-Type: text/html; charset=UTF-8`,
      `<p>Hello</p><script>alert(1)</script><a href="javascript:alert(1)" onclick="alert(1)">link</a><img src="https://remote.test/pixel">`,
    );
    const parsed = await parseValidInboundMessage(raw);

    expect(parsed.outerSender).toBe("member@example.test");
    expect(parsed.forwardSource).toBe("none");
    expect(parsed.message.to).toEqual(["matter@example.test"]);
    expect(parsed.message.cc).toEqual(["colleague@example.test"]);
    expect(parsed.message.inReplyTo).toBe("<FIRST@example.test>");
    expect(parsed.message.references).toEqual([
      "<FIRST@example.test>",
      "<SECOND@example.test>",
    ]);
    expect(parsed.message.html).toContain("Hello");
    expect(parsed.message.html).not.toMatch(
      /script|javascript:|onclick|https:\/\/remote/u,
    );
    expect(parsed.message.contentHash).toMatch(/^[0-9a-f]{64}$/u);
  });

  test("extracts one attached RFC 822 message and keeps outer filer separate", async () => {
    const original = message(
      [
        "From: Author <author@outside.test>",
        "To: Member <member@example.test>",
        "Subject: Original subject",
        "Date: Fri, 25 Sep 2026 11:00:00 +0000",
        "Message-ID: <original@outside.test>",
        "Content-Type: multipart/mixed; boundary=inner",
      ].join("\n"),
      [
        "--inner",
        "Content-Type: text/plain; charset=UTF-8",
        "",
        "Original body",
        "--inner",
        "Content-Type: application/pdf",
        'Content-Disposition: attachment; filename="../brief.pdf"',
        "Content-Transfer-Encoding: base64",
        "",
        "JVBERi0xLjQ=",
        "--inner--",
      ].join("\r\n"),
    );
    const raw = message(
      `${baseHeaders}\nContent-Type: multipart/mixed; boundary=outer`,
      [
        "--outer",
        "Content-Type: text/plain",
        "",
        "Please file this",
        "--outer",
        "Content-Type: message/rfc822",
        'Content-Disposition: attachment; filename="forward.eml"',
        "Content-Transfer-Encoding: base64",
        "",
        Buffer.from(original).toBase64(),
        "--outer--",
      ].join("\r\n"),
    );

    const parsed = await parseValidInboundMessage(raw);
    expect(parsed.outerSender).toBe("member@example.test");
    expect(parsed.forwardSource).toBe("attached");
    expect(parsed.message.from).toBe("author@outside.test");
    expect(parsed.message.subject).toBe("Original subject");
    expect(parsed.message.text).toContain("Original body");
    expect(parsed.message.messageId).toBe("<original@outside.test>");
    expect(parsed.message.attachments).toHaveLength(1);
    expect(String(parsed.message.attachments[0]?.fileName)).toBe(
      "___brief.pdf",
    );
  });

  test.each([
    ["---------- Forwarded message ---------", "From", "Date", "Subject", "To"],
    ["-----Original Message-----", "From", "Sent", "Subject", "To"],
    ["Begin forwarded message:", "From", "Date", "Subject", "To"],
    ["-----Původní zpráva-----", "Od", "Odesláno", "Předmět", "Komu"],
    ["-----Ursprüngliche Nachricht-----", "Von", "Gesendet", "Betreff", "An"],
    ["-----Message transféré-----", "De", "Envoyé", "Objet", "À"],
    ["-----Mensaje reenviado-----", "De", "Enviado", "Asunto", "Para"],
  ])(
    "extracts a forward with localized headers: %s",
    async (marker, from, date, subject, to) => {
      const raw = message(
        baseHeaders.replace(
          "Subject: Filed message",
          () =>
            `Subject: ${/original message|původní zpráva|ursprüngliche nachricht/iu.test(marker) ? "Fwd:" : "Filed message"} Original subject`,
        ),
        [
          "Please file this",
          "",
          marker,
          `${from}: Author <author@outside.test>`,
          `${date}: Fri, 25 Sep 2026 11:00:00 +0000`,
          `${subject}: Original subject`,
          `${to}: Member <member@example.test>`,
          "",
          "Original body",
        ].join("\r\n"),
      );
      const parsed = await parseValidInboundMessage(raw);
      expect(parsed.forwardSource).toBe("inline");
      expect(parsed.outerSender).toBe("member@example.test");
      expect(parsed.message.from).toBe("author@outside.test");
      expect(parsed.message.subject).toBe("Original subject");
      expect(parsed.message.text).toBe("Original body");
    },
  );

  test("falls back to the member's message for ambiguous inline forwards", async () => {
    const raw = message(
      baseHeaders,
      [
        "-----Original Message-----",
        "From: Author <author@outside.test>",
        "To: Member <member@example.test>",
        "Subject: No date",
        "",
        "Body",
      ].join("\r\n"),
    );
    const parsed = await parseValidInboundMessage(raw);
    expect(parsed.forwardSource).toBe("none");
    expect(parsed.message.from).toBe("member@example.test");
    expect(parsed.message.text).toContain("No date");
  });

  test("keeps a complete ambiguous Outlook quote under its author", async () => {
    const raw = message(
      baseHeaders,
      [
        "Please keep this entire note",
        "",
        "-----Original Message-----",
        "From: Author <author@outside.test>",
        "Sent: Fri, 25 Sep 2026 11:00:00 +0000",
        "To: Member <member@example.test>",
        "Subject: Prior message",
        "",
        "Quoted body",
      ].join("\r\n"),
    );
    const parsed = await parseValidInboundMessage(raw);
    expect(parsed.forwardSource).toBe("none");
    expect(parsed.message.text).toContain("Please keep this entire note");
    expect(parsed.message.text).toContain("Quoted body");
    expect(parsed.message.messageId).toBe("<wrapper@example.test>");
  });

  test("does not extract a quoted Gmail forward from a threaded reply", async () => {
    const raw = message(
      `${baseHeaders.replace(
        "Subject: Filed message",
        "Subject: Re: Filing deadline",
      )}\nIn-Reply-To: <prior@outside.test>\nReferences: <prior@outside.test>`,
      [
        "I object to this deadline.",
        "",
        "---------- Forwarded message ---------",
        "From: Author <author@outside.test>",
        "Date: Fri, 25 Sep 2026 11:00:00 +0000",
        "Subject: Filing deadline",
        "To: Member <member@example.test>",
        "",
        "The filing deadline is 30 September.",
      ].join("\r\n"),
    );
    const parsed = await parseValidInboundMessage(raw);
    expect(parsed.forwardSource).toBe("none");
    expect(parsed.message.from).toBe("member@example.test");
    expect(parsed.message.text).toContain("I object to this deadline.");
    expect(parsed.message.text).toContain(
      "The filing deadline is 30 September.",
    );
    expect(parsed.message.inReplyTo).toBe("<prior@outside.test>");
  });

  test("keeps an inline forward with a timezone-free date under the filer", async () => {
    const raw = message(
      baseHeaders,
      [
        "-----Original Message-----",
        "From: Author <author@outside.test>",
        "Sent: 25/09/2026 11:00",
        "To: Member <member@example.test>",
        "Subject: Original subject",
        "",
        "Original body",
      ].join("\r\n"),
    );
    const parsed = await parseValidInboundMessage(raw);
    expect(parsed.forwardSource).toBe("none");
    expect(parsed.message.from).toBe("member@example.test");
  });

  test("falls back when the only attached message has no valid headers", async () => {
    const raw = message(
      `${baseHeaders}\nContent-Type: multipart/mixed; boundary=outer`,
      [
        "--outer",
        "Content-Type: text/plain",
        "",
        "Please file this",
        "--outer",
        "Content-Type: message/rfc822",
        'Content-Disposition: attachment; filename="message.eml"',
        "",
        "broken message",
        "--outer--",
      ].join("\r\n"),
    );
    const parsed = await parseValidInboundMessage(raw);
    expect(parsed.forwardSource).toBe("none");
    expect(parsed.message.from).toBe("member@example.test");
    expect(parsed.message.attachments).toHaveLength(1);
  });

  test("does not let duplicated or multiple outer From mailboxes select a filer", async () => {
    for (const from of [
      "From: member@example.test\nFrom: outsider@outside.test",
      "From: member@example.test, outsider@outside.test",
    ]) {
      const raw = message(
        `${from}\nTo: matter@example.test\nSubject: Test`,
        "Body",
      );
      expect(await parseInboundMessageError(raw)).toMatchObject({
        reason: "invalidFrom",
      } satisfies Partial<InboundRefusal>);
    }
    const absent = await parseValidInboundMessage(
      message("To: matter@example.test\nSubject: Test", "Body"),
    );
    expect(absent.outerSender).toBeNull();
  });

  test("accepts a message with headers and no body", async () => {
    const parsed = await parseValidInboundMessage(
      bytes(`${baseHeaders.replace(/\n/gu, "\r\n")}\r\n`),
    );
    expect(parsed.outerSender).toBe("member@example.test");
    expect(parsed.message.from).toBe("member@example.test");
  });

  test("still rejects headers without a separator past the header limit", async () => {
    const raw = bytes(
      `${baseHeaders.replace(/\n/gu, "\r\n")}\r\nX-Padding: ${"a".repeat(INBOUND_MAIL_LIMITS.headerBytes)}\r\n`,
    );
    expect(await parseInboundMessageError(raw)).toMatchObject({
      reason: "headersTooLarge",
    } satisfies Partial<InboundRefusal>);
  });

  test("rejects oversized raw messages and dangerous attachment names", async () => {
    const oversized = new Uint8Array(INBOUND_MAIL_LIMITS.rawBytes + 1);
    expect(await parseInboundMessageError(oversized)).toMatchObject({
      reason: "rawTooLarge",
    } satisfies Partial<InboundRefusal>);

    const raw = message(
      `${baseHeaders}\nContent-Type: multipart/mixed; boundary=outer`,
      [
        "--outer",
        "Content-Type: text/plain",
        "",
        "Body",
        "--outer",
        "Content-Type: application/octet-stream",
        'Content-Disposition: attachment; filename="invoice.pdf.exe"',
        "",
        "unsafe",
        "--outer--",
      ].join("\r\n"),
    );
    expect(await parseInboundMessageError(raw)).toMatchObject({
      reason: "unsafeAttachment",
    } satisfies Partial<InboundRefusal>);
  });

  test("enforces decoded attachment and body limits before storage", async () => {
    const hugeAttachment = message(
      `${baseHeaders}\nContent-Type: multipart/mixed; boundary=outer`,
      [
        "--outer",
        "Content-Type: application/pdf",
        'Content-Disposition: attachment; filename="large.pdf"',
        "Content-Transfer-Encoding: base64",
        "",
        Buffer.alloc(INBOUND_MAIL_LIMITS.attachmentBytes + 1, 0x41).toBase64(),
        "--outer--",
      ].join("\r\n"),
    );
    expect(await parseInboundMessageError(hugeAttachment)).toMatchObject({
      reason: "attachmentTooLarge",
    } satisfies Partial<InboundRefusal>);

    const hugeBody = message(
      baseHeaders,
      "A".repeat(INBOUND_MAIL_LIMITS.bodyBytes + 1),
    );
    expect(await parseInboundMessageError(hugeBody)).toMatchObject({
      reason: "bodyTooLarge",
    } satisfies Partial<InboundRefusal>);
  });

  test("rejects executable bytes with a harmless filename", async () => {
    const raw = message(
      `${baseHeaders}\nContent-Type: multipart/mixed; boundary=outer`,
      [
        "--outer",
        "Content-Type: application/octet-stream",
        'Content-Disposition: attachment; filename="brief.pdf"',
        "Content-Transfer-Encoding: base64",
        "",
        Buffer.from([0x4d, 0x5a, 0, 0]).toBase64(),
        "--outer--",
      ].join("\r\n"),
    );
    expect(await parseInboundMessageError(raw)).toMatchObject({
      reason: "unsafeAttachment",
    } satisfies Partial<InboundRefusal>);
  });

  test("content identity excludes the forwarding wrapper", async () => {
    const forwarded = (preface: string) =>
      message(
        baseHeaders,
        [
          preface,
          "",
          "---------- Forwarded message ---------",
          "From: Author <author@outside.test>",
          "Date: Fri, 25 Sep 2026 11:00:00 +0000",
          "Subject: Original subject",
          "To: Member <member@example.test>",
          "",
          "Original body",
        ].join("\r\n"),
      );
    const first = await parseValidInboundMessage(forwarded("Please file"));
    const second = await parseValidInboundMessage(forwarded("FYI"));
    expect(first.message.contentHash).toBe(second.message.contentHash);
  });

  const originalLines = [
    "From: Author <author@outside.test>",
    "To: Member <member@example.test>",
    "Subject: Original subject",
    "Date: Fri, 25 Sep 2026 11:00:00 +0000",
    "Message-ID: <original@outside.test>",
  ];
  const part = (...lines: string[]) => ["--outer", ...lines];
  const note = part("Content-Type: text/plain", "", "Note the deadline.");
  const file = (name: string) =>
    part(
      "Content-Type: application/pdf",
      `Content-Disposition: attachment; filename="${name}"`,
      "",
      `Bytes of ${name}`,
    );
  const attachedMail = (...files: string[]) =>
    part(
      "Content-Type: message/rfc822",
      'Content-Disposition: attachment; filename="original.eml"',
      "",
      ...originalLines,
      "Content-Type: multipart/mixed; boundary=inner",
      "",
      "--inner",
      "Content-Type: text/plain",
      "",
      "Original body.",
      ...files.flatMap((name) => ["--inner", ...file(name).slice(1)]),
      "--inner--",
    );
  const quotedMail = [
    "",
    "---------- Forwarded message ---------",
    ...originalLines.slice(0, 4),
    "",
    "Original body.",
  ];
  const forward = async (...parts: string[][]) =>
    await parseInboundMessage(
      message(
        `${baseHeaders}\nContent-Type: multipart/mixed; boundary=outer`,
        [...parts.flat(), "--outer--"].join("\r\n"),
      ),
    );
  const names = (attachments: { fileName: string }[]) =>
    attachments.map(({ fileName }) => fileName).toSorted(compareCodeUnit);

  type ForwardCase = {
    name: string;
    parts: string[][];
    original: string[];
    covering: { text: string; files: string[] } | null;
  };
  test.each<ForwardCase>([
    {
      name: "an attached original keeps the note and the other files with their sender",
      parts: [note, attachedMail("brief.pdf"), file("contract.pdf")],
      original: ["brief.pdf"],
      covering: { text: "Note the deadline.", files: ["contract.pdf"] },
    },
    {
      name: "an attached original with only another file beside it",
      parts: [attachedMail(), file("contract.pdf")],
      original: [],
      covering: { text: "", files: ["contract.pdf"] },
    },
    {
      name: "a quoted original keeps the files, whose place is unknown",
      parts: [[...note, ...quotedMail], file("contract.pdf")],
      original: ["contract.pdf"],
      covering: { text: "Note the deadline.", files: [] },
    },
    {
      name: "a bare attached original has nothing sent with it",
      parts: [attachedMail("brief.pdf")],
      original: ["brief.pdf"],
      covering: null,
    },
    {
      name: "a bare quoted original has nothing sent with it",
      parts: [part("Content-Type: text/plain", "", ...quotedMail)],
      original: [],
      covering: null,
    },
  ])("$name", async ({ parts, original, covering }) => {
    const parsed = (await forward(...parts)).unwrap();
    assert.ok(parsed.forwardSource !== "none");
    expect(parsed.message).toMatchObject({
      messageId:
        parsed.forwardSource === "attached" ? "<original@outside.test>" : null,
      text: "Original body.",
    });
    expect(names(parsed.message.attachments)).toEqual(original);
    expect(
      parsed.covering && {
        from: parsed.covering.from,
        messageId: parsed.covering.messageId,
        text: parsed.covering.text,
        files: names(parsed.covering.attachments),
      },
    ).toEqual(
      covering && {
        from: "member@example.test",
        messageId: "<wrapper@example.test>",
        ...covering,
      },
    );
  });

  test("a covering note written as a web page is kept, an empty one is not", async () => {
    const page = (body: string) => part("Content-Type: text/html", "", body);
    const noted = (
      await forward(page("<p>Note the <b>deadline</b>.</p>"), attachedMail())
    ).unwrap();
    assert.ok(noted.forwardSource === "attached");
    expect(noted.covering?.html).toContain("<b>deadline</b>");
    const empty = (
      await forward(page("<div><br></div>"), attachedMail())
    ).unwrap();
    assert.ok(empty.forwardSource === "attached");
    expect(empty.covering).toBeNull();
  });

  test("the same words sent with another original are another message", async () => {
    const identity = async (...parts: string[][]) => {
      const parsed = (await forward(...parts)).unwrap();
      return parsed.forwardSource === "none"
        ? parsed.message.contentHash
        : parsed.covering?.contentHash;
    };
    const withFirst = await identity(note, attachedMail("one.pdf"));
    expect(await identity(note, attachedMail("one.pdf"))).toBe(withFirst);
    expect(await identity(note, attachedMail("two.pdf"))).not.toBe(withFirst);
    expect(await identity(note)).not.toBe(withFirst);
  });

  test("several attached mails all stay as files of the member's message", async () => {
    const parsed = (
      await forward(note, attachedMail("one.pdf"), attachedMail("two.pdf"))
    ).unwrap();
    expect(parsed.forwardSource).toBe("none");
    expect(parsed.message.text).toBe("Note the deadline.");
    expect(names(parsed.message.attachments)).toEqual([
      "original.eml",
      "original.eml",
    ]);
  });

  test("the attachment limit counts the original and what came with it together", async () => {
    const files = Array.from(
      { length: INBOUND_MAIL_LIMITS.attachmentCount },
      (_, index) => `file-${index}.pdf`,
    );
    const split = async (beside: string[]) =>
      await forward(note, attachedMail(...files.slice(1)), ...beside.map(file));
    expect((await split(["beside.pdf"])).isOk()).toBe(true);
    // The attached original itself is none of the files.
    expect((await forward(attachedMail(), ...files.map(file))).isOk()).toBe(
      true,
    );
    const refused = await split(["beside.pdf", "one-too-many.pdf"]);
    expect(refused.isErr() && refused.error).toMatchObject({
      reason: "tooManyAttachments",
      outerSender: "member@example.test",
    });
  });

  test("two filers forwarding the same attached message yield one content identity", async () => {
    const original = message(
      [
        "From: Author <author@outside.test>",
        "To: Member <member@example.test>",
        "Subject: Original subject",
        "Date: Fri, 25 Sep 2026 11:00:00 +0000",
        "Message-ID: <CaseSensitive@OUTSIDE.TEST>",
        "Content-Type: text/plain",
      ].join("\n"),
      "Original body",
    );
    const wrapper = (filer: string, subject: string) =>
      message(
        [
          `From: ${filer}`,
          "To: Matter <matter@example.test>",
          `Subject: ${subject}`,
          "Content-Type: multipart/mixed; boundary=outer",
        ].join("\n"),
        [
          "--outer",
          "Content-Type: message/rfc822",
          'Content-Disposition: attachment; filename="original.eml"',
          "Content-Transfer-Encoding: base64",
          "",
          Buffer.from(original).toBase64(),
          "--outer--",
        ].join("\r\n"),
      );
    const first = await parseValidInboundMessage(
      wrapper("member@example.test", "First wrapper"),
    );
    const second = await parseValidInboundMessage(
      wrapper("colleague@example.test", "Second wrapper"),
    );
    expect(first.forwardSource).toBe("attached");
    expect(second.forwardSource).toBe("attached");
    expect(first.outerSender).not.toBe(second.outerSender);
    expect(first.message.messageId).toBe("<CaseSensitive@outside.test>");
    expect(first.message.contentHash).toBe(second.message.contentHash);
  });

  test("content identity canonicalizes explicit dates and unordered participants", async () => {
    const one = message(
      [
        "From: author@outside.test",
        "To: one@example.test, two@example.test",
        "Cc: three@example.test, four@example.test",
        "Date: Fri, 25 Sep 2026 11:00:00 +0000",
        "Subject: Update",
        "Content-Type: text/plain",
      ].join("\n"),
      "Same body",
    );
    const two = message(
      [
        "From: author@outside.test",
        "To: two@example.test, one@example.test",
        "Cc: four@example.test, three@example.test",
        "Date: Fri, 25 Sep 2026 13:00:00 +0200",
        "Subject: Update",
        "Content-Type: text/plain",
      ].join("\n"),
      "Same body",
    );
    const first = await parseValidInboundMessage(one);
    const second = await parseValidInboundMessage(two);
    expect(first.message.date).toBe("2026-09-25T11:00:00.000Z");
    expect(second.message.date).toBe(first.message.date);
    expect(first.message.to).not.toEqual(second.message.to);
    expect(first.message.contentHash).toBe(second.message.contentHash);
  });

  test.each([
    "not-a-date",
    "Fri, 25 Sep 2026 11:00:00",
    "2026-09-25T11:00:00",
    "Fri, 31 Feb 2026 11:00:00 +0000",
    "2026-02-31T11:00:00Z",
    "Fri, 25 Sep 2026 11:00:00 +0060",
    "Fri, 25 Sep 2026 11:00:00 +2400",
    "Fri, 25 Sep 2026 11:00:00 -0000",
  ])("treats invalid or zone-free raw Date as absent: %s", async (date) => {
    const raw = message(
      baseHeaders.replace("Sat, 26 Sep 2026 12:00:00 +0000", () => date),
      "Body",
    );
    const parsed = await parseValidInboundMessage(raw);
    expect(parsed.message.date).toBeNull();
  });

  test("reads Date from the raw header before PostalMime's host-dependent conversion", async () => {
    const noZone = message(
      baseHeaders.replace(
        "Sat, 26 Sep 2026 12:00:00 +0000",
        "Sat, 26 Sep 2026 12:00:00",
      ),
      "Body",
    );
    const withoutDate = message(
      baseHeaders.replace("Date: Sat, 26 Sep 2026 12:00:00 +0000\n", ""),
      "Body",
    );
    const first = await parseValidInboundMessage(noZone);
    const second = await parseValidInboundMessage(withoutDate);
    expect(first.message.date).toBeNull();
    expect(first.message.contentHash).toBe(second.message.contentHash);
  });

  test("normalizes an explicitly zoned raw Date with a trailing comment", async () => {
    const raw = message(
      baseHeaders.replace(
        "Sat, 26 Sep 2026 12:00:00 +0000",
        "Sat, 26 Sep 2026 14:00:00 +0200 (CEST)",
      ),
      "Body",
    );
    const parsed = await parseValidInboundMessage(raw);
    expect(parsed.message.date).toBe("2026-09-26T12:00:00.000Z");
  });

  test("date storage and content identity stay stable across host timezones", async () => {
    const ambiguous = message(
      baseHeaders.replace("12:00:00 +0000", "12:00:00"),
      "Body",
    );
    const zoned = message(
      baseHeaders.replace("12:00:00 +0000", "14:00:00 +0200"),
      "Body",
    );
    const identities = new Set<string>();
    const providerDates = new Set<string | undefined>();
    for (const timezone of ["UTC", "America/Los_Angeles", "Pacific/Auckland"]) {
      testState.setEnv("TZ", timezone);
      providerDates.add((await PostalMime.parse(ambiguous)).date);
      const withoutZone = await parseValidInboundMessage(ambiguous);
      const withZone = await parseValidInboundMessage(zoned);
      expect(withoutZone.message.date).toBeNull();
      expect(withZone.message.date).toBe("2026-09-26T12:00:00.000Z");
      identities.add(
        JSON.stringify([
          withoutZone.message.contentHash,
          withZone.message.contentHash,
        ]),
      );
    }
    expect(providerDates.size).toBeGreaterThan(1);
    expect(identities.size).toBe(1);
  });

  const withAttachment = (mimeType: string, name: string, content: string) =>
    message(
      `${baseHeaders}\nContent-Type: multipart/mixed; boundary=outer`,
      [
        "--outer",
        "Content-Type: text/plain",
        "",
        "Original body",
        "--outer",
        `Content-Type: ${mimeType}`,
        `Content-Disposition: attachment; filename="${name}"`,
        "Content-Transfer-Encoding: base64",
        "",
        Buffer.from(content).toBase64(),
        "--outer--",
      ].join("\r\n"),
    );

  test.each([
    ["application/octet-stream", "brief.pdf", "%PDF-1.7\n", "application/pdf"],
    ["application/x-pdf", "brief", "%PDF-1.7\n", "application/pdf"],
    ["application/octet-stream", "note.txt", "note", "text/plain"],
    // The bytes contradict the name, so the statement stands and the scan
    // does not refuse the message for it.
    [
      "application/octet-stream",
      "brief.pdf",
      "not a PDF",
      "application/octet-stream",
    ],
    [
      "application/octet-stream",
      "brief.docx",
      "not a ZIP",
      "application/octet-stream",
    ],
    // Stored as `_docx`, a name that no longer says Word.
    [
      "application/octet-stream",
      ".docx",
      "PK\u0003\u0004",
      "application/octet-stream",
    ],
    // A specific statement stays as it is, for the scan to judge.
    ["application/pdf", "brief.txt", "not a PDF", "application/pdf"],
  ])(
    "an attachment stated as %s and named %s with the bytes %j is a %s",
    async (stated, name, content, mimeType) => {
      const parsed = await parseValidInboundMessage(
        withAttachment(stated, name, content),
      );
      expect(parsed.message.attachments).toMatchObject([
        { mimeType, statedMimeType: stated },
      ]);
    },
  );

  test.each(["cs.ts", "module.cjs", "view.jsx", "drawing.svgz"])(
    "%s of a generic type is filed as stated",
    async (name) => {
      const parsed = await parseValidInboundMessage(
        withAttachment("application/octet-stream", name, "content"),
      );
      expect(parsed.message.attachments).toMatchObject([
        { fileName: name, mimeType: "application/octet-stream" },
      ]);
    },
  );

  test("refuses an attachment stated as a web page", async () => {
    const error = await parseInboundMessageError(
      withAttachment("text/html", "page.txt", "content"),
    );
    expect(error.reason).toBe("unsafeAttachment");
  });

  // The hash is stored with each filed message and recognizes it when it
  // arrives again, so this value may not change.
  test("content identity reads the stated attachment type", async () => {
    const parsed = await parseValidInboundMessage(
      withAttachment("application/octet-stream", "brief.pdf", "%PDF-1.7\n"),
    );
    expect(parsed.message.contentHash).toBe(
      "c15fc1f5c1363e1b1887deab30ddff84f24b29ae8da5ec78983805089d9ab1a8",
    );
  });

  test("content identity ignores attachment order and transport filenames", async () => {
    const attachment = (fileName: string, content: string) =>
      [
        "--outer",
        "Content-Type: application/pdf",
        `Content-Disposition: attachment; filename="${fileName}"`,
        "Content-Transfer-Encoding: base64",
        "",
        Buffer.from(content).toBase64(),
      ].join("\r\n");
    const email = (parts: string[]) =>
      message(
        `${baseHeaders}\nContent-Type: multipart/mixed; boundary=outer`,
        [
          "--outer",
          "Content-Type: text/plain",
          "",
          "Original body",
          ...parts,
          "--outer--",
        ].join("\r\n"),
      );
    const first = await parseValidInboundMessage(
      email([
        attachment("first.pdf", "first"),
        attachment("second.pdf", "second"),
      ]),
    );
    const second = await parseValidInboundMessage(
      email([
        attachment("renamed-second.pdf", "second"),
        attachment("renamed-first.pdf", "first"),
      ]),
    );
    expect(
      first.message.attachments.map(({ fileName }) => fileName),
    ).not.toEqual(second.message.attachments.map(({ fileName }) => fileName));
    expect(first.message.contentHash).toBe(second.message.contentHash);
  });
});
