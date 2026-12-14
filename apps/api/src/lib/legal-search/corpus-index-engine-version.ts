/**
 * Quickwit binary that built every final q09 corpus generation. It is part of
 * each generation's manifest digest, so it never moves for a generation that
 * already exists; a generation built by another binary declares its own.
 */
export const QUICKWIT_V09_BUILD_VERSION = "0.9.0";

/** The Quickwit build `case_law_v13` is built and served with. */
export const QUICKWIT_V093_BUILD_VERSION = "0.9.3";

/**
 * The one search engine image: the Quickwit build the local stack and CI run
 * against q09 generations, upstream main at `commit`, published as a public
 * image and pinned by digest. docker-compose.yml and the `quickwit` entry of
 * scripts/ci-service-images.json name exactly `image`; moving the engine
 * changes all three together.
 */
export const QUICKWIT_V093_RUNTIME = {
  version: QUICKWIT_V093_BUILD_VERSION,
  commit: "17e0ea767306a9786ab55086ad54f30a9fee5024",
  image:
    "ghcr.io/stella/quickwit:main-17e0ea767306a9786ab55086ad54f30a9fee5024@sha256:03a3fb61aef6e8e0a58c9a34e935162983de0e18b61b38cc0282d16dea233b53",
} as const;

/**
 * The engine build before `QUICKWIT_V093_RUNTIME`. An index has to pass
 * between the two in both directions, so the suites that cover that run
 * against this image too. docker-compose.yml and the `quickwit-v09` entry of
 * scripts/ci-service-images.json name exactly `image`. Remove all three, and
 * the `v09` builds of the engine suites, once no deployment can return to it.
 */
export const QUICKWIT_V09_RUNTIME = {
  version: QUICKWIT_V09_BUILD_VERSION,
  commit: "5f83b0bfaf7ed2a67a29de3cd09995ab828e711b",
  image:
    "ghcr.io/stella/quickwit:main-5f83b0bfaf7ed2a67a29de3cd09995ab828e711b@sha256:c87f789f5867360b8958fb38ab74b6dc61afd26c029d5c3b424494091b5917ed",
} as const;
