// Source: https://github.com/betterleaks/betterleaks/releases/download/v2.0.3/checksums.txt
export const BETTERLEAKS_VERSION = "2.0.3";
export const BETTERLEAKS_SHA256 = {
  "linux-x64":
    "08300905d9c526a19712779ba05084a734ed9fdcc633da72a8ec4a708a6ba2ac",
  "linux-arm64":
    "8790663ed57553f56aa8b750773c745fc900a5bf88055a224317fea37f096927",
  "darwin-x64":
    "3a6dd8b2ccef0d6afedb5cffa32b5fcdafd19dda249f4df6a7366ab3f3c364a4",
  "darwin-arm64":
    "66b4ee570aeb0a8183503c89f39c5f619a526756ddc07ceaf67e7903754b7fce",
} as const satisfies Record<`${"linux" | "darwin"}-${"x64" | "arm64"}`, string>;

// SHA-256 of the `betterleaks` member inside each archive above, taken from the
// archives after they matched BETTERLEAKS_SHA256. An executable with these bytes
// is the pinned release, wherever an installer placed it.
export const BETTERLEAKS_BINARY_SHA256 = {
  "linux-x64":
    "180e4c18aa5f556b4b8e25c900840370bced8b6775105de9b84b20ef7f96b171",
  "linux-arm64":
    "1f1b00e5a4088d0a931f84ed1e784d78299ad736fcecdf45ac83e201bf0db204",
  "darwin-x64":
    "44f29b65d05e2c246322cbe9aa7ee6397719f9e91a3d90155387f716f1a558a5",
  "darwin-arm64":
    "1da6e503b2355f256c781cbaf74ddc9afb92413acf8c6123710b77b7af324474",
} as const satisfies Record<keyof typeof BETTERLEAKS_SHA256, string>;

// Paths the scanner's built-in configuration never reads: its `prefilter`, which
// a config that extends it can only add to. Source: config/betterleaks.toml at the
// pinned version. scripts/secret-scan.ts leaves them out of the bytes a scan must
// report; a path skipped by the scanner but missing here refuses the scan.
export const BETTERLEAKS_SKIPPED_PATHS = [
  /gitleaks\.toml/u,
  /\.(?:bmp|gif|jpe?g|png|svg|tiff?)$/iu,
  /\.(?:eot|[ot]tf|woff2?)$/iu,
  /go\.(?:mod|sum|work(?:\.sum)?)$/u,
  /(?:^|\/)vendor\/modules\.txt$/u,
  /(?:^|\/)vendor\/(?:github\.com|golang\.org\/x|google\.golang\.org|gopkg\.in|istio\.io|k8s\.io|sigs\.k8s\.io)(?:\/.*)?$/u,
  /(?:^|\/)gradlew(?:\.bat)?$/u,
  /(?:^|\/)gradle\.lockfile$/u,
  /(?:^|\/)mvnw(?:\.cmd)?$/u,
  /(?:^|\/)\.mvn\/wrapper\/MavenWrapperDownloader\.java$/u,
  /(?:^|\/)node_modules(?:\/.*)?$/u,
  /(?:^|\/)(?:bun\.lockb?|deno\.lock|npm-shrinkwrap\.json|package-lock\.json|pnpm-lock\.yaml|yarn\.lock)$/u,
  /(?:^|\/)bower_components(?:\/.*)?$/u,
  /(?:^|\/)(?:angular|bootstrap|jquery(?:-?ui)?|plotly|swagger-?ui)[a-zA-Z0-9.-]*(?:\.min)?\.js(?:\.map)?$/u,
  /(?:^|\/)javascript\.json$/u,
  /(?:^|\/)(?:Pipfile|poetry)\.lock$/u,
  /(?:^|\/)(?:v?env|virtualenv)\/lib(?:64)?(?:\/.*)?$/iu,
  /(?:^|\/)(?:lib(?:64)?\/python[23](?:\.\d{1,2})+|python\/[23](?:\.\d{1,2})+\/lib(?:64)?)(?:\/.*)?$/iu,
  /(?:^|\/)[a-z0-9_.]+-[0-9.]+\.dist-info(?:\/.+)?$/iu,
  /(?:^|\/)vendor\/(?:bundle|ruby)(?:\/.*?)?$/u,
  /verification-metadata\.xml/u,
  /Database.refactorlog/u,
] as const;
