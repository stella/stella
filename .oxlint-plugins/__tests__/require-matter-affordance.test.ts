import { expect, test } from "bun:test";

import { runSingleRule } from "./lint-single-rule.ts";

const cases = [
  {
    title: "reports ambiguous raw matter link",
    source: 'const view = <Link to="/workspaces/$workspaceId" />;',
    lines: [1],
    sourcePath: "source.tsx",
  },
  {
    title: "reports a bare matter link even with a listing menu",
    source:
      'const view = <MatterContextMenu><Link to="/workspaces/$workspaceId">{matter.name}</Link></MatterContextMenu>;',
    lines: [1],
    sourcePath: "source.tsx",
  },
  {
    title: "reports a template literal matter link",
    source: "const view = <Link to={`/workspaces/$workspaceId`} />;",
    lines: [1],
    sourcePath: "source.tsx",
  },
  {
    title: "allows the canonical reference",
    source: "const view = <MatterRef matter={matter} />;",
    lines: [],
    sourcePath: "source.tsx",
  },
  {
    title:
      "allows the link implementation only at the canonical reference path",
    source: 'const view = <Link to="/workspaces/$workspaceId" />;',
    lines: [],
    sourcePath: "apps/web/src/components/matter-ref.tsx",
  },
  {
    title: "reports a raw matter link in another file with the same name",
    source: 'const view = <Link to="/workspaces/$workspaceId" />;',
    lines: [1],
    sourcePath: "another/matter-ref.tsx",
  },
  {
    title: "allows the existing custom listing under its context menu",
    source:
      'const view = <MatterContextMenu><Link to="/workspaces/$workspaceId" /></MatterContextMenu>;',
    lines: [],
    sourcePath:
      "apps/web/src/routes/_protected.chat/-components/chat-index.page.tsx",
  },
  {
    title:
      "allows the chat matter picker's pointer-only new-tab link beside its row",
    source:
      'const view = <Link aria-hidden tabIndex={-1} target="_blank" to="/workspaces/$workspaceId" />;',
    lines: [],
    sourcePath: "apps/web/src/components/chat/chat-matter-picker.tsx",
  },
  {
    title: "reports a picker new-tab link that is still a tab stop",
    source:
      'const view = <Link aria-hidden target="_blank" to="/workspaces/$workspaceId" />;',
    lines: [1],
    sourcePath: "apps/web/src/components/chat/chat-matter-picker.tsx",
  },
  {
    title: "reports the same pointer-only link outside the picker",
    source:
      'const view = <Link aria-hidden tabIndex={-1} target="_blank" to="/workspaces/$workspaceId" />;',
    lines: [1],
    sourcePath: "apps/web/src/components/matters/matter-row.tsx",
  },
  {
    title: "reports a bare name link in the chat matter picker",
    source:
      'const view = <Link to="/workspaces/$workspaceId" target="_blank">{matter.name}</Link>;',
    lines: [1],
    sourcePath: "apps/web/src/components/chat/chat-matter-picker.tsx",
  },
  {
    title: "allows route control flow",
    source: 'const view = <Navigate to="/workspaces/$workspaceId" />;',
    lines: [],
    sourcePath: "source.tsx",
  },
];

test.each(cases)(
  "require-matter-affordance: $title",
  async ({ source, lines, sourcePath }) => {
    expect(
      (await runSingleRule("require-matter-affordance", source, { sourcePath }))
        .lines,
    ).toEqual(lines);
  },
);
