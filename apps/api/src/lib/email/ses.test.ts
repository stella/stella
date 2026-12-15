import { describe, expect, test } from "bun:test";
import * as v from "valibot";

import { buildSesSendEmailInput, serializeSesSendEmailBody } from "./ses";
import { listUnsubscribeHeaders } from "./transport";

/** A PNG signature: the 0x89 lead byte and CRLF are what a 7bit part breaks. */
const PNG_SIGNATURE = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
]);

const baseMessage = {
  from: "Stella <no-reply@stella.test>",
  to: "user@example.com",
  subject: "New sign-in to your account",
  html: '<p>New sign-in</p><img src="cid:sign-in-location-map" alt="Map" />',
  text: "New sign-in to your account",
};

describe("buildSesSendEmailInput", () => {
  test("uses Content.Simple when there are no inline images", () => {
    const input = buildSesSendEmailInput({
      message: {
        ...baseMessage,
        replyTo: "support@stella.test",
      },
      configurationSetName: "transactional",
    });

    expect(input.FromEmailAddress).toBe(baseMessage.from);
    expect(input.Destination).toEqual({ ToAddresses: [baseMessage.to] });
    expect(input.ReplyToAddresses).toEqual(["support@stella.test"]);
    expect(input.ConfigurationSetName).toBe("transactional");
    expect(input.Content.Simple).toBeDefined();
    expect(input.Content.Raw).toBeUndefined();
  });

  test("a notification email names its one-click unsubscribe address, and other mail none", () => {
    // A break or bracket in the address cannot end the header early.
    expect(
      listUnsubscribeHeaders("https://api.stella.test/a\r\nBcc: x@y.test<>"),
    ).toEqual([
      {
        name: "List-Unsubscribe",
        value: "<https://api.stella.test/aBcc:%20x@y.test%3C%3E>",
      },
      { name: "List-Unsubscribe-Post", value: "List-Unsubscribe=One-Click" },
    ]);
    const url =
      "https://api.stella.test/public/email-unsubscribe/eu1.payload.sig";
    const { html: _html, ...plain } = baseMessage;
    const simple = buildSesSendEmailInput({
      message: { ...plain, html: "<p>Task</p>", listUnsubscribeUrl: url },
      configurationSetName: "transactional",
    });
    expect(simple.Content.Simple?.Headers).toEqual([
      { Name: "List-Unsubscribe", Value: `<${url}>` },
      { Name: "List-Unsubscribe-Post", Value: "List-Unsubscribe=One-Click" },
    ]);

    const raw = buildSesSendEmailInput({
      message: {
        ...baseMessage,
        listUnsubscribeUrl: url,
        inlineImages: [
          {
            contentId: "sign-in-location-map",
            filename: "sign-in-location.png",
            contentType: "image/png",
            content: PNG_SIGNATURE,
          },
        ],
      },
      configurationSetName: "transactional",
    });
    const rawBytes = raw.Content.Raw?.Data;
    const mime =
      rawBytes instanceof Uint8Array ? new TextDecoder().decode(rawBytes) : "";
    expect(mime).toContain(`List-Unsubscribe: <${url}>\r\n`);
    expect(mime).toContain(
      "List-Unsubscribe-Post: List-Unsubscribe=One-Click\r\n",
    );

    for (const listUnsubscribeUrl of [
      undefined,
      "not a url",
      "mailto:unsubscribe@stella.test",
      "ftp://files.stella.test/unsubscribe",
    ]) {
      const other = buildSesSendEmailInput({
        message: {
          ...plain,
          html: "<p>Task</p>",
          ...(listUnsubscribeUrl === undefined ? {} : { listUnsubscribeUrl }),
        },
        configurationSetName: "transactional",
      });
      expect(
        other.Content.Simple,
        String(listUnsubscribeUrl),
      ).not.toHaveProperty("Headers");
    }
  });

  test("uses Content.Raw with multipart/related, base64 encoding, and no multipart/mixed for inline images", () => {
    const input = buildSesSendEmailInput({
      message: {
        ...baseMessage,
        replyTo: "support@stella.test",
        inlineImages: [
          {
            contentId: "sign-in-location-map",
            filename: "sign-in-location.png",
            contentType: "image/png",
            content: PNG_SIGNATURE,
          },
        ],
      },
      configurationSetName: "transactional",
    });

    expect(input.FromEmailAddress).toBe(baseMessage.from);
    expect(input.Destination).toEqual({ ToAddresses: [baseMessage.to] });
    expect(input.ReplyToAddresses).toBeUndefined();
    expect(input.ConfigurationSetName).toBe("transactional");
    expect(input.Content.Simple).toBeUndefined();

    const rawBytes = input.Content.Raw?.Data;
    expect(rawBytes).toBeInstanceOf(Uint8Array);
    if (!(rawBytes instanceof Uint8Array)) {
      return;
    }

    const mime = new TextDecoder().decode(rawBytes);
    expect(mime).toContain("Content-Type: multipart/alternative;");
    expect(mime).toContain(
      'Content-Type: multipart/related; type="text/html";',
    );
    expect(mime).not.toContain("multipart/mixed");
    expect(mime).toContain("Content-ID: <sign-in-location-map>");
    expect(mime).toContain("Content-Transfer-Encoding: base64");
    expect(mime).toContain(
      'Content-Disposition: inline; filename="sign-in-location.png"',
    );
    expect(mime).toContain("iVBORw0KGgo=");
    expect(mime).toContain("Reply-To: support@stella.test");
  });

  test("RFC 2047 encodes and folds long non-ASCII subjects within 76-char lines", () => {
    const longSubject =
      "Nuevo inicio de sesión en tu cuenta de stella desde un dispositivo nuevo";
    const input = buildSesSendEmailInput({
      message: {
        ...baseMessage,
        subject: longSubject,
        inlineImages: [
          {
            contentId: "sign-in-location-map",
            filename: "sign-in-location.png",
            contentType: "image/png",
            content: PNG_SIGNATURE,
          },
        ],
      },
    });

    const rawBytes = input.Content.Raw?.Data;
    expect(rawBytes).toBeInstanceOf(Uint8Array);
    if (!(rawBytes instanceof Uint8Array)) {
      return;
    }

    const mime = new TextDecoder().decode(rawBytes);
    const headerBlock = mime.split("\r\n\r\n").at(0) ?? "";
    const subjectMatch = /^Subject: .+(?:\r\n .+)*/mu.exec(headerBlock);
    expect(subjectMatch).not.toBeNull();
    if (subjectMatch === null) {
      return;
    }

    const subjectLines = subjectMatch[0].split("\r\n");
    expect(subjectLines.length).toBeGreaterThan(1);
    for (const line of subjectLines) {
      expect(line.length).toBeLessThanOrEqual(76);
    }

    const words = [...subjectMatch[0].matchAll(/[=]\?UTF-8\?B\?([^?]+)\?=/gu)];
    expect(words.length).toBe(subjectLines.length);
    for (const word of words) {
      expect(word[0].length).toBeLessThanOrEqual(75);
    }
    const decoded = words
      .map((word) => Buffer.from(word[1] ?? "", "base64").toString("utf-8"))
      .join("");
    expect(decoded).toBe(longSubject);
  });

  test("serializes Simple and base64-encoded Raw wire payloads for SESv2", () => {
    const simpleInput = buildSesSendEmailInput({
      message: { ...baseMessage, replyTo: "support@stella.test" },
      configurationSetName: "transactional",
    });
    const simpleWire = v.parse(
      v.object({
        FromEmailAddress: v.string(),
        ReplyToAddresses: v.array(v.string()),
        ConfigurationSetName: v.string(),
        Content: v.object({
          Simple: v.object({
            Subject: v.object({ Data: v.string() }),
          }),
        }),
      }),
      JSON.parse(serializeSesSendEmailBody(simpleInput)),
    );
    expect(simpleWire.FromEmailAddress).toBe(baseMessage.from);
    expect(simpleWire.ReplyToAddresses).toEqual(["support@stella.test"]);
    expect(simpleWire.ConfigurationSetName).toBe("transactional");
    expect(simpleWire.Content.Simple.Subject.Data).toBe(baseMessage.subject);

    const rawInput = buildSesSendEmailInput({
      message: {
        ...baseMessage,
        inlineImages: [
          {
            contentId: "sign-in-location-map",
            filename: "sign-in-location.png",
            contentType: "image/png",
            content: PNG_SIGNATURE,
          },
        ],
      },
    });
    const rawWire = v.parse(
      v.object({
        Content: v.object({
          Raw: v.object({ Data: v.string() }),
        }),
      }),
      JSON.parse(serializeSesSendEmailBody(rawInput)),
    );
    const decodedMime = Buffer.from(
      rawWire.Content.Raw.Data,
      "base64",
    ).toString("utf-8");
    expect(decodedMime).toContain("Content-ID: <sign-in-location-map>");
  });
});
