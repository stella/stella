import type { APIRoute } from "astro";

import { flutedGlassSvg } from "@stll/ui/fluted-glass-artwork";

export const GET: APIRoute = () =>
  new Response(flutedGlassSvg(), {
    headers: { "Content-Type": "image/svg+xml" },
  });
