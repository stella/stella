import createLibraryWork from "@/api/handlers/library/create";
import createLibrarySectionAnnotation from "@/api/handlers/library/create-annotation";
import deleteLibraryWork from "@/api/handlers/library/delete";
import deleteLibraryEditionAnnotation from "@/api/handlers/library/delete-annotation";
import getLibraryWork from "@/api/handlers/library/get";
import getLibraryEdition from "@/api/handlers/library/get-edition";
import getLibrarySection from "@/api/handlers/library/get-section";
import listLibraryWorks from "@/api/handlers/library/list";
import listLibrarySectionAnnotations from "@/api/handlers/library/list-annotations";
import searchLibraryEdition from "@/api/handlers/library/search-edition";
import updateLibraryWork from "@/api/handlers/library/update";
import updateLibraryEditionAnnotation from "@/api/handlers/library/update-annotation";
import uploadLibraryEdition from "@/api/handlers/library/upload-edition";
import { routes } from "@/api/http/route";

export const libraryRoute = routes(
  {
    "/works": { GET: listLibraryWorks, PUT: createLibraryWork },
    "/works/:workId": {
      GET: getLibraryWork,
      POST: updateLibraryWork,
      DELETE: deleteLibraryWork,
    },
    "/works/:workId/editions": {
      POST: uploadLibraryEdition,
    },
    "/editions/:editionId": {
      GET: getLibraryEdition,
    },
    "/editions/:editionId/sections/:sectionId": {
      GET: getLibrarySection,
    },
    "/editions/:editionId/sections/:sectionId/annotations": {
      GET: listLibrarySectionAnnotations,
      POST: createLibrarySectionAnnotation,
    },
    "/editions/:editionId/annotations/:annotationId": {
      PATCH: updateLibraryEditionAnnotation,
      DELETE: deleteLibraryEditionAnnotation,
    },
    "/editions/:editionId/search": {
      GET: searchLibraryEdition,
    },
  },
  { prefix: "/library" },
);
