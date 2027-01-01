import {
  billingCodes,
  expenses,
  invoiceAdvanceDeductions,
  invoiceLines,
  invoicePayments,
  invoices,
  invoiceSends,
  numberSeries,
  numberSeriesAllocations,
  numberSeriesCounters,
  rateEntries,
  rateTables,
  savedTimeNarratives,
  sellerProfiles,
  settlementAccounts,
  timeEntries,
  timeTimerConfirmations,
  timeTimers,
} from "./billing";
import { billingArrangements } from "./billing-arrangements";
import {
  caseLawCitations,
  caseLawCourtDirectoryRanks,
  caseLawCourtWeights,
  caseLawDecisionIdentifiers,
  caseLawDecisions,
  caseLawDecisionSourceIdentities,
  caseLawFtsConfigs,
  caseLawIngestionEvents,
  caseLawIngestionFailures,
  caseLawMatterLinks,
  caseLawPolarityRules,
  caseLawSearchDocuments,
  caseLawSources,
} from "./case-law";
import {
  chatKeptQueuedMessages,
  chatMessageRevisions,
  chatMessages,
  chatMessageSearchDocuments,
  chatThreadCompactions,
  chatThreadNames,
  chatThreadPlaceholders,
  chatThreads,
  chatThreadSearchDocuments,
  chatTurns,
  fileChatThreads,
  templateChatThreads,
} from "./chat";
import {
  chatPlaceholderOrigins,
  chatWaitingCallInputs,
} from "./chat-connector-calls";
import { chatRunOnUserChoices } from "./chat-run-on";
import { citationStyleUserChoices } from "./citation-styles";
import {
  clauseCategories,
  clauses,
  clauseVariants,
  clauseVersions,
  templateClauses,
  templateFills,
  templateRecipes,
} from "./clauses";
import { defineRelations, user } from "./common";
import {
  auditLogs,
  contactExtractionUploads,
  contactImportRequests,
  contactRelationships,
  contacts,
  infoSoudTrackedCases,
  schedulerJobRuns,
  schedulerJobs,
  workspaceContacts,
  workspaceMembers,
  workspaces,
} from "./contacts";
import { documentCitations } from "./document-citations";
import { documentProcessingRuns } from "./document-processing";
import {
  desktopEditHandoffs,
  desktopEditSessions,
  entities,
  entityLinks,
  entityVersionAiSummaries,
  entityVersions,
  fields,
  folioCollabContributions,
  folioCollabPublications,
  folioCollabRooms,
  folioCollabRoomTokens,
  justifications,
  pendingUploads,
  taskAssignees,
} from "./entities";
import { entityViews } from "./entity-views";
import { fileComparisonUploads } from "./file-comparisons";
import {
  userFiles,
  workspaceViews,
  workspaceViewTemplates,
} from "./files-views";
import { flowDefinitions, flowRuns, flowRunSteps } from "./flows";
import {
  legalListColumns,
  legalListGenerationCandidates,
  legalListGenerationCandidateSources,
  legalListGenerationRuns,
  legalListGenerationSources,
  legalListItemComments,
  legalListItemReviews,
  legalListItems,
  legalListItemSources,
  legalLists,
  legalListSections,
} from "./lists";
import {
  mcpConnectorAuthorizationReviews,
  mcpConnectors,
  mcpOAuthClients,
  mcpOAuthState,
  mcpUserConnections,
} from "./mcp";
import {
  documentTypes,
  playbookDefinitions,
  playbookDefinitionVersions,
  properties,
  propertyDependencies,
} from "./properties";
import {
  legalReaderAnswerMessages,
  legalReaderAnswers,
} from "./reader-answers";
import { reportExports } from "./reports";
import { savedSearches } from "./saved-searches";
import { sharepointConnections } from "./sharepoint";
import { scoutRuns, signalEvents, signals } from "./signals";
import { agentSkillResources, agentSkills } from "./skills";
import { styleSets } from "./style-sets";
import {
  extractedContent,
  searchDocuments,
  templateCategories,
  templates,
  templateVersions,
} from "./templates";
import { unsavedDocumentCopies } from "./unsaved-document-copies";
import { workObligationEvents, workObligations } from "./workflow";
import {
  anonymizationAllowlistEntries,
  anonymizationBlacklistEntries,
  businessRegistryCredentials,
  documentCounters,
  documentReferenceCounters,
  matterCounters,
  organizationSettings,
  organizationToolCredentials,
} from "./workspace-admin";

