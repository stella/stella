import { toResponse } from "@/api/http/respond";
import type { Middleware } from "@/api/http/route";
import { observedStatus } from "@/api/lib/observability/server-error-answer";
import type { RateLimitOptions } from "@/api/lib/rate-limit/contracts";
import { hasDedicatedBudget } from "@/api/lib/rate-limit/dedicated-budgets";
import { publicCorpusConcurrencyLimit } from "@/api/lib/rate-limit/public-corpus-concurrency";
import {
  publicCorpusBudgetClassOf,
  publicCorpusLiveReadAdmission,
  STORED_BODY_BUDGET,
} from "@/api/lib/rate-limit/public-corpus-live-read";
import {
  createPublicCorpusAddressRateLimitOptions,
  createPublicCorpusGlobalRateLimitOptions,
} from "@/api/lib/rate-limit/public-corpus-rate-limits";
import {
  asRouteBudget,
  capacityRefusalCause,
  DEFAULT_RATE_LIMIT_ERROR_RESPONSE,
  rateLimit,
} from "@/api/lib/rate-limit/rate-limit";
import { createRedisRateLimit } from "@/api/lib/rate-limit/redis-context";
import {
  type ApiCallerReader,
  createStandardApiBudget,
} from "@/api/lib/rate-limit/standard-api";
import {
  CRAWLER_VERIFICATION_CAPACITY_REFUSED,
  createSearchCrawlerVerifier,
  isVerifiedSearchCrawler,
} from "@/api/lib/rate-limit/verified-search-crawler";

type PublicCorpusRateLimitCompositionOptions = {
  caller?: ApiCallerReader;
  skipShared?: RateLimitOptions["skip"];
  createRedisBinding?: typeof createRedisRateLimit;
  concurrency?: Parameters<typeof publicCorpusConcurrencyLimit>[0];
  verifyCrawlerAddress?: ReturnType<typeof createSearchCrawlerVerifier>;
};

const MAX_CRAWLER_VERIFICATION_WAITERS_PER_ADDRESS = 32;

// Keep the shared-quota exclusion and the class budgets under one owner:
// installing only either half leaves public corpus work unbudgeted or charged
// twice. Every route the policy table classifies alike shares its buckets.
export const createPublicCorpusRateLimitComposition = ({
  caller,
  skipShared = () => false,
  createRedisBinding = createRedisRateLimit,
  concurrency,
  verifyCrawlerAddress = createSearchCrawlerVerifier(),
}: PublicCorpusRateLimitCompositionOptions = {}): readonly Middleware[] => {
  const crawlers = new WeakSet<Request>();
  const crawlerVerificationWaiters = new Map<string, number>();
  const boundedVerifyCrawlerAddress = async (address: string) => {
    const waiters = crawlerVerificationWaiters.get(address) ?? 0;
    if (waiters >= MAX_CRAWLER_VERIFICATION_WAITERS_PER_ADDRESS) {
      return CRAWLER_VERIFICATION_CAPACITY_REFUSED;
    }
    crawlerVerificationWaiters.set(address, waiters + 1);
    try {
      return await verifyCrawlerAddress(address);
    } finally {
      const remaining = (crawlerVerificationWaiters.get(address) ?? 1) - 1;
      if (remaining === 0) {
        crawlerVerificationWaiters.delete(address);
      } else {
        crawlerVerificationWaiters.set(address, remaining);
      }
    }
  };
  const verifyCrawler = asRouteBudget(async (ctx, inner) => {
    const routeClass = publicCorpusBudgetClassOf(ctx);
    const crawlerIdentity =
      (routeClass === "browse" ||
        routeClass === "sitemap" ||
        routeClass === STORED_BODY_BUDGET) &&
      (ctx.request.method === "GET" || ctx.request.method === "HEAD") &&
      (await isVerifiedSearchCrawler({
        request: ctx.request,
        server: ctx.server,
        verifyAddress: boundedVerifyCrawlerAddress,
      }));
    if (crawlerIdentity === CRAWLER_VERIFICATION_CAPACITY_REFUSED) {
      ctx.set.headers["Retry-After"] = "1";
      return toResponse(
        observedStatus(
          capacityRefusalCause("crawler verification capacity refused"),
          503,
          DEFAULT_RATE_LIMIT_ERROR_RESPONSE,
        ),
        ctx.set,
      );
    }
    if (crawlerIdentity) {
      crawlers.add(ctx.request);
    }
    return await inner();
  });
  const sitemapAddressOptions = createPublicCorpusAddressRateLimitOptions(
    "sitemap",
    createRedisBinding,
  );
  const sitemapAddress = rateLimit({
    ...sitemapAddressOptions,
    skip: (request, entry) =>
      crawlers.has(request) || sitemapAddressOptions.skip(request, entry),
  });
  const concurrencyLimit = publicCorpusConcurrencyLimit(concurrency);
  const sitemapGlobal = rateLimit(
    createPublicCorpusGlobalRateLimitOptions("sitemap", createRedisBinding),
  );
  return [
    verifyCrawler,
    createStandardApiBudget({
      createRedisBinding,
      ...(caller === undefined ? {} : { caller }),
      // Public law reads are counted by address, signed in or not.
      isAddressOnly: (ctx) => publicCorpusBudgetClassOf(ctx) === "browse",
      // A route with a dedicated budget, or a public corpus class with its own
      // buckets, is charged there instead.
      skip: async (request, entry) => {
        const routeClass = publicCorpusBudgetClassOf({
          request,
          routeEntry: entry,
        });
        return (
          routeClass === "search" ||
          routeClass === "aggregate" ||
          routeClass === "sitemap" ||
          routeClass === STORED_BODY_BUDGET ||
          (routeClass === "browse" && crawlers.has(request)) ||
          (entry !== undefined && hasDedicatedBudget(entry.middleware)) ||
          (await skipShared(request, entry))
        );
      },
    }),
    rateLimit(
      createPublicCorpusAddressRateLimitOptions(
        "aggregate",
        createRedisBinding,
      ),
    ),
    sitemapAddress,
    // Verified crawlers spend it too: nothing else bounds a stored read.
    rateLimit(
      createPublicCorpusAddressRateLimitOptions(
        STORED_BODY_BUDGET,
        createRedisBinding,
      ),
    ),
    rateLimit(
      createPublicCorpusAddressRateLimitOptions("search", createRedisBinding),
    ),
    concurrencyLimit,
    rateLimit(
      createPublicCorpusGlobalRateLimitOptions("search", createRedisBinding),
    ),
    rateLimit(
      createPublicCorpusGlobalRateLimitOptions("aggregate", createRedisBinding),
    ),
    sitemapGlobal,
    // A stored-body route's live read spends the sitemap budgets in the order
    // every other sitemap request spends them on arrival.
    publicCorpusLiveReadAdmission([
      sitemapAddress,
      concurrencyLimit,
      sitemapGlobal,
    ]),
  ];
};
