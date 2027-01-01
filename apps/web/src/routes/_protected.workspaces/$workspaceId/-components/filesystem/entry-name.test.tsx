import { renderToStaticMarkup } from "react-dom/server";

import { describe, expect, test } from "bun:test";

import { EntryName } from "@/routes/_protected.workspaces/$workspaceId/-components/filesystem/entry-name";

const KEEPS_START = 'data-slot="truncated-text"';
const KEEPS_END = 'data-slot="middle-truncate"';

/** With an extension, without one, and with a dot that is none. */
const NAMES = [
  "Smlouva o dílo - revize klienta.docx",
  "Smlouva o dílo - revize klienta",
  "Příloha č. 2 k verzi 1.4 smlouvy",
  "عقد الخدمات النهائي - مراجعة العميل.docx",
];

describe("EntryName", () => {
  test.each(NAMES)("cuts %s by the entry's kind", (name) => {
    const folder = renderToStaticMarkup(
      <EntryName fit="line" kind="folder" name={name} />,
    );
    expect(folder).toContain(KEEPS_START);
    expect(folder).not.toContain(KEEPS_END);

    const file = renderToStaticMarkup(
      <EntryName fit="line" kind="document" name={name} />,
    );
    expect(file).toContain(KEEPS_END);
    expect(file).not.toContain(KEEPS_START);
  });

  test.each(NAMES)("gives %s a second line in a narrow list", (name) => {
    const wrapped = renderToStaticMarkup(
      <EntryName fit="wrapped" kind="document" name={name} />,
    );
    expect(wrapped).toContain("line-clamp-2");
    expect(wrapped).not.toContain(KEEPS_END);
    expect(wrapped.replaceAll(/<[^>]+>/gu, "")).toBe(name);

    const full = renderToStaticMarkup(
      <EntryName fit="full" kind="document" name={name} />,
    );
    expect(full).not.toMatch(/line-clamp|truncate/u);
    expect(full.replaceAll(/<[^>]+>/gu, "")).toBe(name);
  });
});
