import { QueryClient } from "@tanstack/react-query";
import { expect, test } from "bun:test";

import type { StyleSetPreviewSource } from "@/features/style-sets/style-set-queries";
import { styleSetPreviewOptions } from "@/features/style-sets/style-set-queries";
import { MEMBER_SESSION } from "@/lib/account/auth-session.test-fixtures";
import { sessionOptions } from "@/lib/auth-query-options";
import { resourceMutation } from "@/lib/workspace-realtime";

type PreviewOptions = Parameters<typeof styleSetPreviewOptions>[0];

const block = {
  fontFamily: "Cambria",
  fontSizePt: 11,
  bold: false,
  alignment: "left",
  spaceBeforePt: 0,
  spaceAfterPt: 0,
} as const;
const level = {
  ...block,
  numberingFormat: "decimal",
  indentLeftPt: 0,
  hangingPt: 0,
} as const;
const settings: PreviewOptions["settings"] = {
  body: {
    fontFamily: "Cambria",
    fontSizePt: 11,
    alignment: "left",
    lineSpacing: "single",
    spaceAfterPt: 0,
  },
  title: block,
  level1: level,
  level2: level,
  level3: level,
  numbering: { enabled: true },
  page: {
    paperSize: "a4",
    orientation: "portrait",
    marginTopPt: 72,
    marginBottomPt: 72,
    marginLeftPt: 72,
    marginRightPt: 72,
  },
};

const content: PreviewOptions["content"] = {
  title: "Text",
  introduction: "Text",
  investmentHeading: "Text",
  investmentBody: "Text",
  equityFinancingHeading: "Text",
  equityFinancingBody: "Text",
  conversionPriceHeading: "Text",
  conversionPriceBody: "Text",
  shareClassHeading: "Text",
  shareClassBody: "Text",
  liquidityEventHeading: "Text",
  liquidityEventBody: "Text",
  companyRepresentationsHeading: "Text",
  companyRepresentationsBody: "Text",
  generalHeading: "Text",
  generalBody: "Text",
};

test("a style set save makes only the saved style's preview stale", async () => {
  const client = new QueryClient();
  client.setQueryData(sessionOptions.queryKey, MEMBER_SESSION);
  const cachePreview = (source: StyleSetPreviewSource) => {
    const { queryKey, meta } = styleSetPreviewOptions({
      organizationId: MEMBER_SESSION.session.activeOrganizationId,
      source,
      settings,
      content,
    });
    return client.getQueryCache().build(client, { queryKey, meta });
  };
  const builtIn = cachePreview({ type: "stella" });
  const saved = cachePreview({ type: "saved", styleSetId: "style_1" });
  const save = resourceMutation({
    mutation: "importStyleSet",
    queryClient: client,
    scope: { type: "organization" },
    mutationFn: async () => await Promise.resolve(null),
  });
  await save();
  expect(saved.state.isInvalidated).toBe(true);
  expect(builtIn.state.isInvalidated).toBe(false);
  client.clear();
});
