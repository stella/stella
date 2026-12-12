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
// and a `{ type: "url" }` source built by urlMediaSource.
test("rejects an API URL in created media elements and URL media sources", async () => {
  expect(
    await lintSingleRule(
      "no-api-media-url",
      `const a = createElement("img", { alt: "", src: apiUrl("/exports/chart") });
const b = React.createElement("video", { poster: toBrowserApiUrl(link), src: clip });
const stored = apiFileUrl({ type: "user_file", fileId, rendition: "content" });
const c = useMediaSource(urlMediaSource(stored), EAGER_MEDIA_LOADING);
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
const c = useMediaSource(urlMediaSource(draft.src), EAGER_MEDIA_LOADING);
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

test("reads a URL media source from its constructor, not from an object's shape", async () => {
  expect(
    await lintSingleRule(
      "no-api-media-url",
      `import { urlMediaSource } from "@/lib/files/api-file-source";
import { urlMediaSource as other } from "@/lib/feeds/sources";
const a = urlMediaSource(apiUrl("/exports/chart"));
const held = ready ? apiUrl("/exports/chart") : placeholderUrl;
const b = <Card thumbnail={urlMediaSource(held)} />;
const c = <AuditRow item={{ type: "url", url: apiUrl("/exports/chart") }} />;
const d = other(apiUrl("/exports/chart"));
const e = urlMediaSource(objectUrl);`,
      MEDIA_RULE,
    ),
  ).toEqual([3, 5]);
});

test("ignores a tag that is only an inherited object key", async () => {
  expect(
    await lintSingleRule(
      "no-api-media-url",
      `const a = createElement("constructor", null);
const b = createElement("toString", { src: apiUrl("/exports/chart") });
const c = <constructor src={apiUrl("/exports/chart")} />;`,
      MEDIA_RULE,
    ),
  ).toEqual([]);
});

test("rejects an interpolated user file rendition outside the owner", async () => {
  expect(
    await lintSingleRule(
      "no-api-media-url",
      `const a = apiUrl(\`/user-files/\${fileId}/\${file.rendition}\`);
const b = apiUrl(\`/user-files/\${fileId}/metadata\`);`,
      {
        plugin: "no-raw-api-url",
        sourcePath: "apps/web/src/lib/user-files.ts",
      },
    ),
  ).toEqual([1]);
});

test("takes a builder imported from another module as that module's, under any name", async () => {
  expect(
    await lintSingleRule(
      "no-api-media-url",
      `import { apiUrl } from "@/lib/other-service";
import { apiUrl as aliased } from "@/lib/other-service";
const a = <img alt="" src={apiUrl("/exports/chart")} />;
const b = <img alt="" src={aliased("/exports/chart")} />;
const c = apiUrl(\`/user-files/\${fileId}/content\`);`,
      {
        plugin: "no-raw-api-url",
        sourcePath: "apps/web/src/lib/user-files.tsx",
      },
    ),
  ).toEqual([]);
});

test("reads the property a later one does not replace", async () => {
  expect(
    await lintSingleRule(
      "no-api-media-url",
      `const base = { src: apiUrl("/exports/chart") };
const replaced = { ...base, src: cdnUrl };
const a = <img alt="" src={replaced.src} />;
const kept = { src: cdnUrl, ...base };
const b = <img alt="" src={kept.src} />;
const open = { src: apiUrl("/exports/chart"), ...unknownProps };
const c = <img alt="" src={open.src} />;`,
      MEDIA_RULE,
    ),
  ).toEqual([5, 7]);
});

test("splits a srcset where the HTML parser does", async () => {
  expect(
    await lintSingleRule(
      "no-api-media-url",
      `const a = <img alt="" srcSet="/cdn/a.png?pick=1,/api/x 2x" />;
const b = <img alt="" srcSet="/cdn/a.png 1x, /api/x 2x" />;
const c = <img alt="" srcSet="/cdn/a.png 1x,/v1/b.png 2x" />;
const d = <img alt="" srcSet="/cdn/a.png,, /api/x 2x" />;
const e = <img alt="" srcSet={\`/cdn/a.png (max-width: 1px, 2px) 1x, \${cdnUrl} 2x\`} />;`,
      MEDIA_RULE,
    ),
  ).toEqual([2, 3, 4]);
});

test("resolves a URL against an API base only when it takes the base's origin", async () => {
  expect(
    await lintSingleRule(
      "no-api-media-url",
      `const a = <img alt="" src={new URL("https://cdn.example.test/image.png", externalApiOrigin()).href} />;
const b = <img alt="" src={new URL("//cdn.example.test/image.png", externalApiOrigin()).href} />;
const c = <img alt="" src={new URL("v1/image", externalApiOrigin()).href} />;
const d = <img alt="" src={new URL(path, externalApiOrigin()).href} />;`,
      MEDIA_RULE,
    ),
  ).toEqual([3, 4]);
});

test("checks a media source spread from known props", async () => {
  expect(
    await lintSingleRule(
      "no-api-media-url",
      `const props = { alt: "", src: apiUrl("/exports/chart") };
const a = <img {...props} />;
const b = createElement("img", props);
const c = <img {...props} src={cdnUrl} />;
const d = <img src={cdnUrl} {...props} />;
const e = createElement("img", { ...props, src: cdnUrl });
const f = <img {...unknownProps} />;`,
      MEDIA_RULE,
    ),
  ).toEqual([2, 3, 5]);
});

test("reports a created element's source on the line that sets it, once per node", async () => {
  expect(
    await lintSingleRule(
      "no-api-media-url",
      `const a = createElement("img", {
  alt: "",
  src: apiUrl("/exports/chart"),
});
const props = { src: apiUrl("/exports/clip"), poster: apiUrl("/exports/still") };
const b = createElement("video", props);
const c = createElement("video", {
  ...props,
  controls: true,
});`,
      MEDIA_RULE,
    ),
  ).toEqual([3, 6, 8]);
});

test("reads a source assignment as a request only on what may be an element", async () => {
  expect(
    await lintSingleRule(
      "no-api-media-url",
      `const draft = { src: "" };
draft.src = apiUrl("/exports/chart");
const image = new Image();
image.src = apiUrl("/exports/chart");
element.src = apiUrl("/exports/chart");
const rows = [];
rows.src = apiUrl("/exports/chart");`,
      MEDIA_RULE,
    ),
  ).toEqual([4, 5]);
});

test("reads a path's known interpolations before matching a file rendition", async () => {
  expect(
    await lintSingleRule(
      "no-api-media-url",
      `const index = "contents-index";
const a = apiUrl(\`/user-files/\${fileId}/\${index}\`);
const thumbnail = "thumbnail";
const b = apiUrl(\`/user-files/\${fileId}/\${thumbnail}\`);`,
      {
        plugin: "no-raw-api-url",
        sourcePath: "apps/web/src/lib/user-files.ts",
      },
    ),
  ).toEqual([4]);
});

test("takes a same-file function for itself, whatever its name", async () => {
  expect(
    await lintSingleRule(
      "no-api-media-url",
      `const urlMediaSource = (url) => ({ label: url });
const a = urlMediaSource(apiUrl("/exports/chart"));
function toBrowserApiUrl(url) { return url.trim(); }
const b = <img alt="" src={toBrowserApiUrl(link)} />;`,
      MEDIA_RULE,
    ),
  ).toEqual([]);
  expect(
    await lintSingleRule(
      "no-api-media-url",
      `const a = urlMediaSource(apiUrl("/exports/chart"));
const b = <img alt="" src={toBrowserApiUrl(link)} />;`,
      MEDIA_RULE,
    ),
  ).toEqual([1, 2]);
});

test("reads a string-literal computed key as the property it names", async () => {
  expect(
    await lintSingleRule(
      "no-api-media-url",
      `const a = createElement("img", { src: apiUrl("/exports/chart"), ["src"]: cdnUrl });
const b = createElement("img", { src: cdnUrl, ["src"]: apiUrl("/exports/chart") });
const c = createElement("img", { src: apiUrl("/exports/chart"), [key]: cdnUrl });
image["src"] = apiUrl("/exports/chart");
image[src] = apiUrl("/exports/chart");`,
      MEDIA_RULE,
    ),
  ).toEqual([2, 3, 4]);
});

test("splits srcset URLs on HTML whitespace and known text only", async () => {
  expect(
    await lintSingleRule(
      "no-api-media-url",
      `const a = <img alt="" srcSet={"/cdn/a.png,\\u00a0/api/x 2x"} />;
const b = <img alt="" srcSet={"/cdn/a.png,\\t/api/x 2x"} />;
const first = "/cdn/a.png,";
const c = <img alt="" srcSet={\`\${first} /api/x 2x\`} />;
const only = "/cdn/a.png";
const d = <img alt="" srcSet={\`\${only} /api/x 2x\`} />;`,
      MEDIA_RULE,
    ),
  ).toEqual([2, 4]);
});

test("takes a base's host for a URL with a scheme but no host", async () => {
  expect(
    await lintSingleRule(
      "no-api-media-url",
      `const a = <img alt="" src={new URL("https:thumb.png", externalApiOrigin()).href} />;
const b = <img alt="" src={new URL(" https://cdn.example.test/a.png", externalApiOrigin()).href} />;`,
      MEDIA_RULE,
    ),
  ).toEqual([1]);
});

test("rejects a mapped URL whatever host it names, since the API's is configured at run time", async () => {
  expect(
    await lintSingleRule(
      "no-api-media-url",
      `const a = <img alt="" src={toBrowserApiUrl("http://localhost:3001/v1/exports/chart")} />;
const b = <img alt="" src={toBrowserApiUrl("https://api.example.test/v1/user-files/1/content")} />;
const c = <img alt="" src={toBrowserApiUrl(\`https://\${apiHost}/v1/exports/chart\`)} />;`,
      MEDIA_RULE,
    ),
  ).toEqual([1, 2, 3]);
});

test("checks intrinsic tags, not a component namespaced like one", async () => {
  expect(
    await lintSingleRule(
      "no-api-media-url",
      `const a = <Widgets.img src={apiUrl("/exports/chart")} />;
const b = <img alt="" src={apiUrl("/exports/chart")} />;`,
      MEDIA_RULE,
    ),
  ).toEqual([2]);
});

test("reports a wrapped source assignment on its value's line", async () => {
  expect(
    await lintSingleRule(
      "no-api-media-url",
      `image.src =
  apiUrl("/exports/chart");
image.src =
  cdnUrl;`,
      MEDIA_RULE,
    ),
  ).toEqual([2]);
});
