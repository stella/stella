import { expect, test } from "bun:test";

import { lintSingleRule } from "./lint-single-rule.ts";

const lint = async (source: string, sourcePath = "source.tsx") =>
  lintSingleRule("no-persisted-name-placeholders", source, { sourcePath });

test.each([
  'api.tasks({ workspaceId }).put({ name: t("tasks.untitled") });',
  'openTask({ label: entity.name || t("tasks.untitled") });',
  "const key = `tasks.untitled`; save({ name: translate(key) });",
  'const taskText = useTranslations("tasks"); save({ name: taskText("untitled") });',
  'const taskText = useTranslations("tasks"); taskText.rich("untitled");',
  'createEntities.mutate({ name: t("workspaces.newFolder"), kind: "folder" });',
  'const name = t("common.newMatter"); createWorkspace.mutateAsync({ name });',
  'let name = ""; name = t("common.newMatter"); createWorkspace.mutateAsync({ name });',
  'draft.name = t("workspaces.views.newView"); createView.mutate(draft);',
  'draft["initialName"] = t("styleSets.untitledDocument");',
  '<NewDocument initialName={t("styleSets.untitledDocument")} />;',
  'createView.mutate({ name: t("workspaces.views.layouts.table") });',
])("reports a placeholder outside its display owner: %s", async (source) => {
  expect(await lint(source)).toEqual([1]);
});

test.each([
  'api.tasks({ workspaceId }).put({ name: "" });',
  "updateTask({ name: input.trim() });",
  "name = input.trim(); draft.name = name;",
  "<TaskName name={entity.name} />;",
  '<Input placeholder={t("workspaces.newFolder")} />;',
  '<Dialog title={t("workspaces.newFolder")} />;',
  'showDialog({ title: t("common.newMatter") });',
  'createView.mutate({ name: t("workspaces.views.layouts.avt") });',
  'const t = useTranslations("chat"); t("untitled");',
  'const t = useTranslations("tasks"); function chat() { const t = useTranslations("chat"); return t("untitled"); }',
  'const t = useTranslations(); <Button>{t("common.newMatter")}</Button>;',
])("allows raw names and visible labels: %s", async (source) => {
  expect(await lint(source)).toEqual([]);
});

test("the task display owner can translate its label but cannot write it as a name", async () => {
  const path = "packages/ui/src/components/task-name.shared.ts";
  expect(await lint('const label = t("tasks.untitled");', path)).toEqual([]);
  expect(await lint('save({ name: t("tasks.untitled") });', path)).toEqual([1]);
});

test("keeps the existing folder archive path default at its owner", async () => {
  const path =
    "apps/web/src/routes/_protected.workspaces/$workspaceId/-components/row-actions.tsx";
  expect(
    await lint(
      'createFolder.mutate({ name: t("workspaces.newFolder") });',
      path,
    ),
  ).toEqual([]);
});
