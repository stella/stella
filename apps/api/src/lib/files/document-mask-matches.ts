import {
  createNativePipelineFromConfig,
  createPipelineContext,
  loadNativeAnonymizeBinding,
} from "@stll/anonymize";
import {
  findListedTermPassages,
  listedTermSurfaces,
} from "@stll/anonymize-chat/listed-terms";
import type { ListedTerm } from "@stll/anonymize-chat/listed-terms";

/** Only matched document text crosses the boundary, never the catalog spelling or its other aliases. */
export const documentMaskMatches = async (
  text: string,
  terms: readonly ListedTerm[],
) =>
  listedTermSurfaces(
    text,
    await findListedTermPassages({
      runtime: {
        getBinding: loadNativeAnonymizeBinding,
        createNativePipelineFromConfig,
        createPipelineContext,
      },
      terms,
      text,
    }),
  );
