import createLibraryWork from "@/api/handlers/library/create";
import deleteLibraryWork from "@/api/handlers/library/delete";
import getLibraryWork from "@/api/handlers/library/get";
import getLibraryEdition from "@/api/handlers/library/get-edition";
import getLibrarySection from "@/api/handlers/library/get-section";
import listLibraryWorks from "@/api/handlers/library/list";
import searchLibraryEdition from "@/api/handlers/library/search-edition";
import updateLibraryWork from "@/api/handlers/library/update";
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
    "/editions/:editionId/search": {
      GET: searchLibraryEdition,
    },
  },
  { prefix: "/library" },
);
