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
      <EntryName kind="folder" name={name} />,
    );
    expect(folder).toContain(KEEPS_START);
    expect(folder).not.toContain(KEEPS_END);

    const file = renderToStaticMarkup(
      <EntryName kind="document" name={name} />,
    );
    expect(file).toContain(KEEPS_END);
    expect(file).not.toContain(KEEPS_START);
  });
});
