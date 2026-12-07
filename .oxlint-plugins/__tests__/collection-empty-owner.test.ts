import { expect, test } from "bun:test";

import { lintSingleRule } from "./lint-single-rule.ts";

const RULE = "collection-empty-owner";
const PAGE = "apps/web/src/routes/_protected.contacts/-contacts.page.tsx";

test("rejects a first-use screen a search miss could reach", async () => {
  const source = [
    "const A = ({ empty, query }) =>",
    '  empty && query === "" ? (',
    '    <EmptyScreen title={t("contacts.emptyTitle")} />',
    "  ) : null;",
  ].join("\n");
  expect(await lintSingleRule(RULE, source, { sourcePath: PAGE })).toEqual([3]);
});

test("accepts the first-use screen as the owner's noRecords, however nested", async () => {
  const source = [
    "const A = ({ canCreate, search }) => (",
    "  <CollectionEmpty",
    '    layout="page"',
    "    search={search}",
    "    filters={null}",
    "    noRecords={",
    '      canCreate ? <EmptyScreen title={t("contacts.emptyTitle")} /> : "None"',
    "    }",
    "  />",
    ");",
  ].join("\n");
  expect(await lintSingleRule(RULE, source, { sourcePath: PAGE })).toEqual([]);
});

test("rejects the first-use screen in another element's noRecords", async () => {
  const source = [
    "const A = () => (",
    '  <Other noRecords={<EmptyScreen title={t("contacts.emptyTitle")} />} />',
    ");",
  ].join("\n");
  expect(await lintSingleRule(RULE, source, { sourcePath: PAGE })).toEqual([2]);
});

test("rejects a hand-built Clear search action, with any translator", async () => {
  const source = [
    "const A = ({ clear }) => (",
    "  <ListEmpty>",
    '    <span>{t("common.noResults")}</span>',
    '    <Button onClick={clear}>{t("common.clearSearch")}</Button>',
    '    <Button onClick={clear}>{tCommon("clearSearch")}</Button>',
    "  </ListEmpty>",
    ");",
  ].join("\n");
  expect(await lintSingleRule(RULE, source, { sourcePath: PAGE })).toEqual([
    4, 5,
  ]);
});

test("accepts the search field's own clear label", async () => {
  const source = [
    "const A = ({ value }) => (",
    "  <SearchField",
    '    clearLabel={t("common.clearSearch")}',
    '    aria-label={t("common.search")}',
    "    value={value}",
    "  />",
    ");",
  ].join("\n");
  expect(await lintSingleRule(RULE, source, { sourcePath: PAGE })).toEqual([]);
});

test("the owner, tests and the reasoned unnarrowed screens may render it", async () => {
  const source = [
    "const A = ({ clear }) => (",
    "  <>",
    '    <EmptyScreen title={t("workspaces.emptyDocuments.title")} />',
    '    <Button onClick={clear}>{t("common.clearSearch")}</Button>',
    "  </>",
    ");",
  ].join("\n");
  const results = await Promise.all(
    [
      "apps/web/src/components/collection-empty.tsx",
      "apps/web/src/routes/_protected.contacts/contacts.dom.test.tsx",
    ].map(
      async (sourcePath) =>
        await lintSingleRule(RULE, source, { cwd: "scratch", sourcePath }),
    ),
  );
  expect(results).toEqual([[], []]);
  expect(
    await lintSingleRule(RULE, source, {
      cwd: "scratch",
      sourcePath:
        "apps/web/src/routes/_protected.workspaces/$workspaceId/-components/overview-view.tsx",
    }),
  ).toEqual([4]);
});

test("rejects empty states a search field in the same file can reach", async () => {
  const source = [
    "const A = ({ query, rows }) => (",
    "  <>",
    "    {rows.length === 0 ? <ListEmpty>{query}</ListEmpty> : null}",
    '    <p>{query ? t("inspector.mailbox.noMatches", { query }) : null}</p>',
    '    <CollectionEmpty layout="list" noRecords="None" search={null} filters={null} />',
    '    <SearchField clearLabel={t("common.clearSearch")} value={query} />',
    "  </>",
    ");",
  ].join("\n");
  expect(await lintSingleRule(RULE, source, { sourcePath: PAGE })).toEqual([
    3, 4, 5,
  ]);
  const withSearchInput = source.replace(
    '<SearchField clearLabel={t("common.clearSearch")} value={query} />',
    '<Input type="search" value={query} />',
  );
  expect(
    await lintSingleRule(RULE, withSearchInput, { sourcePath: PAGE }),
  ).toEqual([3, 4, 5]);
});

