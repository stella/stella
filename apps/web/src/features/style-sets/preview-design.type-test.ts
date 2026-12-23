import { expectTypeOf } from "bun:test";

import type { WebRoutes } from "@/generated/api-routes.gen";

expectTypeOf<
  WebRoutes["v1"]["style-sets"]["preview-design"]["post"]["response"][200]
>().toEqualTypeOf<ArrayBuffer>();
