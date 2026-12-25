import { describe, expect, test } from "bun:test";

import { load } from "@stll/html";
import {
  EMAIL_PREVIEW_DOM_OPTIONS,
  loadEmailDocument,
  serializeEmailPreviewMarkup,
} from "@stll/html/email";
import { isTag } from "@stll/html/nodes";

import {
  type ParsedEmail,
  renderEmailBodyHtml,
  renderEmailHtml,
} from "@/api/lib/files/email-to-html";

const PARSER_DIVERGENT_ELEMENTS = [
  "noscript",
  "noembed",
  "noframes",
  "xmp",
  "plaintext",
  "template",
  "iframe",
] as const;

const REMOTE_URL = "https://preview-resource.invalid/item";
const NOSCRIPT_BODY =
  '<body><noscript>&lt;a href="https://preview-resource.invalid/"&gt;Open&lt;/a&gt;</noscript></body>';

const htmlEmail = (html: string): ParsedEmail => ({
  subject: null,
  from: null,
  to: [],
  cc: [],
  bcc: [],
  date: null,
  body: { type: "html", html },
  inlineImages: [],
  attachments: [],
  certified: null,
});

const textEmail = (): ParsedEmail => ({
  ...htmlEmail(""),
  body: { type: "text", text: "Message body" },
});

const expectCanonicalDocument = (html: string): void => {
  const $ = load(html, { scriptingEnabled: false });
  expect(
    $("head")
      .children()
      .first()
      .is("meta[http-equiv='Content-Security-Policy']"),
  ).toBe(true);
  expect($.html()).not.toContain(REMOTE_URL);
  $("*").each((_, element) => {
    if (!isTag(element)) {
      return;
    }
    for (const value of Object.values(element.attribs)) {
      expect(value).not.toContain(REMOTE_URL);
    }
  });
};

describe("email preview elements", () => {
  test.each(PARSER_DIVERGENT_ELEMENTS)(
    "renders %s content within the preview document policy",
    (element) => {
      const attributes =
        element === "iframe" ? ` srcdoc='<img src="${REMOTE_URL}">'` : "";
      const source = `<html><head><${element}${attributes}><img src="${REMOTE_URL}"><style>@import url(${REMOTE_URL})</style></${element}></head><body><p>Message body</p></body></html>`;
      const parsed = htmlEmail(source);

      expectCanonicalDocument(renderEmailHtml(parsed));
      expectCanonicalDocument(renderEmailBodyHtml(parsed));
    },
  );

  test("keeps preview markup consistent between parsing and output", () => {
    const parsed = htmlEmail(NOSCRIPT_BODY);

    for (const rendered of [
      renderEmailHtml(parsed),
      renderEmailBodyHtml(parsed),
    ]) {
      const $ = load(rendered, { scriptingEnabled: false });
      expect($("a[href^='https://preview-resource.invalid/']")).toHaveLength(0);
      expect(rendered).not.toContain("https://preview-resource.invalid/");
    }

    const $ = load(NOSCRIPT_BODY, EMAIL_PREVIEW_DOM_OPTIONS);
    expect(serializeEmailPreviewMarkup($)).toContain("&lt;a href=");
    expect(Object.isFrozen(EMAIL_PREVIEW_DOM_OPTIONS)).toBe(true);
  });

  // The preview runs no scripts, so it renders what `noscript` holds.
  test("content for readers without scripts is parsed as elements, so it can be cleaned", () => {
    const $ = loadEmailDocument(
      `<body><noscript><a href="${REMOTE_URL}">Open</a></noscript></body>`,
    );

    expect($("noscript a").attr("href")).toBe(REMOTE_URL);
  });

  test("the finished preview leaves out what a message holds for readers without scripts, and keeps the rest", () => {
    const parsed = htmlEmail(
      `<body><p>Faktura je v příloze.</p><noscript><p>Fakturu <a href="${REMOTE_URL}">otevřete zde</a>.</p>&lt;a href="${REMOTE_URL}"&gt;opis&lt;/a&gt;</noscript></body>`,
    );

    for (const rendered of [
      renderEmailHtml(parsed),
      renderEmailBodyHtml(parsed),
    ]) {
      expect(rendered).toContain("Faktura je v příloze.");
      expect(rendered).not.toContain("noscript");
      expect(rendered).not.toContain("otevřete zde");
      expect(rendered).not.toContain(REMOTE_URL);
    }
  });

  test("places the preview document policy first for every render path", () => {
    const renderPaths = [
      renderEmailHtml(htmlEmail("<p>Message body</p>")),
      renderEmailHtml(textEmail()),
      renderEmailBodyHtml(htmlEmail("<p>Message body</p>")),
      renderEmailBodyHtml(textEmail()),
    ];

    for (const rendered of renderPaths) {
      expectCanonicalDocument(rendered);
    }
  });
});
