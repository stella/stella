import { expect, test } from "bun:test";

import { lintSingleRule } from "./lint-single-rule";

const lint = async (source: string) =>
  await lintSingleRule("mobile-load-failure-needs-retry", source, {
    cwd: "scratch",
    sourcePath: "apps/mobile/src/components/entity-detail-sheet.tsx",
  });

test.each([
  'export const A = ({ t }) => <Text>{t("loadFailed")}</Text>;',
  'export const A = ({ t }) => <><Header /><Text>{t("tasks.loadOneFailed")}</Text></>;',
])("reports a failed load with nothing to press: %s", async (source) => {
  expect(await lint(source)).toEqual([1]);
});

test.each([
  'export const A = ({ t, go }) => <LoadFailedCard onRetry={go} title={t("loadFailed")} />;',
  'export const A = ({ t, go }) => <View><Text>{t("loadFailed")}</Text><Button onPress={go} /></View>;',
  'export const A = ({ t, retryButton }) => <View><Text>{t("loadMoreFailed")}</Text>{retryButton()}</View>;',
  'export const warn = (t) => Alert.alert(t("threadLoadFailed"));',
  'export const A = ({ t }) => <Text>{t("saveFailed")}</Text>;',
  'export const A = ({ t }) => <Text>{t("uploadFailed")}</Text>;',
])("accepts a way on, and other messages: %s", async (source) => {
  expect(await lint(source)).toEqual([]);
});
