import getLibraryDecisionBacklinks from "@/api/handlers/library/backlinks/decisions/list";
import getLibraryProvisionBacklinks from "@/api/handlers/library/backlinks/provisions/list";
import createLibraryCollection from "@/api/handlers/library/collections/create";
import deleteLibraryCollection from "@/api/handlers/library/collections/delete";
import listLibraryCollections from "@/api/handlers/library/collections/list";
import updateLibraryCollection from "@/api/handlers/library/collections/update";
import getLibraryCounts from "@/api/handlers/library/counts/get";
import createLibraryWork from "@/api/handlers/library/create";
import deleteLibraryWork from "@/api/handlers/library/delete";
import createLibrarySectionAnnotation from "@/api/handlers/library/editions/annotations/create";
import deleteLibraryEditionAnnotation from "@/api/handlers/library/editions/annotations/delete";
import listLibrarySectionAnnotations from "@/api/handlers/library/editions/annotations/list";
import updateLibraryEditionAnnotation from "@/api/handlers/library/editions/annotations/update";
import setLibraryEditorialCoverages from "@/api/handlers/library/editions/coverages/update";
import uploadLibraryEdition from "@/api/handlers/library/editions/create";
import getLibraryEdition from "@/api/handlers/library/editions/get";
import readLibraryEditionAgain from "@/api/handlers/library/editions/readings/create";
import searchLibraryEdition from "@/api/handlers/library/editions/search";
import listLibrarySectionCitations from "@/api/handlers/library/editions/sections/citations/list";
import getLibrarySection from "@/api/handlers/library/editions/sections/get";
import updateLibraryEdition from "@/api/handlers/library/editions/update";
import getLibraryWork from "@/api/handlers/library/get";
import commitLibraryImport from "@/api/handlers/library/imports/create";
import inspectLibraryImport from "@/api/handlers/library/imports/previews/create";
import commitLibraryImportUploads from "@/api/handlers/library/imports/uploads/commits/create";
import createLibraryImportUpload from "@/api/handlers/library/imports/uploads/create";
import inspectLibraryImportUploads from "@/api/handlers/library/imports/uploads/previews/create";
import listLibraryWorks from "@/api/handlers/library/list";
import extractLibraryTitlePage from "@/api/handlers/library/title-pages/extract";
import updateLibraryWork from "@/api/handlers/library/update";
import setLibraryWorkCollections from "@/api/handlers/library/works/collections/update";
import { routes } from "@/api/http/route";

export const libraryRoute = routes(
  {
    "/works": { GET: listLibraryWorks, PUT: createLibraryWork },
    "/counts": { GET: getLibraryCounts },
    "/works/:workId": {
      GET: getLibraryWork,
      POST: updateLibraryWork,
      DELETE: deleteLibraryWork,
    },
    "/works/:workId/collections": {
      PUT: setLibraryWorkCollections,
    },
    "/collections": {
      GET: listLibraryCollections,
      POST: createLibraryCollection,
    },
    "/collections/:collectionId": {
      PATCH: updateLibraryCollection,
      DELETE: deleteLibraryCollection,
    },
    "/works/:workId/editions": {
      POST: uploadLibraryEdition,
    },
    "/editions/:editionId": {
      GET: getLibraryEdition,
      PATCH: updateLibraryEdition,
    },
    "/editions/:editionId/coverages": {
      PUT: setLibraryEditorialCoverages,
    },
    "/editions/:editionId/sections/:sectionId": {
      GET: getLibrarySection,
    },
    "/editions/:editionId/sections/:sectionId/citations": {
      GET: listLibrarySectionCitations,
    },
    "/title-pages/extract": {
      POST: extractLibraryTitlePage,
    },
    "/imports/inspect": {
      POST: inspectLibraryImport,
    },
    "/imports/commit": {
      POST: commitLibraryImport,
    },
    "/imports/uploads": {
      POST: createLibraryImportUpload,
    },
    "/imports/uploads/inspect": {
      POST: inspectLibraryImportUploads,
    },
    "/imports/uploads/commit": {
      POST: commitLibraryImportUploads,
    },
    "/editions/:editionId/sections/:sectionId/annotations": {
      GET: listLibrarySectionAnnotations,
      POST: createLibrarySectionAnnotation,
    },
    "/editions/:editionId/annotations/:annotationId": {
      PATCH: updateLibraryEditionAnnotation,
      DELETE: deleteLibraryEditionAnnotation,
    },
    "/editions/:editionId/readings": {
      POST: readLibraryEditionAgain,
    },
    "/editions/:editionId/search": {
      GET: searchLibraryEdition,
    },
    "/backlinks/provision": {
      GET: getLibraryProvisionBacklinks,
    },
    "/backlinks/decision/:decisionId": {
      GET: getLibraryDecisionBacklinks,
    },
  },
  { prefix: "/library" },
);
