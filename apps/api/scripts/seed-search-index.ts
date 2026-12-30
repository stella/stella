/**
 * Puts the seeded matters and contacts in the search index. The app indexes
 * each one as it is saved; the seed writes them straight to their tables, so
 * without this a search on a seeded stack finds none of them.
 */
import { rebuildSupplementalSearchIndex } from "@/api/lib/search/index-global";
import { requireLocalDevOpen } from "@/api/runtime-mode";

import { DEFAULT_ORG_ID } from "./seed-utils";

requireLocalDevOpen("seed the search index");
await rebuildSupplementalSearchIndex(DEFAULT_ORG_ID);
process.exit(0);