test("a searchable list's load-more and retry rows are rows, not empty states", async () => {
  const source = [
    "const A = ({ failure, loadMore, query, rows }) => (",
    "  <List>",
    "    {rows}",
    "    <ListItem>",
    '      <Button onClick={loadMore}>{t("common.loadMore")}</Button>',
    "    </ListItem>",
    "    <ListItem>{failure}</ListItem>",
    '    <SearchField clearLabel={t("common.clearSearch")} value={query} />',
    "  </List>",
    ");",
  ].join("\n");
  expect(await lintSingleRule(RULE, source, { sourcePath: PAGE })).toEqual([]);
  // The same load-more shaped as an empty row is still one a search reaches.
  const asEmptyRow = source
    .replace("    <ListItem>\n", "    <ListEmpty>\n")
    .replace("    </ListItem>\n", "    </ListEmpty>\n");
  expect(await lintSingleRule(RULE, asEmptyRow, { sourcePath: PAGE })).toEqual([
    4,
  ]);
});

test("a miss beside fallback rows goes through the owner's miss note", async () => {
  const source = [
    "const A = ({ query }) => (",
    "  <>",
    '    <SearchField clearLabel={t("common.clearSearch")} value={query} />',
    "    <CollectionMissNote",
    "      query={query}",
    '      line={(missed) => t("sso.picker.noMatch", { query: missed })}',
    "    />",
    '    <p>{t("sso.picker.noMatch", { query })}</p>',
    "  </>",
    ");",
  ].join("\n");
  expect(await lintSingleRule(RULE, source, { sourcePath: PAGE })).toEqual([8]);
});

test("the same rows are fine where no search field can empty them", async () => {
  const source = [
    "const A = ({ query, rows }) => (",
    "  <>",
    "    {rows.length === 0 ? <ListEmpty>{query}</ListEmpty> : null}",
    '    <p>{t("inspector.mailbox.noMatches", { query })}</p>',
    '    <CollectionEmpty layout="list" noRecords="None" search={null} filters={null} />',
    '    <Input type="text" value={query} />',
    "  </>",
    ");",
  ].join("\n");
  expect(await lintSingleRule(RULE, source, { sourcePath: PAGE })).toEqual([]);
});

test("miss copy that is not shown as an empty state's text passes", async () => {
  const source = [
    'const label = () => t("common.noResults");',
    "const A = ({ query, clear }) => (",
    "  <>",
    '    <SearchField clearLabel={t("common.clearSearch")} value={query} />',
    '    <Button disabledReason={t("workspaces.filters.noMatches")} onClick={clear} />',
    '    <ComboboxEmpty>{t("common.noResults")}</ComboboxEmpty>',
    "    <CollectionEmpty",
    '      layout="list"',
    '      noRecords={t("common.noResults")}',
    "      search={{ query, onClear: clear }}",
    "      filters={null}",
    "    />",
    "  </>",
    ");",
  ].join("\n");
  expect(await lintSingleRule(RULE, source, { sourcePath: PAGE })).toEqual([]);
});

test("a named first-use screen may wrap EmptyScreen, and renders only as noRecords", async () => {
  const source = [
    "const UploadFirstUseScreen = () => {",
    "  const upload = useUpload();",
    "  return <EmptyScreen title={upload.title} />;",
    "};",
    'const Wrapper = () => <EmptyScreen title="x" />;',
    "const A = () => (",
    "  <>",
    "    <UploadFirstUseScreen />",
    "    <CollectionEmpty",
    '      layout="page"',
    "      noRecords={<UploadFirstUseScreen />}",
    "      search={null}",
    "      filters={null}",
    "    />",
    "  </>",
    ");",
  ].join("\n");
  expect(await lintSingleRule(RULE, source, { sourcePath: PAGE })).toEqual([
    5, 8,
  ]);
});