export const relations = defineRelations(
  {
    fileComparisonUploads,
    sharepointConnections,
    legalReaderAnswers,
    legalReaderAnswerMessages,
    agentSkills,
    agentSkillResources,
    savedSearches,
    savedTimeNarratives,
    entityViews,
    styleSets,
    user,
    contacts,
    contactExtractionUploads,
    contactImportRequests,
    contactRelationships,
    workspaces,
    workspaceMembers,
    workspaceContacts,
    auditLogs,
    schedulerJobs,
    schedulerJobRuns,
    infoSoudTrackedCases,
    properties,
    propertyDependencies,
    playbookDefinitions,
    playbookDefinitionVersions,
    documentTypes,
    flowDefinitions,
    flowRuns,
    flowRunSteps,
    signals,
    signalEvents,
    scoutRuns,
    entities,
    taskAssignees,
    entityLinks,
    entityVersions,
    entityVersionAiSummaries,
    desktopEditSessions,
    desktopEditHandoffs,
    folioCollabRooms,
    folioCollabRoomTokens,
    folioCollabContributions,
    folioCollabPublications,
    pendingUploads,
    fields,
    justifications,
    templates,
    templateVersions,
    reportExports,
    timeEntries,
    timeTimers,
    timeTimerConfirmations,
    billingArrangements,
    billingCodes,
    sellerProfiles,
    settlementAccounts,
    numberSeries,
    numberSeriesAllocations,
    numberSeriesCounters,
    rateTables,
    rateEntries,
    expenses,
    invoices,
    invoiceLines,
    invoiceSends,
    invoicePayments,
    invoiceAdvanceDeductions,
    matterCounters,
    documentCounters,
    documentReferenceCounters,
    documentCitations,
    documentProcessingRuns,
    organizationSettings,
    organizationToolCredentials,
    businessRegistryCredentials,
    anonymizationAllowlistEntries,
    anonymizationBlacklistEntries,
    chatRunOnUserChoices,
    citationStyleUserChoices,
    clauseCategories,
    clauses,
    clauseVariants,
    clauseVersions,
    templateCategories,
    templateClauses,
    templateRecipes,
    templateFills,
    searchDocuments,
    extractedContent,
    caseLawSources,
    caseLawDecisionIdentifiers,
    caseLawDecisionSourceIdentities,
    caseLawDecisions,
    caseLawCitations,
    caseLawPolarityRules,
    caseLawCourtWeights,
    caseLawCourtDirectoryRanks,
    caseLawFtsConfigs,
    caseLawMatterLinks,
    caseLawSearchDocuments,
    caseLawIngestionEvents,
    caseLawIngestionFailures,
    chatThreads,
    chatMessages,
    chatMessageRevisions,
    chatTurns,
    chatMessageSearchDocuments,
    chatThreadCompactions,
    chatKeptQueuedMessages,
    chatThreadNames,
    chatPlaceholderOrigins,
    chatThreadPlaceholders,
    chatWaitingCallInputs,
    chatThreadSearchDocuments,
    fileChatThreads,
    templateChatThreads,
    mcpConnectors,
    mcpConnectorAuthorizationReviews,
    mcpOAuthClients,
    mcpUserConnections,
    mcpOAuthState,
    unsavedDocumentCopies,
    userFiles,
    workspaceViews,
    workspaceViewTemplates,
    workObligations,
    workObligationEvents,
    legalLists,
    legalListSections,
    legalListColumns,
    legalListItems,
    legalListItemSources,
    legalListGenerationRuns,
    legalListGenerationSources,
    legalListGenerationCandidates,
    legalListGenerationCandidateSources,
    legalListItemComments,
    legalListItemReviews,
  },
  (r) => ({
    contacts: {
      workspacesAsClient: r.many.workspaces({
        from: r.contacts.id,
        to: r.workspaces.clientId,
      }),
      workspaceContacts: r.many.workspaceContacts({
        from: r.contacts.id,
        to: r.workspaceContacts.contactId,
      }),
      relationshipsAsPerson: r.many.contactRelationships({
        from: r.contacts.id,
        to: r.contactRelationships.personId,
        alias: "contactRelPerson",
      }),
      relationshipsAsRelated: r.many.contactRelationships({
        from: r.contacts.id,
        to: r.contactRelationships.relatedContactId,
        alias: "contactRelRelated",
      }),
      originatingAttorney: r.one.user({
        from: r.contacts.originatingAttorneyId,
        to: r.user.id,
        alias: "contactOrigAttorney",
      }),
      responsibleAttorney: r.one.user({
        from: r.contacts.responsibleAttorneyId,
        to: r.user.id,
        alias: "contactRespAttorney",
      }),
    },
    schedulerJobs: {
      runs: r.many.schedulerJobRuns({
        from: r.schedulerJobs.id,
        to: r.schedulerJobRuns.jobId,
      }),
    },
    schedulerJobRuns: {
      job: r.one.schedulerJobs({
        from: r.schedulerJobRuns.jobId,
        to: r.schedulerJobs.id,
      }),
    },
    infoSoudTrackedCases: {
      workspace: r.one.workspaces({
        from: r.infoSoudTrackedCases.workspaceId,
        to: r.workspaces.id,
      }),
      createdByUser: r.one.user({
        from: r.infoSoudTrackedCases.createdBy,
        to: r.user.id,
      }),
    },
    flowDefinitions: {
      createdByUser: r.one.user({
        from: r.flowDefinitions.createdByUserId,
        to: r.user.id,
      }),
      runs: r.many.flowRuns({
        from: r.flowDefinitions.id,
        to: r.flowRuns.definitionId,
      }),
    },
    flowRuns: {
      definition: r.one.flowDefinitions({
        from: r.flowRuns.definitionId,
        to: r.flowDefinitions.id,
      }),
      workspace: r.one.workspaces({
        from: r.flowRuns.workspaceId,
        to: r.workspaces.id,
      }),
      steps: r.many.flowRunSteps({
        from: r.flowRuns.id,
        to: r.flowRunSteps.runId,
      }),
    },
    flowRunSteps: {
      run: r.one.flowRuns({
        from: r.flowRunSteps.runId,
        to: r.flowRuns.id,
      }),
    },
    signals: {
      workspace: r.one.workspaces({
        from: r.signals.workspaceId,
        to: r.workspaces.id,
      }),
      assignee: r.one.user({
        from: r.signals.assigneeUserId,
        to: r.user.id,
      }),
      createdByUser: r.one.user({
        from: r.signals.createdByUserId,
        to: r.user.id,
      }),
      events: r.many.signalEvents({
        from: r.signals.id,
        to: r.signalEvents.signalId,
      }),
    },
    signalEvents: {
      signal: r.one.signals({
        from: r.signalEvents.signalId,
        to: r.signals.id,
      }),
      actor: r.one.user({
        from: r.signalEvents.actorUserId,
        to: r.user.id,
      }),
    },
    contactRelationships: {
      person: r.one.contacts({
        from: r.contactRelationships.personId,
        to: r.contacts.id,
        alias: "contactRelPerson",
      }),
      relatedContact: r.one.contacts({
        from: r.contactRelationships.relatedContactId,
        to: r.contacts.id,
        alias: "contactRelRelated",
      }),
    },
    userFiles: {
      user: r.one.user({
        from: r.userFiles.userId,
        to: r.user.id,
      }),
      thread: r.one.chatThreads({
        from: r.userFiles.threadId,
        to: r.chatThreads.id,
      }),
    },
    workspaces: {
      client: r.one.contacts({
        from: r.workspaces.clientId,
        to: r.contacts.id,
      }),
      properties: r.many.properties({
        from: r.workspaces.id,
        to: r.properties.workspaceId,
      }),
      entities: r.many.entities({
        from: r.workspaces.id,
        to: r.entities.workspaceId,
      }),
      timeEntries: r.many.timeEntries({
        from: r.workspaces.id,
        to: r.timeEntries.workspaceId,
      }),
      billingCodes: r.many.billingCodes({
        from: r.workspaces.id,
        to: r.billingCodes.workspaceId,
      }),
      billingArrangement: r.one.billingArrangements({
        from: r.workspaces.id,
        to: r.billingArrangements.workspaceId,
      }),
      rateTables: r.many.rateTables({
        from: r.workspaces.id,
        to: r.rateTables.workspaceId,
      }),
      expenses: r.many.expenses({
        from: r.workspaces.id,
        to: r.expenses.workspaceId,
      }),
      workspaceContacts: r.many.workspaceContacts({
        from: r.workspaces.id,
        to: r.workspaceContacts.workspaceId,
      }),
      members: r.many.workspaceMembers({
        from: r.workspaces.id,
        to: r.workspaceMembers.workspaceId,
      }),
      views: r.many.workspaceViews({
        from: r.workspaces.id,
        to: r.workspaceViews.workspaceId,
      }),
      folioCollabRooms: r.many.folioCollabRooms({
        from: r.workspaces.id,
        to: r.folioCollabRooms.workspaceId,
      }),
      workObligations: r.many.workObligations({
        from: r.workspaces.id,
        to: r.workObligations.workspaceId,
      }),
      legalLists: r.many.legalLists({
        from: r.workspaces.id,
        to: r.legalLists.workspaceId,
      }),
    },
    legalLists: {
      workspace: r.one.workspaces({
        from: r.legalLists.workspaceId,
        to: r.workspaces.id,
      }),
      sections: r.many.legalListSections({
        from: r.legalLists.id,
        to: r.legalListSections.listId,
      }),
      columns: r.many.legalListColumns({
        from: r.legalLists.id,
        to: r.legalListColumns.listId,
      }),
      items: r.many.legalListItems({
        from: r.legalLists.id,
        to: r.legalListItems.listId,
      }),
      generationRuns: r.many.legalListGenerationRuns({
        from: r.legalLists.id,
        to: r.legalListGenerationRuns.listId,
      }),
    },
    legalListSections: {
      list: r.one.legalLists({
        from: r.legalListSections.listId,
        to: r.legalLists.id,
      }),
      items: r.many.legalListItems({
        from: r.legalListSections.id,
        to: r.legalListItems.sectionId,
      }),
    },
    legalListColumns: {
      list: r.one.legalLists({
        from: r.legalListColumns.listId,
        to: r.legalLists.id,
      }),
      property: r.one.properties({
        from: r.legalListColumns.propertyId,
        to: r.properties.id,
      }),
    },
    legalListItems: {
      list: r.one.legalLists({
        from: r.legalListItems.listId,
        to: r.legalLists.id,
      }),
      section: r.one.legalListSections({
        from: r.legalListItems.sectionId,
        to: r.legalListSections.id,
      }),
      entity: r.one.entities({
        from: r.legalListItems.entityId,
        to: r.entities.id,
        alias: "legalListItemEntity",
      }),
      sources: r.many.legalListItemSources({
        from: r.legalListItems.entityId,
        to: r.legalListItemSources.itemEntityId,
      }),
      comments: r.many.legalListItemComments({
        from: r.legalListItems.entityId,
        to: r.legalListItemComments.itemEntityId,
      }),
      reviews: r.many.legalListItemReviews({
        from: r.legalListItems.entityId,
        to: r.legalListItemReviews.itemEntityId,
      }),
    },
    legalListItemSources: {
      item: r.one.legalListItems({
        from: r.legalListItemSources.itemEntityId,
        to: r.legalListItems.entityId,
      }),
      sourceEntity: r.one.entities({
        from: r.legalListItemSources.sourceEntityId,
        to: r.entities.id,
        alias: "legalListItemSourceEntity",
      }),
      sourceEntityVersion: r.one.entityVersions({
        from: r.legalListItemSources.sourceEntityVersionId,
        to: r.entityVersions.id,
        alias: "legalListItemSourceVersion",
      }),
    },
    legalListGenerationRuns: {
      list: r.one.legalLists({
        from: r.legalListGenerationRuns.listId,
        to: r.legalLists.id,
      }),
      sources: r.many.legalListGenerationSources({
        from: r.legalListGenerationRuns.id,
        to: r.legalListGenerationSources.runId,
      }),
      candidates: r.many.legalListGenerationCandidates({
        from: r.legalListGenerationRuns.id,
        to: r.legalListGenerationCandidates.runId,
      }),
    },
    legalListGenerationSources: {
      run: r.one.legalListGenerationRuns({
        from: r.legalListGenerationSources.runId,
        to: r.legalListGenerationRuns.id,
      }),
      sourceEntity: r.one.entities({
        from: r.legalListGenerationSources.sourceEntityId,
        to: r.entities.id,
        alias: "legalListGenerationSourceEntity",
      }),
      sourceEntityVersion: r.one.entityVersions({
        from: r.legalListGenerationSources.sourceEntityVersionId,
        to: r.entityVersions.id,
        alias: "legalListGenerationSourceVersion",
      }),
    },
    legalListGenerationCandidates: {
      run: r.one.legalListGenerationRuns({
        from: r.legalListGenerationCandidates.runId,
        to: r.legalListGenerationRuns.id,
      }),
      sources: r.many.legalListGenerationCandidateSources({
        from: r.legalListGenerationCandidates.id,
        to: r.legalListGenerationCandidateSources.candidateId,
      }),
    },
    legalListGenerationCandidateSources: {
      candidate: r.one.legalListGenerationCandidates({
        from: r.legalListGenerationCandidateSources.candidateId,
        to: r.legalListGenerationCandidates.id,
      }),
      sourceEntity: r.one.entities({
        from: r.legalListGenerationCandidateSources.sourceEntityId,
        to: r.entities.id,
        alias: "legalListCandidateSourceEntity",
      }),
      sourceEntityVersion: r.one.entityVersions({
        from: r.legalListGenerationCandidateSources.sourceEntityVersionId,
        to: r.entityVersions.id,
        alias: "legalListCandidateSourceVersion",
      }),
    },
    legalListItemComments: {
      item: r.one.legalListItems({
        from: r.legalListItemComments.itemEntityId,
        to: r.legalListItems.entityId,
      }),
      author: r.one.user({
        from: r.legalListItemComments.authorId,
        to: r.user.id,
        alias: "legalListCommentAuthor",
      }),
    },
    legalListItemReviews: {
      item: r.one.legalListItems({
        from: r.legalListItemReviews.itemEntityId,
        to: r.legalListItems.entityId,
      }),
      reviewer: r.one.user({
        from: r.legalListItemReviews.reviewerId,
        to: r.user.id,
        alias: "legalListReviewer",
      }),
    },
    workspaceMembers: {
      workspace: r.one.workspaces({
        from: r.workspaceMembers.workspaceId,
        to: r.workspaces.id,
      }),
      user: r.one.user({
        from: r.workspaceMembers.userId,
        to: r.user.id,
      }),
    },
    workspaceContacts: {
      workspace: r.one.workspaces({
        from: r.workspaceContacts.workspaceId,
        to: r.workspaces.id,
      }),
      contact: r.one.contacts({
        from: r.workspaceContacts.contactId,
        to: r.contacts.id,
      }),
    },
    properties: {
      workspace: r.one.workspaces({
        from: r.properties.workspaceId,
        to: r.workspaces.id,
      }),
      dependencies: r.many.propertyDependencies({
        from: r.properties.id,
        to: r.propertyDependencies.propertyId,
      }),
      fields: r.many.fields({
        from: r.properties.id,
        to: r.fields.propertyId,
      }),
    },
    propertyDependencies: {
      property: r.one.properties({
        from: r.propertyDependencies.propertyId,
        to: r.properties.id,
      }),
      dependsOnProperty: r.one.properties({
        from: r.propertyDependencies.dependsOnPropertyId,
        to: r.properties.id,
      }),
    },
    playbookDefinitions: {
      versions: r.many.playbookDefinitionVersions({
        from: r.playbookDefinitions.id,
        to: r.playbookDefinitionVersions.playbookDefinitionId,
      }),
    },
    playbookDefinitionVersions: {
      playbookDefinition: r.one.playbookDefinitions({
        from: r.playbookDefinitionVersions.playbookDefinitionId,
        to: r.playbookDefinitions.id,
      }),
      createdByUser: r.one.user({
        from: r.playbookDefinitionVersions.createdBy,
        to: r.user.id,
      }),
    },
    entities: {
      workspace: r.one.workspaces({
        from: r.entities.workspaceId,
        to: r.workspaces.id,
      }),
      parent: r.one.entities({
        from: r.entities.parentId,
        to: r.entities.id,
        alias: "entityParent",
      }),
      children: r.many.entities({
        from: r.entities.id,
        to: r.entities.parentId,
        alias: "entityParent",
      }),
      versions: r.many.entityVersions({
        from: r.entities.id,
        to: r.entityVersions.entityId,
      }),
      desktopEditSessions: r.many.desktopEditSessions({
        from: r.entities.id,
        to: r.desktopEditSessions.entityId,
      }),
      folioCollabRooms: r.many.folioCollabRooms({
        from: r.entities.id,
        to: r.folioCollabRooms.entityId,
      }),
      unsavedDocumentCopies: r.many.unsavedDocumentCopies({
        from: r.entities.id,
        to: r.unsavedDocumentCopies.entityId,
      }),
      currentVersion: r.one.entityVersions({
        from: r.entities.currentVersionId,
        to: r.entityVersions.id,
      }),
      createdByUser: r.one.user({
        from: r.entities.createdBy,
        to: r.user.id,
      }),
      lastEditedByUser: r.one.user({
        from: r.entities.lastEditedBy,
        to: r.user.id,
      }),
      searchDocument: r.one.searchDocuments({
        from: r.entities.id,
        to: r.searchDocuments.entityId,
      }),
      extractedContent: r.one.extractedContent({
        from: r.entities.id,
        to: r.extractedContent.entityId,
      }),
      assignees: r.many.taskAssignees({
        from: r.entities.id,
        to: r.taskAssignees.entityId,
      }),
      workObligation: r.one.workObligations({
        from: r.entities.id,
        to: r.workObligations.entityId,
      }),
      linksAsSource: r.many.entityLinks({
        from: r.entities.id,
        to: r.entityLinks.sourceEntityId,
        alias: "entityLinkSource",
      }),
      linksAsTarget: r.many.entityLinks({
        from: r.entities.id,
        to: r.entityLinks.targetEntityId,
        alias: "entityLinkTarget",
      }),
    },
    taskAssignees: {
      entity: r.one.entities({
        from: r.taskAssignees.entityId,
        to: r.entities.id,
      }),
      user: r.one.user({
        from: r.taskAssignees.userId,
        to: r.user.id,
      }),
    },
    workObligations: {
      entity: r.one.entities({
        from: r.workObligations.entityId,
        to: r.entities.id,
      }),
      workspace: r.one.workspaces({
        from: r.workObligations.workspaceId,
        to: r.workspaces.id,
      }),
      owner: r.one.user({
        from: r.workObligations.ownerUserId,
        to: r.user.id,
        alias: "workObligationOwner",
      }),
      acknowledgedBy: r.one.user({
        from: r.workObligations.acknowledgedByUserId,
        to: r.user.id,
        alias: "workObligationAcknowledgedBy",
      }),
      events: r.many.workObligationEvents({
        from: r.workObligations.entityId,
        to: r.workObligationEvents.obligationEntityId,
      }),
    },
    workObligationEvents: {
      obligation: r.one.workObligations({
        from: r.workObligationEvents.obligationEntityId,
        to: r.workObligations.entityId,
      }),
      actor: r.one.user({
        from: r.workObligationEvents.actorUserId,
        to: r.user.id,
      }),
    },
    entityLinks: {
      workspace: r.one.workspaces({
        from: r.entityLinks.workspaceId,
        to: r.workspaces.id,
      }),
      sourceEntity: r.one.entities({
        from: r.entityLinks.sourceEntityId,
        to: r.entities.id,
        alias: "entityLinkSource",
      }),
      targetEntity: r.one.entities({
        from: r.entityLinks.targetEntityId,
        to: r.entities.id,
        alias: "entityLinkTarget",
      }),
    },
    entityVersions: {
      entity: r.one.entities({
        from: r.entityVersions.entityId,
        to: r.entities.id,
      }),
      fields: r.many.fields({
        from: r.entityVersions.id,
        to: r.fields.entityVersionId,
      }),
      aiSummary: r.one.entityVersionAiSummaries({
        from: r.entityVersions.id,
        to: r.entityVersionAiSummaries.entityVersionId,
      }),
    },
    entityVersionAiSummaries: {
      entity: r.one.entities({
        from: r.entityVersionAiSummaries.entityId,
        to: r.entities.id,
      }),
      entityVersion: r.one.entityVersions({
        from: r.entityVersionAiSummaries.entityVersionId,
        to: r.entityVersions.id,
      }),
      workspace: r.one.workspaces({
        from: r.entityVersionAiSummaries.workspaceId,
        to: r.workspaces.id,
      }),
    },
    desktopEditSessions: {
      workspace: r.one.workspaces({
        from: r.desktopEditSessions.workspaceId,
        to: r.workspaces.id,
      }),
      entity: r.one.entities({
        from: r.desktopEditSessions.entityId,
        to: r.entities.id,
      }),
      property: r.one.properties({
        from: r.desktopEditSessions.propertyId,
        to: r.properties.id,
      }),
      baseVersion: r.one.entityVersions({
        from: r.desktopEditSessions.baseVersionId,
        to: r.entityVersions.id,
        alias: "desktopEditSessionBaseVersion",
      }),
      finalizedVersion: r.one.entityVersions({
        from: r.desktopEditSessions.finalizedVersionId,
        to: r.entityVersions.id,
        alias: "desktopEditSessionFinalizedVersion",
      }),
      createdByUser: r.one.user({
        from: r.desktopEditSessions.createdBy,
        to: r.user.id,
      }),
    },
    unsavedDocumentCopies: {
      workspace: r.one.workspaces({
        from: r.unsavedDocumentCopies.workspaceId,
        to: r.workspaces.id,
      }),
      entity: r.one.entities({
        from: r.unsavedDocumentCopies.entityId,
        to: r.entities.id,
      }),
      createdByUser: r.one.user({
        from: r.unsavedDocumentCopies.createdBy,
        to: r.user.id,
      }),
    },
    desktopEditHandoffs: {
      workspace: r.one.workspaces({
        from: r.desktopEditHandoffs.workspaceId,
        to: r.workspaces.id,
      }),
      entity: r.one.entities({
        from: r.desktopEditHandoffs.entityId,
        to: r.entities.id,
      }),
      property: r.one.properties({
        from: r.desktopEditHandoffs.propertyId,
        to: r.properties.id,
      }),
      createdByUser: r.one.user({
        from: r.desktopEditHandoffs.createdBy,
        to: r.user.id,
      }),
    },
    folioCollabRooms: {
      workspace: r.one.workspaces({
        from: r.folioCollabRooms.workspaceId,
        to: r.workspaces.id,
      }),
      entity: r.one.entities({
        from: r.folioCollabRooms.entityId,
        to: r.entities.id,
      }),
      property: r.one.properties({
        from: r.folioCollabRooms.propertyId,
        to: r.properties.id,
      }),
      baseVersion: r.one.entityVersions({
        from: r.folioCollabRooms.baseVersionId,
        to: r.entityVersions.id,
        alias: "folioCollabRoomBaseVersion",
      }),
      tokens: r.many.folioCollabRoomTokens({
        from: r.folioCollabRooms.id,
        to: r.folioCollabRoomTokens.roomId,
      }),
      contributions: r.many.folioCollabContributions({
        from: r.folioCollabRooms.id,
        to: r.folioCollabContributions.roomId,
      }),
      publications: r.many.folioCollabPublications({
        from: r.folioCollabRooms.id,
        to: r.folioCollabPublications.roomId,
      }),
    },
    folioCollabRoomTokens: {
      room: r.one.folioCollabRooms({
        from: r.folioCollabRoomTokens.roomId,
        to: r.folioCollabRooms.id,
      }),
      workspace: r.one.workspaces({
        from: r.folioCollabRoomTokens.workspaceId,
        to: r.workspaces.id,
      }),
      user: r.one.user({
        from: r.folioCollabRoomTokens.userId,
        to: r.user.id,
      }),
    },
    folioCollabContributions: {
      room: r.one.folioCollabRooms({
        from: r.folioCollabContributions.roomId,
        to: r.folioCollabRooms.id,
      }),
      workspace: r.one.workspaces({
        from: r.folioCollabContributions.workspaceId,
        to: r.workspaces.id,
      }),
      entity: r.one.entities({
        from: r.folioCollabContributions.entityId,
        to: r.entities.id,
      }),
      user: r.one.user({
        from: r.folioCollabContributions.userId,
        to: r.user.id,
      }),
      sinceVersion: r.one.entityVersions({
        from: r.folioCollabContributions.sinceVersionId,
        to: r.entityVersions.id,
        alias: "folioCollabContributionSinceVersion",
      }),
    },
    folioCollabPublications: {
      room: r.one.folioCollabRooms({
        from: r.folioCollabPublications.roomId,
        to: r.folioCollabRooms.id,
      }),
      workspace: r.one.workspaces({
        from: r.folioCollabPublications.workspaceId,
        to: r.workspaces.id,
      }),
      entity: r.one.entities({
        from: r.folioCollabPublications.entityId,
        to: r.entities.id,
      }),
      entityVersion: r.one.entityVersions({
        from: r.folioCollabPublications.entityVersionId,
        to: r.entityVersions.id,
      }),
    },
    fields: {
      entityVersion: r.one.entityVersions({
        from: r.fields.entityVersionId,
        to: r.entityVersions.id,
      }),
      property: r.one.properties({
        from: r.fields.propertyId,
        to: r.properties.id,
      }),
      justification: r.one.justifications({
        from: r.fields.id,
        to: r.justifications.fieldId,
      }),
    },
    justifications: {
      field: r.one.fields({
        from: r.justifications.fieldId,
        to: r.fields.id,
      }),
    },
    templates: {
      category: r.one.templateCategories({
        from: r.templates.categoryId,
        to: r.templateCategories.id,
      }),
      templateClauses: r.many.templateClauses({
        from: r.templates.id,
        to: r.templateClauses.templateId,
      }),
      versions: r.many.templateVersions({
        from: r.templates.id,
        to: r.templateVersions.templateId,
      }),
    },
    templateVersions: {
      template: r.one.templates({
        from: r.templateVersions.templateId,
        to: r.templates.id,
      }),
    },
    billingCodes: {
      workspace: r.one.workspaces({
        from: r.billingCodes.workspaceId,
        to: r.workspaces.id,
      }),
    },
    sellerProfiles: {},
    settlementAccounts: {},
    numberSeries: {},
    numberSeriesAllocations: {},
    numberSeriesCounters: {},
    timeEntries: {
      workspace: r.one.workspaces({
        from: r.timeEntries.workspaceId,
        to: r.workspaces.id,
      }),
      workItem: r.one.entities({
        from: r.timeEntries.workItemId,
        to: r.entities.id,
      }),
      invoice: r.one.invoices({
        from: r.timeEntries.invoiceId,
        to: r.invoices.id,
      }),
    },
    billingArrangements: {
      workspace: r.one.workspaces({
        from: r.billingArrangements.workspaceId,
        to: r.workspaces.id,
      }),
    },
    rateTables: {
      workspace: r.one.workspaces({
        from: r.rateTables.workspaceId,
        to: r.workspaces.id,
      }),
      entries: r.many.rateEntries({
        from: r.rateTables.id,
        to: r.rateEntries.rateTableId,
      }),
    },
    rateEntries: {
      rateTable: r.one.rateTables({
        from: r.rateEntries.rateTableId,
        to: r.rateTables.id,
      }),
    },
    expenses: {
      workspace: r.one.workspaces({
        from: r.expenses.workspaceId,
        to: r.workspaces.id,
      }),
      matter: r.one.entities({
        from: r.expenses.matterId,
        to: r.entities.id,
      }),
      invoice: r.one.invoices({
        from: r.expenses.invoiceId,
        to: r.invoices.id,
      }),
    },
    invoices: {
      workspace: r.one.workspaces({
        from: r.invoices.workspaceId,
        to: r.workspaces.id,
      }),
      timeEntries: r.many.timeEntries({
        from: r.invoices.id,
        to: r.timeEntries.invoiceId,
      }),
      expenses: r.many.expenses({
        from: r.invoices.id,
        to: r.expenses.invoiceId,
      }),
      lines: r.many.invoiceLines({
        from: r.invoices.id,
        to: r.invoiceLines.invoiceId,
      }),
      payments: r.many.invoicePayments({
        from: r.invoices.id,
        to: r.invoicePayments.invoiceId,
      }),
      advanceDeductions: r.many.invoiceAdvanceDeductions({
        from: r.invoices.id,
        to: r.invoiceAdvanceDeductions.invoiceId,
        alias: "final_invoice_deductions",
      }),
      deductedBy: r.many.invoiceAdvanceDeductions({
        from: r.invoices.id,
        to: r.invoiceAdvanceDeductions.advanceInvoiceId,
        alias: "advance_invoice_deductions",
      }),
    },
    invoiceAdvanceDeductions: {
      invoice: r.one.invoices({
        from: r.invoiceAdvanceDeductions.invoiceId,
        to: r.invoices.id,
        alias: "final_invoice_deductions",
      }),
      advance: r.one.invoices({
        from: r.invoiceAdvanceDeductions.advanceInvoiceId,
        to: r.invoices.id,
        alias: "advance_invoice_deductions",
      }),
    },
    invoicePayments: {
      invoice: r.one.invoices({
        from: r.invoicePayments.invoiceId,
        to: r.invoices.id,
      }),
    },
    invoiceLines: {
      workspace: r.one.workspaces({
        from: r.invoiceLines.workspaceId,
        to: r.workspaces.id,
      }),
      invoice: r.one.invoices({
        from: r.invoiceLines.invoiceId,
        to: r.invoices.id,
      }),
    },
    invoiceSends: {},
    matterCounters: {},
    documentCounters: {},
    documentReferenceCounters: {},
    organizationSettings: {},
    chatRunOnUserChoices: {},
    citationStyleUserChoices: {},
    organizationToolCredentials: {},
    businessRegistryCredentials: {},
    anonymizationAllowlistEntries: {},
    anonymizationBlacklistEntries: {},
    clauseCategories: {
      parent: r.one.clauseCategories({
        from: r.clauseCategories.parentId,
        to: r.clauseCategories.id,
        alias: "categoryParent",
      }),
      children: r.many.clauseCategories({
        from: r.clauseCategories.id,
        to: r.clauseCategories.parentId,
        alias: "categoryParent",
      }),
      clauses: r.many.clauses({
        from: r.clauseCategories.id,
        to: r.clauses.categoryId,
      }),
    },
    clauses: {
      category: r.one.clauseCategories({
        from: r.clauses.categoryId,
        to: r.clauseCategories.id,
      }),
      variants: r.many.clauseVariants({
        from: r.clauses.id,
        to: r.clauseVariants.clauseId,
      }),
      versions: r.many.clauseVersions({
        from: r.clauses.id,
        to: r.clauseVersions.clauseId,
      }),
      createdByUser: r.one.user({
        from: r.clauses.createdBy,
        to: r.user.id,
      }),
    },
    clauseVariants: {
      clause: r.one.clauses({
        from: r.clauseVariants.clauseId,
        to: r.clauses.id,
      }),
    },
    clauseVersions: {
      clause: r.one.clauses({
        from: r.clauseVersions.clauseId,
        to: r.clauses.id,
      }),
    },
    templateCategories: {
      parent: r.one.templateCategories({
        from: r.templateCategories.parentId,
        to: r.templateCategories.id,
        alias: "templateCategoryParent",
      }),
      children: r.many.templateCategories({
        from: r.templateCategories.id,
        to: r.templateCategories.parentId,
        alias: "templateCategoryParent",
      }),
      templates: r.many.templates({
        from: r.templateCategories.id,
        to: r.templates.categoryId,
      }),
    },
    templateFills: {
      template: r.one.templates({
        from: r.templateFills.templateId,
        to: r.templates.id,
      }),
      user: r.one.user({
        from: r.templateFills.userId,
        to: r.user.id,
      }),
    },
    templateClauses: {
      template: r.one.templates({
        from: r.templateClauses.templateId,
        to: r.templates.id,
      }),
      clause: r.one.clauses({
        from: r.templateClauses.clauseId,
        to: r.clauses.id,
      }),
      clauseVariant: r.one.clauseVariants({
        from: r.templateClauses.clauseVariantId,
        to: r.clauseVariants.id,
      }),
      clauseVersion: r.one.clauseVersions({
        from: r.templateClauses.clauseVersionId,
        to: r.clauseVersions.id,
      }),
    },
    searchDocuments: {
      entity: r.one.entities({
        from: r.searchDocuments.entityId,
        to: r.entities.id,
      }),
      workspace: r.one.workspaces({
        from: r.searchDocuments.workspaceId,
        to: r.workspaces.id,
      }),
    },
    documentCitations: {},
    extractedContent: {
      citations: r.many.documentCitations({
        from: [
          r.extractedContent.entityId,
          r.extractedContent.workspaceId,
          r.extractedContent.extractedAt,
        ],
        to: [
          r.documentCitations.entityId,
          r.documentCitations.workspaceId,
          r.documentCitations.extractedAt,
        ],
      }),
      entity: r.one.entities({
        from: r.extractedContent.entityId,
        to: r.entities.id,
      }),
    },
    documentProcessingRuns: {},
    caseLawSources: {},
    caseLawDecisionSourceIdentities: {
      source: r.one.caseLawSources({
        from: r.caseLawDecisionSourceIdentities.sourceId,
        to: r.caseLawSources.id,
      }),
    },
    caseLawDecisionIdentifiers: {
      decision: r.one.caseLawDecisions({
        from: r.caseLawDecisionIdentifiers.decisionId,
        to: r.caseLawDecisions.id,
      }),
    },
    caseLawDecisions: {
      source: r.one.caseLawSources({
        from: r.caseLawDecisions.sourceId,
        to: r.caseLawSources.id,
      }),
      citationsFrom: r.many.caseLawCitations({
        from: r.caseLawDecisions.id,
        to: r.caseLawCitations.citingDecisionId,
      }),
      citationsTo: r.many.caseLawCitations({
        from: r.caseLawDecisions.id,
        to: r.caseLawCitations.citedDecisionId,
      }),
      identifiers: r.many.caseLawDecisionIdentifiers({
        from: r.caseLawDecisions.id,
        to: r.caseLawDecisionIdentifiers.decisionId,
      }),
      searchDocument: r.one.caseLawSearchDocuments({
        from: r.caseLawDecisions.id,
        to: r.caseLawSearchDocuments.decisionId,
      }),
    },
    caseLawCitations: {
      citingDecision: r.one.caseLawDecisions({
        from: r.caseLawCitations.citingDecisionId,
        to: r.caseLawDecisions.id,
      }),
      citedDecision: r.one.caseLawDecisions({
        from: r.caseLawCitations.citedDecisionId,
        to: r.caseLawDecisions.id,
      }),
      polarityRule: r.one.caseLawPolarityRules({
        from: r.caseLawCitations.polarityRuleId,
        to: r.caseLawPolarityRules.id,
      }),
    },
    caseLawPolarityRules: {},
    caseLawCourtWeights: {},
    caseLawCourtDirectoryRanks: {},
    caseLawFtsConfigs: {},
    caseLawMatterLinks: {
      decision: r.one.caseLawDecisions({
        from: r.caseLawMatterLinks.decisionId,
        to: r.caseLawDecisions.id,
      }),
      workspace: r.one.workspaces({
        from: r.caseLawMatterLinks.workspaceId,
        to: r.workspaces.id,
      }),
      linkedByUser: r.one.user({
        from: r.caseLawMatterLinks.linkedBy,
        to: r.user.id,
      }),
    },
    caseLawSearchDocuments: {
      decision: r.one.caseLawDecisions({
        from: r.caseLawSearchDocuments.decisionId,
        to: r.caseLawDecisions.id,
      }),
    },
    caseLawIngestionEvents: {
      source: r.one.caseLawSources({
        from: r.caseLawIngestionEvents.sourceId,
        to: r.caseLawSources.id,
      }),
    },
    caseLawIngestionFailures: {
      source: r.one.caseLawSources({
        from: r.caseLawIngestionFailures.sourceId,
        to: r.caseLawSources.id,
      }),
    },
    chatThreads: {
      workspace: r.one.workspaces({
        from: r.chatThreads.workspaceId,
        to: r.workspaces.id,
      }),
      messages: r.many.chatMessages({
        from: r.chatThreads.id,
        to: r.chatMessages.threadId,
      }),
      turns: r.many.chatTurns({
        from: r.chatThreads.id,
        to: r.chatTurns.threadId,
      }),
      compactions: r.many.chatThreadCompactions({
        from: r.chatThreads.id,
        to: r.chatThreadCompactions.threadId,
      }),
      fileChatThread: r.one.fileChatThreads({
        from: r.chatThreads.id,
        to: r.fileChatThreads.chatThreadId,
      }),
      messageSearchDocuments: r.many.chatMessageSearchDocuments({
        from: r.chatThreads.id,
        to: r.chatMessageSearchDocuments.threadId,
      }),
      searchDocument: r.one.chatThreadSearchDocuments({
        from: r.chatThreads.id,
        to: r.chatThreadSearchDocuments.threadId,
      }),
      userFiles: r.many.userFiles({
        from: r.chatThreads.id,
        to: r.userFiles.threadId,
      }),
    },
    chatMessages: {
      revisions: r.many.chatMessageRevisions({
        from: r.chatMessages.id,
        to: r.chatMessageRevisions.messageId,
      }),
      thread: r.one.chatThreads({
        from: r.chatMessages.threadId,
        to: r.chatThreads.id,
      }),
      workspace: r.one.workspaces({
        from: r.chatMessages.workspaceId,
        to: r.workspaces.id,
      }),
      searchDocument: r.one.chatMessageSearchDocuments({
        from: r.chatMessages.id,
        to: r.chatMessageSearchDocuments.messageId,
      }),
      initiatedTurns: r.many.chatTurns({
        from: r.chatMessages.id,
        to: r.chatTurns.userMessageId,
        alias: "chatTurnUserMessage",
      }),
      completedTurns: r.many.chatTurns({
        from: r.chatMessages.id,
        to: r.chatTurns.assistantMessageId,
        alias: "chatTurnAssistantMessage",
      }),
    },
    chatMessageRevisions: {
      message: r.one.chatMessages({
        from: r.chatMessageRevisions.messageId,
        to: r.chatMessages.id,
      }),
      thread: r.one.chatThreads({
        from: r.chatMessageRevisions.threadId,
        to: r.chatThreads.id,
      }),
      workspace: r.one.workspaces({
        from: r.chatMessageRevisions.workspaceId,
        to: r.workspaces.id,
      }),
      creator: r.one.user({
        from: r.chatMessageRevisions.createdBy,
        to: r.user.id,
      }),
    },
    chatTurns: {
      thread: r.one.chatThreads({
        from: r.chatTurns.threadId,
        to: r.chatThreads.id,
      }),
      workspace: r.one.workspaces({
        from: r.chatTurns.workspaceId,
        to: r.workspaces.id,
      }),
      user: r.one.user({
        from: r.chatTurns.userId,
        to: r.user.id,
      }),
      userMessage: r.one.chatMessages({
        from: r.chatTurns.userMessageId,
        to: r.chatMessages.id,
        alias: "chatTurnUserMessage",
      }),
      assistantMessage: r.one.chatMessages({
        from: r.chatTurns.assistantMessageId,
        to: r.chatMessages.id,
        alias: "chatTurnAssistantMessage",
      }),
    },
    chatMessageSearchDocuments: {
      message: r.one.chatMessages({
        from: r.chatMessageSearchDocuments.messageId,
        to: r.chatMessages.id,
      }),
      thread: r.one.chatThreads({
        from: r.chatMessageSearchDocuments.threadId,
        to: r.chatThreads.id,
      }),
    },
    chatThreadCompactions: {
      thread: r.one.chatThreads({
        from: r.chatThreadCompactions.threadId,
        to: r.chatThreads.id,
      }),
    },
    chatThreadSearchDocuments: {
      thread: r.one.chatThreads({
        from: r.chatThreadSearchDocuments.threadId,
        to: r.chatThreads.id,
      }),
    },
    fileChatThreads: {
      thread: r.one.chatThreads({
        from: r.fileChatThreads.chatThreadId,
        to: r.chatThreads.id,
      }),
      workspace: r.one.workspaces({
        from: r.fileChatThreads.workspaceId,
        to: r.workspaces.id,
      }),
      entity: r.one.entities({
        from: r.fileChatThreads.entityId,
        to: r.entities.id,
      }),
      field: r.one.fields({
        from: r.fileChatThreads.fieldId,
        to: r.fields.id,
      }),
    },
    templateChatThreads: {
      thread: r.one.chatThreads({
        from: r.templateChatThreads.chatThreadId,
        to: r.chatThreads.id,
      }),
      template: r.one.templates({
        from: r.templateChatThreads.templateId,
        to: r.templates.id,
      }),
    },
    mcpConnectors: {
      oauthClients: r.many.mcpOAuthClients({
        from: r.mcpConnectors.id,
        to: r.mcpOAuthClients.connectorId,
      }),
      userConnections: r.many.mcpUserConnections({
        from: r.mcpConnectors.id,
        to: r.mcpUserConnections.connectorId,
      }),
      oauthStates: r.many.mcpOAuthState({
        from: r.mcpConnectors.id,
        to: r.mcpOAuthState.connectorId,
      }),
    },
    mcpOAuthClients: {
      connector: r.one.mcpConnectors({
        from: r.mcpOAuthClients.connectorId,
        to: r.mcpConnectors.id,
      }),
    },
    mcpUserConnections: {
      connector: r.one.mcpConnectors({
        from: r.mcpUserConnections.connectorId,
        to: r.mcpConnectors.id,
      }),
      user: r.one.user({
        from: r.mcpUserConnections.userId,
        to: r.user.id,
      }),
    },
    mcpOAuthState: {
      connector: r.one.mcpConnectors({
        from: r.mcpOAuthState.connectorId,
        to: r.mcpConnectors.id,
      }),
      user: r.one.user({
        from: r.mcpOAuthState.userId,
        to: r.user.id,
      }),
    },
    workspaceViews: {
      workspace: r.one.workspaces({
        from: r.workspaceViews.workspaceId,
        to: r.workspaces.id,
      }),
    },
    workspaceViewTemplates: {
      user: r.one.user({
        from: r.workspaceViewTemplates.userId,
        to: r.user.id,
      }),
    },
    agentSkills: {
      user: r.one.user({
        from: r.agentSkills.userId,
        to: r.user.id,
      }),
      resources: r.many.agentSkillResources({
        from: r.agentSkills.id,
        to: r.agentSkillResources.skillId,
      }),
    },
    agentSkillResources: {
      skill: r.one.agentSkills({
        from: r.agentSkillResources.skillId,
        to: r.agentSkills.id,
      }),
    },
    savedSearches: {
      user: r.one.user({
        from: r.savedSearches.userId,
        to: r.user.id,
      }),
    },
    entityViews: {
      user: r.one.user({ from: r.entityViews.userId, to: r.user.id }),
    },
  }),
);
