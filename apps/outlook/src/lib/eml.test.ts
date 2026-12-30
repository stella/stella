import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";
import PostalMime, { type Address } from "postal-mime";

import { assertProperty } from "@stll/property-testing";

import { buildEmlFile } from "@/lib/eml";
import type {
  AttachmentDownloadResult,
  MailAddress,
  MailSnapshot,
} from "@/types";

const baseSnapshot: MailSnapshot = {
  attachments: { items: [], status: "available" },
  bcc: [{ email: "blind@example.net", name: "Blind Recipient" }],
  bodyHtml: '<p>Please review the <a href="https://example.com">draft</a>.</p>',
  bodyText: "Please review the attached draft before Friday.",
  cc: [{ email: "partner@firm.example", name: "Partner" }],
  conversationId: "conv-1",
  draftKind: "reply",
  fieldsKey: "",
  fileSupport: { source: "rebuilt", status: "available" },
  from: { email: "client@example.com", name: "Jane Client" },
  internetMessageId: "<msg-1@example.com>",
  itemInstanceKey: "item-instance-1",
  itemId: "item-1",
  mode: "read",
  sentAt: "2026-06-13T09:00:00.000Z",
  subject: "SPA review",
  to: [{ email: "lawyer@firm.example", name: "Lawyer" }],
  userEmail: "lawyer@firm.example",
};

const downloaded = (
  name: string,
  type: string,
  bytes: Uint8Array = new Uint8Array([1, 2, 3, 4]),
): AttachmentDownloadResult => ({
  attachmentId: name,
  file: new File([Uint8Array.from(bytes)], name, { type }),
  type: "downloaded",
});

const sanitizeExpectedHeader = (value: string): string =>
  value.replace(/[\r\n]+/gu, " ").trim();

const normalizeExpectedBody = (value: string): string =>
  value.replace(/\r\n|\r/gu, "\n");

