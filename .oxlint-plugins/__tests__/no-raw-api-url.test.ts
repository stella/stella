import { expect, test } from "bun:test";

import { lintSingleRule } from "./lint-single-rule.ts";

test("rejects raw relative API prefixes at all three transport constructors", async () => {
  expect(
    await lintSingleRule(
      "no-raw-api-url",
      `fetch("/api/entities");
new Request("/v1/entities");
new URL(\`/api/\${id}\`, origin);
fetch(\`\${env.VITE_API_URL}/v1/entities\`);`,
    ),
  ).toEqual([1, 2, 3, 4]);
});

test("recognizes bare version and API prefix boundaries", async () => {
  expect(
    await lintSingleRule(
      "no-raw-api-url",
      'fetch("/api");\nnew URL("/v1", origin);',
    ),
  ).toEqual([1, 2]);
});

test("accepts canonical APIs and explicit other-service URLs", async () => {
  expect(
    await lintSingleRule(
      "no-raw-api-url",
      `fetch(apiUrl("/entities"));
new Request(externalApiUrl("/entities"));
fetch(\`\${DESKTOP_BRIDGE_URL}/v1/entities\`);`,
    ),
  ).toEqual([]);
});

test("does not confuse longer path segments or nontransport text with API URLs", async () => {
  expect(
    await lintSingleRule(
      "no-raw-api-url",
      'fetch("/apiculture");\nnew URL("/v10/items", origin);\nconst documentation = "/api/entities";\nclient.fetch("/api/entities");',
    ),
  ).toEqual([]);
});

const MEDIA_RULE = { plugin: "no-raw-api-url", sourcePath: "media.tsx" };

test("rejects an API URL as a media element's own source, however it is reached", async () => {
  expect(
    await lintSingleRule(
      "no-api-media-url",
      `const a = <img alt="" src={apiUrl(\`/exports/\${id}/chart\`)} />;
const b = <video poster={toBrowserApiUrl(link)} src={media.src} />;
const portrait = browserApiRootUrl("/case/judges/j/portrait");
const c = <img alt="" src={portrait} />;
const thumbnailOf = (field) => apiFileUrl({ type: "matter_file_thumbnail", workspaceId, fieldId: field });
const d = <img alt="" src={thumbnailOf(field)} srcSet={\`\${thumbnailOf(field)} 2x\`} />;
const e = <source src="/v1/audio/clip" />;
image.src = apiUrl("/exports/chart");
const f = <image href={api.apiUrl("/chart")} />;`,
      MEDIA_RULE,
    ),
  ).toEqual([1, 2, 4, 6, 6, 7, 8, 9]);
});

test("accepts a media element whose source is not an API URL", async () => {
  expect(
    await lintSingleRule(
      "no-api-media-url",
      `const view = useMediaSource(source, EAGER_MEDIA_LOADING);
const a = view.status === "ready" ? <img alt="" onError={view.onError} src={view.src} /> : null;
const b = <img alt="" src={objectUrl} />;
const c = <a href={apiUrl("/exports/e/download")}>open</a>;
const d = <Avatar src={apiUrl("/avatars/me")} />;
const e = <img alt="" src="https://cdn.example.test/v1/logo.svg" />;
const link = { src: apiUrl("/exports/chart") };`,
      MEDIA_RULE,
    ),
  ).toEqual([]);
});

// Sampled from the sources this rule was written for: the chat file URL
// helpers and the matter thumbnail builder each built an element's source.
test("rejects API file URLs built outside their owner", async () => {
  expect(
    await lintSingleRule(
      "no-api-media-url",
      `export const userFileContentUrl = (fileId: string): string =>
  apiUrl(\`/user-files/\${fileId}/content\`);
const thumbnail = apiUrl(\`/user-files/\${fileId}/thumbnail\`);
const matterFileThumbnailUrl = (workspaceId: string, fieldId: string) =>
  apiUrl(
    \`/files/\${encodeURIComponent(workspaceId)}/thumbnail/\${encodeURIComponent(fieldId)}\`,
  );
const viaRoot = browserApiRootUrl(\`/v1/user-files/\${fileId}/content\`);
const print = apiUrl(\`/files/\${workspaceId}/print-pdf/\${fieldId}\`);
const listing = apiUrl(\`/user-files/\${fileId}/contents-index\`);`,
      {
        plugin: "no-raw-api-url",
        sourcePath: "apps/web/src/lib/user-files.ts",
      },
    ),
  ).toEqual([2, 3, 5]);
});

test("lets the owner build API file URLs", async () => {
  expect(
    await lintSingleRule(
      "no-api-media-url",
      `const content = apiUrl(\`/user-files/\${fileId}/content\`);
const thumbnail = apiUrl(\`/files/\${workspaceId}/thumbnail/\${fieldId}\`);`,
      {
        plugin: "no-raw-api-url",
        sourcePath: "apps/web/src/lib/files/api-file-source.ts",
      },
    ),
  ).toEqual([]);
});
