import { renderToStaticMarkup } from "react-dom/server";

import { describe, expect, test } from "bun:test";

import { EntryName } from "@/routes/_protected.workspaces/$workspaceId/-components/filesystem/entry-name";

const TRUNCATED = 'data-slot="truncated-text"';
const MIDDLE = 'data-slot="middle-truncate"';

/** With an extension, without one, and with a dot that is none. */
const NAMES = [
  "Smlouva o dílo - revize klienta.docx",
  "Smlouva o dílo - revize klienta",
  "Příloha č. 2 k verzi 1.4 smlouvy",
  "عقد الخدمات النهائي - مراجعة العميل.docx",
];

describe("EntryName", () => {
  test.each(NAMES)("wraps %s at file separators only", (name) => {
    const folder = renderToStaticMarkup(
      <EntryName kind="folder" name={name} />,
    );
    expect(folder).toContain(TRUNCATED);
    expect(folder).not.toContain(MIDDLE);

    const file = renderToStaticMarkup(
      <EntryName kind="document" name={name} />,
    );
    expect(file).toContain(TRUNCATED);
    expect(file).toContain(`title="${name}"`);
    expect(file).toContain("line-clamp-2");
    expect(file).toContain("<wbr");
    expect(file.replaceAll(/<[^>]+>/gu, "")).toContain(name);
    expect(folder).not.toContain("<wbr");
  });
});