const EXPECTED_MEDIA_TYPE = /^[A-Za-z0-9!#$&^_.+-]+\/[A-Za-z0-9!#$&^_.+-]+$/u;

const FALLBACK_SENDER = "unknown@sender.invalid";

const ORDINARY_ADDRESS = /^[a-z0-9._-]{1,64}@[a-z0-9.-]{1,64}$/u;

const expectMailbox = (
  actual: Address | undefined,
  { email, name }: MailAddress,
): void => {
  const address = actual?.address ?? "";
  const displayName = actual?.name ?? "";
  // The source address is never lost or altered: it is the address, or it
  // stands in the name beside the placeholder.
  if (address === FALLBACK_SENDER && email !== FALLBACK_SENDER) {
    expect(displayName).toContain(sanitizeExpectedHeader(email));
  } else {
    expect([address, `<${address}>`]).toContain(email.trim());
  }
  expect(displayName).toContain(sanitizeExpectedHeader(name));
  if (ORDINARY_ADDRESS.test(email)) {
    expect(actual).toEqual({
      address: email,
      name: sanitizeExpectedHeader(name),
    });
  }
};

const expectedMediaType = (value: string): string => {
  const clean = sanitizeExpectedHeader(value).split(";")[0]?.trim() ?? "";
  return clean.length <= 255 && EXPECTED_MEDIA_TYPE.test(clean)
    ? clean.toLowerCase()
    : "application/octet-stream";
};

const assertRoundTrip = async (
  snapshot: MailSnapshot,
  attachments: AttachmentDownloadResult[],
): Promise<void> => {
  const file = await buildEmlFile({ snapshot, attachments });
  const raw = await file.text();

  // RFC 5322 section 2.1.1: lines must not exceed 998 characters.
  for (const line of raw.split("\r\n")) {
    expect(line.length).toBeLessThanOrEqual(998);
  }

  // RFC 2047 section 2: encoded-words must not exceed 75 characters.
  for (const match of raw.matchAll(/[=]\?UTF-8\?B\?[^?]*\?=/gu)) {
    expect(match[0].length).toBeLessThanOrEqual(75);
  }

  // Top-level headers must stay 7-bit ASCII (RFC 2047 / RFC 2231).
  const headerBlock = raw.split("\r\n\r\n")[0] ?? "";
  expect(/^[\t\r\n\x20-\x7e]*$/u.test(headerBlock)).toBe(true);

  const parsed = await PostalMime.parse(raw);

  const expectedSubject =
    sanitizeExpectedHeader(snapshot.subject) || "(No subject)";
  expect(parsed.subject).toBe(expectedSubject);

  const fallbackEmail =
    snapshot.userEmail && snapshot.userEmail.trim().length > 0
      ? snapshot.userEmail
      : FALLBACK_SENDER;
  const sender: MailAddress = snapshot.from ?? {
    email: fallbackEmail,
    name: "",
  };
  expectMailbox(parsed.from, sender);

  const expectAddressList = (
    actual: typeof parsed.to,
    expected: readonly MailAddress[],
  ) => {
    if (expected.length === 0) {
      expect(actual ?? []).toEqual([]);
      return;
    }
    expect(actual).toHaveLength(expected.length);
    for (const [index, source] of expected.entries()) {
      expectMailbox(actual?.[index], source);
    }
  };

  expectAddressList(parsed.to, snapshot.to);
  expectAddressList(parsed.cc, snapshot.cc);
  expectAddressList(parsed.bcc, snapshot.bcc);

  if (snapshot.internetMessageId) {
    const cleanId = sanitizeExpectedHeader(snapshot.internetMessageId);
    const validId =
      cleanId.length > 0 &&
      cleanId.length <= 900 &&
      /^[\x20-\x7e]+$/u.test(cleanId);
    expect(parsed.messageId).toBe(validId ? cleanId : undefined);
  }

  if (snapshot.sentAt) {
    const parsedDate = new Date(snapshot.sentAt);
    if (Number.isNaN(parsedDate.getTime())) {
      expect(parsed.date).toBeUndefined();
    } else {
      // RFC 5322 Date has 1-second resolution.
      const expectedSeconds = Math.floor(parsedDate.getTime() / 1000);
      expect(parsed.date).toBeDefined();
      expect(Math.floor(new Date(parsed.date ?? "").getTime() / 1000)).toBe(
        expectedSeconds,
      );
    }
  }

  const expectedAttachments = attachments.filter(
    (item): item is Extract<AttachmentDownloadResult, { type: "downloaded" }> =>
      item.type === "downloaded",
  );
  const isSinglePartText =
    snapshot.bodyHtml.trim().length === 0 && expectedAttachments.length === 0;
  const normalizedText = normalizeExpectedBody(snapshot.bodyText);
  // PostalMime appends a final LF to a non-empty single-part text/plain body
  // when there is no closing MIME boundary delimiter.
  const expectedText =
    isSinglePartText &&
    normalizedText.length > 0 &&
    !normalizedText.endsWith("\n")
      ? `${normalizedText}\n`
      : normalizedText;
  expect(parsed.text ?? "").toBe(expectedText);

  if (snapshot.bodyHtml.trim().length > 0) {
    expect(parsed.html ?? "").toBe(normalizeExpectedBody(snapshot.bodyHtml));
  } else {
    expect(parsed.html).toBeUndefined();
  }

  expect(parsed.attachments).toHaveLength(expectedAttachments.length);
  for (let index = 0; index < expectedAttachments.length; index += 1) {
    const source = expectedAttachments[index];
    const actual = parsed.attachments[index];
    expect(source).toBeDefined();
    expect(actual).toBeDefined();
    if (!source || !actual) {
      continue;
    }
    expect(actual.filename).toBe(sanitizeExpectedHeader(source.file.name));
    expect(actual.mimeType.toLowerCase()).toBe(
      expectedMediaType(source.file.type),
    );
    const expectedBytes = new Uint8Array(await source.file.arrayBuffer());
    const actualBytes =
      typeof actual.content === "string"
        ? new TextEncoder().encode(actual.content)
        : new Uint8Array(actual.content);
    expect(Buffer.from(actualBytes).equals(Buffer.from(expectedBytes))).toBe(
      true,
    );
  }
};

const multilingualTokens = [
  "Příliš žluťoučký kůň",
  "العربية",
  "日本語テスト",
  "⚖️📄",
  'Doe, "John" \\ Jr.',
  "=?UTF-8?B?SGVsbG8=?=",
  "Line1\r\nInjected: evil\nLine2",
  "plain ASCII",
];

const richTextArb = fc
  .array(fc.constantFrom(...multilingualTokens), { maxLength: 6, minLength: 1 })
  .map((parts) => parts.join(" "));

const emailArb = fc.oneof(
  fc
    .tuple(
      fc.stringMatching(
        /^[a-z0-9](?:[a-z0-9_-]{0,8}(?:\.[a-z0-9_-]{1,6})?)?$/u,
      ),
      fc.constantFrom("example.com", "firm.example", "client.test"),
    )
    .map(([local, domain]) => `${local}@${domain}`),
  fc.constantFrom(
    "<wrapped@example.com>",
    "a@x.com>, <b@y.com",
    "group:member@example.com",
    "a;b@example.com",
    "@example.com",
    "user@",
    `${"a".repeat(250)}@example.com`,
    "",
    "   ",
    "bad\x07@example.com",
    "first\r\nsecond@example.com",
    'a"b@example.com',
    "a(b)@example.com",
    "a@b@example.com",
    "first..last@example.com",
    "first.last.@example.com",
    "=?UTF-8?B?SGVsbG8=?=@example.com",
    "český@example.com",
    "no-at-sign",
    "jiří@příklad.example",
    "/O=EXCHANGELABS/OU=EXCHANGE ADMINISTRATIVE GROUP/CN=RECIPIENTS/CN=0A1B2C",
  ),
);

const mailboxArb: fc.Arbitrary<MailAddress> = fc.record({
  email: emailArb,
  name: fc.oneof(fc.constant(""), fc.constant("  \r\n  "), richTextArb),
});

const mediaTypeArb = fc.constantFrom(
  "application/pdf",
  "text/plain",
  "text/plain; charset=utf-8",
  "application/pdf; name=ignored",
  `text/${"a".repeat(255)}`,
  "image/png",
  "application/octet-stream",
  "",
  "text/plain\r\nX-Injected: 1",
);

const attachmentArb = fc.record({
  bytes: fc.oneof(
    fc.constant(new Uint8Array(0)),
    fc.uint8Array({ maxLength: 256, minLength: 0 }),
  ),
  name: fc
    .tuple(
      fc.constantFrom(
        "invoice.pdf",
        "Smlouva_č_1.pdf",
        "عقد_الوكالة.docx",
        "契約書_最終版.pdf",
        "brief_⚖️📄.txt",
        'quote "and" \\ slash.txt',
        "100%20percent%2Fsign_č.txt",
        "=?UTF-8?B?SGVsbG8=?=.txt",
        "line\r\nbreak.txt",
        `${"Příliš_žluťoučký_kůň_العربية_日本語_⚖️_".repeat(3)}.pdf`,
      ),
    )
    .map(([name]) => name),
  type: mediaTypeArb,
});

const bodyTextArb = fc.oneof(
  fc.constant(""),
  richTextArb,
  fc.constant("x".repeat(1400)),
  fc.constant("ž".repeat(1100)),
  fc.constant(
    "Before\n--mix_0123456789abcdef0123456789abcdef\n--alt_0123456789abcdef0123456789abcdef--\nAfter",
  ),
);

const bodyHtmlArb = fc.oneof(
  fc.constant(""),
  richTextArb.map((text) => `<p>${text}</p>`),
  fc.constant(`<p>${"a".repeat(1400)}</p>`),
);

const sentAtArb = fc.oneof(
  fc
    .integer({ max: 1_900_000_000, min: 1_600_000_000 })
    .map((seconds) => new Date(seconds * 1000).toISOString()),
  fc.constant("not-a-date"),
);

describe("buildEmlFile", () => {
  test("produces a message/rfc822 file with the header set", async () => {
    const file = await buildEmlFile({
      snapshot: baseSnapshot,
      attachments: [],
    });
    expect(file.type).toBe("message/rfc822");
    expect(file.name).toBe("SPA review.eml");

    const raw = await file.text();
    expect(raw).toContain("Subject:");
    expect(raw).toContain("client@example.com");
    expect(raw).toContain("lawyer@firm.example");
    expect(raw).toContain("partner@firm.example");
    expect(raw).toContain("blind@example.net");
    expect(raw).toContain("multipart/alternative");
    expect(raw).toContain("https://example.com");
    expect(raw).toContain("<p>Please review the");
    expect(raw).toContain("Message-ID: <msg-1@example.com>");
    expect(raw).toContain("Please review the attached draft before Friday.");
  });

  test("embeds downloaded attachments and skips inline/skipped ones", async () => {
    const file = await buildEmlFile({
      snapshot: baseSnapshot,
      attachments: [
        downloaded("invoice.pdf", "application/pdf"),
        {
          attachmentId: "logo",
          name: "logo.png",
          reason: "inline skipped",
          type: "skipped",
        },
      ],
    });

    const raw = await file.text();
    expect(raw).toContain("invoice.pdf");
    expect(raw.toLowerCase()).toContain("base64");
    expect(raw).not.toContain("logo");
  });

  test("falls back to the user address when there is no sender", async () => {
    const file = await buildEmlFile({
      snapshot: { ...baseSnapshot, from: null },
      attachments: [],
    });
    const raw = await file.text();
    expect(raw).toContain("lawyer@firm.example");
  });

  test.each([
    "jiří@příklad.example",
    "/O=EXCHANGELABS/OU=EXCHANGE ADMINISTRATIVE GROUP/CN=RECIPIENTS/CN=0A1B2C",
  ])("keeps the address %s readable beside a name", async (email) => {
    const mailbox = { email, name: "Tým" };
    const file = await buildEmlFile({
      snapshot: {
        ...baseSnapshot,
        from: mailbox,
        to: [mailbox],
        cc: [mailbox],
        bcc: [mailbox],
      },
      attachments: [],
    });
    const parsed = await PostalMime.parse(await file.text());
    const shown = { address: FALLBACK_SENDER, name: `Tým (${email})` };
    expect(parsed.from).toEqual(shown);
    for (const list of [parsed.to, parsed.cc, parsed.bcc]) {
      expect(list).toEqual([shown]);
    }
  });

  test("uses a safe filename when the subject is empty", async () => {
    const file = await buildEmlFile({
      snapshot: { ...baseSnapshot, subject: "" },
      attachments: [],
    });
    expect(file.name).toBe("email.eml");
  });

  test("RFC 2047-encodes ASCII subjects containing literal encoded-word syntax", async () => {
    const literal = "=?UTF-8?B?SGVsbG8=?=";
    const file = await buildEmlFile({
      snapshot: { ...baseSnapshot, subject: literal },
      attachments: [],
    });
    const raw = await file.text();
    expect(raw).not.toContain(`Subject: ${literal}`);
    expect(raw).toContain("Subject: =?UTF-8?B?");
  });

  test("round-trips through PostalMime across multilingual, long, boundary, and edge-case inputs", async () => {
    await assertProperty(
      "round-trips through PostalMime across multilingual, long, boundary, and edge-case inputs",
      fc.property(
        fc.record({
          attachments: fc.array(attachmentArb, { maxLength: 3 }),
          bcc: fc.array(mailboxArb, { maxLength: 2 }),
          bodyHtml: bodyHtmlArb,
          bodyText: bodyTextArb,
          cc: fc.array(mailboxArb, { maxLength: 2 }),
          from: fc.option(mailboxArb, { nil: null }),
          internetMessageId: fc.constantFrom(
            "<msg-1@example.com>",
            "<msg-2@example.com>\r\nX-Evil: 1",
            "<český@example.com>",
            `<${"a".repeat(905)}@example.com>`,
            null,
          ),
          sentAt: sentAtArb,
          subject: fc.oneof(
            fc.constant(""),
            richTextArb,
            fc.constant(
              "Příliš žluťoučký kůň — العربية — 日本語 — ⚖️ ".repeat(6),
            ),
          ),
          to: fc.array(mailboxArb, { maxLength: 3 }),
          userEmail: fc.constantFrom(
            "lawyer@firm.example",
            "ondřej@example.cz",
            "EXCHANGE_USER",
            "   ",
            "",
          ),
        }),
        async (input) => {
          const snapshot: MailSnapshot = {
            ...baseSnapshot,
            bcc: input.bcc,
            bodyHtml: input.bodyHtml,
            bodyText: input.bodyText,
            cc: input.cc,
            from: input.from,
            internetMessageId: input.internetMessageId,
            sentAt: input.sentAt,
            subject: input.subject,
            to: input.to,
            userEmail: input.userEmail,
          };
          const attachments = input.attachments.map(({ bytes, name, type }) =>
            downloaded(name, type, bytes),
          );
          await assertRoundTrip(snapshot, attachments);
        },
      ),
      { numRuns: 50 },
    );

    // Explicit edge-case suite covering every required class deterministically.
    await assertRoundTrip(
      {
        ...baseSnapshot,
        bcc: [{ email: "bcc@example.com", name: "العربية\r\nBcc" }],
        bodyHtml: `<p>${"a".repeat(1200)}</p>`,
        bodyText: "",
        cc: [{ email: "cc@example.com", name: "日本語 テスト\nLine2" }],
        from: {
          email: "from@example.com",
          name: 'Novák, "Jan" \\ ⚖️\r\nX-Bad: 1',
        },
        internetMessageId: "<edge-1@example.com>\r\nX-Injected: 1",
        subject: `${"Příliš žluťoučký kůň — العربية — 日本語 — ⚖️📄 ".repeat(5)}\r\nInjected: 1`,
        to: [
          { email: "to1@example.com", name: 'Doe, "John" \\ Jr.' },
          { email: "to2@example.com", name: "=?UTF-8?B?SGVsbG8=?=" },
        ],
      },
      [
        downloaded("empty.txt", "text/plain", new Uint8Array(0)),
        downloaded(
          "Smlouva_العربية_日本語_⚖️.pdf",
          "application/pdf",
          new Uint8Array([0, 1, 2, 127, 128, 255]),
        ),
        downloaded(
          "bad\r\nname.txt",
          "text/plain\r\nX-Injected: 1",
          new Uint8Array([65, 66]),
        ),
      ],
    );

    await assertRoundTrip(
      {
        ...baseSnapshot,
        bodyHtml: "",
        bodyText: `${"x".repeat(1200)}\n--mix_fake_boundary\n--alt_fake_boundary--\n${"ž".repeat(1100)}`,
      },
      [],
    );
  });
});
