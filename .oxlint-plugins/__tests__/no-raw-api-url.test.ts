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
  ).toEqual([2, 3, 5, 8]);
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

// Sampled from the shapes a media source takes besides JSX: a created element
// and a `{ type: "url" }` source handed to useMediaSource.
test("rejects an API URL in created media elements and URL media sources", async () => {
  expect(
    await lintSingleRule(
      "no-api-media-url",
      `const a = createElement("img", { alt: "", src: apiUrl("/exports/chart") });
const b = React.createElement("video", { poster: toBrowserApiUrl(link), src: clip });
const stored = apiFileUrl({ type: "user_file", fileId, rendition: "content" });
const c = useMediaSource({ type: "url", url: stored }, EAGER_MEDIA_LOADING);
const d = createElement("source", { srcSet: \`\${apiUrl("/exports/chart")} 2x\` });`,
      MEDIA_RULE,
    ),
  ).toEqual([1, 2, 4, 5]);
});

test("accepts created elements and URL media sources that are not API URLs", async () => {
  expect(
    await lintSingleRule(
      "no-api-media-url",
      `const a = createElement("img", { alt: "", src: objectUrl });
const b = createElement("a", { href: apiUrl("/exports/chart") });
const c = useMediaSource({ type: "url", url: draft.src }, EAGER_MEDIA_LOADING);
const d = { type: "link", url: apiUrl("/exports/chart") };`,
      MEDIA_RULE,
    ),
  ).toEqual([]);
});

test("follows a same-file function declaration into what it returns", async () => {
  expect(
    await lintSingleRule(
      "no-api-media-url",
      `function thumbnailOf(id: string) { return apiUrl(\`/exports/\${id}/chart\`); }
const a = <img alt="" src={thumbnailOf(id)} />;
function previewOf(id: string) {
  const link = () => apiUrl(\`/exports/\${id}\`);
  return objectUrls.get(id) ?? link.name;
}
const b = <img alt="" src={previewOf(id)} />;`,
      MEDIA_RULE,
    ),
  ).toEqual([2]);
});

test("checks every srcset candidate, and only the start of each", async () => {
  expect(
    await lintSingleRule(
      "no-api-media-url",
      `const a = <img alt="" srcSet={\`/cdn/a.png 1x, \${apiUrl("/exports/chart")} 2x\`} />;
const b = <source srcSet="/cdn/a.png 1x, /v1/exports/b.png 2x" />;
const c = <img alt="" srcSet={\`\${objectUrl} 1x, /cdn/api/b.png 2x\`} />;
const d = <img alt="" srcSet="/cdn/a.png 1x, https://cdn.example.test/v1/b.png 2x" />;
const e = <img alt="" src="/cdn/a.png?pick=1,/api/x" />;`,
      MEDIA_RULE,
    ),
  ).toEqual([1, 2]);
});

test("rejects a source led by an API origin, not by another service's", async () => {
  expect(
    await lintSingleRule(
      "no-api-media-url",
      `const a = <img alt="" src={\`\${externalApiOrigin()}/v1/exports/chart\`} />;
const b = <img alt="" src={\`\${env.VITE_API_URL}/v1/exports/chart\`} />;
const c = <img alt="" src={\`\${DESKTOP_BRIDGE_URL}/v1/frame.png\`} />;
const d = <img alt="" src={\`\${cdnOrigin}/v1/logo.svg\`} />;`,
      MEDIA_RULE,
    ),
  ).toEqual([1, 2]);
});

test("rejects a URL resolved against an API origin", async () => {
  expect(
    await lintSingleRule(
      "no-api-media-url",
      `const a = <img alt="" src={new URL("v1/exports/chart", externalApiOrigin()).href} />;
image.src = new URL("v1/exports/chart", browserApiBaseUrl()).toString();
const b = <img alt="" src={new URL("logo.svg", import.meta.url).href} />;`,
      MEDIA_RULE,
    ),
  ).toEqual([1, 2]);
});

test("resolves the path builder and its path through bindings", async () => {
  expect(
    await lintSingleRule(
      "no-api-media-url",
      `import * as api from "@/lib/api-url";
import { apiUrl as u } from "@/lib/api-url";
import { apiUrl as other } from "@/lib/other-service";
const a = api.apiUrl(\`/user-files/\${fileId}/content\`);
const b = u(\`/user-files/\${fileId}/thumbnail\`);
const path = \`/files/\${workspaceId}/thumbnail/\${fieldId}\`;
const c = apiUrl(path);
const d = u("/exports/chart");
const listing = "/user-files/list";
const e = apiUrl(listing);
const f = other(\`/user-files/\${fileId}/content\`);`,
      {
        plugin: "no-raw-api-url",
        sourcePath: "apps/web/src/lib/user-files.ts",
      },
    ),
  ).toEqual([4, 5, 7]);
});

test("reads only the value a source takes from an object or a conditional", async () => {
  expect(
    await lintSingleRule(
      "no-api-media-url",
      `const item = { href: apiFileUrl(file), previewUrl: blobUrl };
const a = <img alt="" src={item.previewUrl} />;
const src = path.startsWith("/api") ? objectUrl : placeholderUrl;
const b = <img alt="" src={src} />;
const blob = await toBlobUrl(apiUrl("/exports/chart"));
const c = <img alt="" src={blob} />;
const listed = { href: blobUrl, previewUrl: apiFileUrl(file) };
const d = <img alt="" src={listed.previewUrl} />;
const base = { src: apiUrl("/exports/chart") };
const spread = { ...base, alt: "" };
const e = <img alt="" src={spread.src} />;
const chosen = ready ? apiUrl("/exports/chart") : placeholderUrl;
const f = <img alt="" src={chosen} />;
const g = <img alt="" src={cached ?? apiUrl("/exports/chart")} />;`,
      MEDIA_RULE,
    ),
  ).toEqual([8, 11, 13, 14]);
});

test("reads a URL source object as a media source only where it is one", async () => {
  expect(
    await lintSingleRule(
      "no-api-media-url",
      `const a: MediaSource = { type: "url", url: apiUrl("/exports/chart") };
const b = <Card thumbnail={ready ? { type: "url", url: apiUrl("/exports/chart") } : undefined} />;
const held = { type: "url", url: apiUrl("/exports/chart") };
const c = useMediaSource(held, EAGER_MEDIA_LOADING);
const sourceOf = (): MediaSource | null => ({ type: "url", url: apiUrl("/exports/chart") });
const part = { type: "url", url: apiUrl("/exports/chart") };
messages.push(part);
const d = <img alt="" src={objectUrl} data-part={{ type: "url", url: apiUrl("/exports/chart") }} />;`,
      MEDIA_RULE,
    ),
  ).toEqual([1, 2, 3, 5]);
});
