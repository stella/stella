// Fixture for third-party-notices/third-party-notices.
//
// On a real file the rule reads the repository's notices and manifests, so
// the fixture states each repository view inline: every
// `thirdPartyNoticeCase(...)` call checks its comment as if it sat in `file`
// and reports each unbacked claim at the call.

const thirdPartyNoticeCase = (view: unknown): unknown => view;

// expect-clean: third-party-notices/third-party-notices
export const portedWithRootNotice = thirdPartyNoticeCase({
  file: "packages/engine/src/turn.ts",
  comment: "Turn handling ported from example-runner (MIT, `turn.ts`).",
  packages: { "packages/engine": { published: "false" } },
  notices: {
    NOTICE: "Parts of the engine are ported from example-runner, MIT.",
  },
});

// oxlint-disable-next-line third-party-notices/third-party-notices -- a ported comment with no notice naming the project
export const portedWithoutNotice = thirdPartyNoticeCase({
  file: "packages/engine/src/turn.ts",
  comment: "Turn handling ported from example-runner (MIT, `turn.ts`).",
  packages: { "packages/engine": { published: "false" } },
  notices: { NOTICE: "Parts of the engine come from another-project." },
});

// expect-clean: third-party-notices/third-party-notices
export const designReference = thirdPartyNoticeCase({
  file: "packages/engine/src/turn.ts",
  comment:
    "Approach adapted from example-runner (MIT): one session per process.\nRetries are informed by example-runner (MIT), as it backs off.",
  packages: { "packages/engine": { published: "false" } },
  notices: {},
});

// oxlint-disable-next-line third-party-notices/third-party-notices -- a published package that does not ship its notice
export const publishedNoticeNotShipped = thirdPartyNoticeCase({
  file: "packages/widgets/src/picker.tsx",
  comment: "Adapted from example-picker (MIT, Copyright 2020 Example).",
  packages: {
    "packages/widgets": { published: "true", files: ["dist", "README.md"] },
  },
  notices: {
    NOTICE: "The picker is adapted from example-picker, MIT.",
    "packages/widgets/THIRD_PARTY_NOTICES": "example-picker, MIT License.",
  },
});

// expect-clean: third-party-notices/third-party-notices
export const publishedAdjacentLicenceShipped = thirdPartyNoticeCase({
  file: "packages/widgets/src/picker.tsx",
  comment: "Vendored from example-picker's `Picker` (Apache-2.0).",
  packages: {
    "packages/widgets": { published: "true", files: ["dist", "src"] },
  },
  notices: {
    "packages/widgets/src/picker.LICENSE": "Vendored from example-picker.",
  },
});

// oxlint-disable-next-line third-party-notices/third-party-notices -- x2: a noun-form claim and a derived-in-part claim linking its repository, neither with a notice
export const nounFormWithoutNotice = thirdPartyNoticeCase({
  file: "packages/engine/src/stem.ts",
  comment:
    "A port of the example stemmer, derived in part from\nhttps://github.com/example/stemmer-kit at a pinned commit.",
  packages: { "packages/engine": { published: "false" } },
  notices: {},
});

// oxlint-disable-next-line third-party-notices/third-party-notices -- the case must be one literal
export const unreadableCase = thirdPartyNoticeCase({
  file: "packages/engine/src/turn.ts",
});
