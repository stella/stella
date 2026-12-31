import { expect, test } from "bun:test";

import { lintSingleRule } from "./lint-single-rule.ts";

test("requires a visual for visible names and options even after mapping to label", async () => {
  expect(
    await lintSingleRule(
      "require-identity-visual",
      [
        "const a=<span>{file.name}</span>;",
        "const b=<span>{row.user.name}</span>;",
        "const c=<ComboboxItem>{item.label}</ComboboxItem>;",
        "const d=<ComboboxItem><UserIdentity name={user.name} image={user.image}/></ComboboxItem>;",
        "const e=<ComboboxItem><EntityOptionLabel {...item}/></ComboboxItem>;",
        "const f=<div><DocumentIcon mimeType={file.mimeType}/><span>{file.name}</span></div>;",
        "const g=<span><DocumentIcon/>{user.name}</span>;",
        "const h=<div><UserIdentityAvatar/>{open && <><span>{user.name ? <><b>{user.name}</b></> : null}</span></>}</div>;",
      ].join("\n"),
      { sourcePath: "apps/web/src/components/picker.tsx" },
    ),
  ).toEqual([1, 2, 3, 7]);
});
test("a named scalar picker still cannot print a raw account name", async () => {
  expect(
    await lintSingleRule(
      "require-identity-visual",
      "const a=<ComboboxItem>{item.label}</ComboboxItem>;\nconst b=<span>{member.name}</span>;",
      { sourcePath: "apps/web/src/components/language-combobox.tsx" },
    ),
  ).toEqual([2]);
});

test("recognizes file icons in standalone fragment rows", async () => {
  expect(
    await lintSingleRule(
      "require-identity-visual",
      [
        "const created=<><DocumentThumbnail/><div><TruncatedText>{output.fileName}</TruncatedText></div></>;",
        "const attached=<><FileGlyph file={file}/><TruncatedText>{file.name}</TruncatedText></>;",
      ].join("\n"),
      { sourcePath: "apps/web/src/components/chat/files.tsx" },
    ),
  ).toEqual([]);
});
