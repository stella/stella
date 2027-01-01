import autocompleteStream from "@/api/handlers/ai-autocomplete/stream";
import { routes } from "@/api/http/route";
import { createStandardApiBudget } from "@/api/lib/rate-limit/standard-api";

// Local development only: elsewhere the route answers like an absent one.
export const aiAutocompleteRoute = routes(
  { "/stream": { POST: autocompleteStream } },
  {
    prefix: "/v1/ai-autocomplete",
    deployment: { type: "local-dev" },
    middleware: [createStandardApiBudget()],
  },
);
