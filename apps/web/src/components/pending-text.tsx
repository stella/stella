import { createContext, use } from "react";
import type { PropsWithChildren } from "react";

import { useTranslations } from "use-intl";
import { createFormatter, type DateTimeFormatOptions } from "use-intl/core";

import { parsePlainDate } from "@stll/time";
import { FaceLabelPending } from "@stll/ui/control-face";
import { InlineSkeleton } from "@stll/ui/skeleton";
import { cn } from "@stll/ui/utils";

// Whether the app's intl is mounted above. A pending view also renders where
// it is not (the server's cold-load paint, the locale gate), so it may not
// call `useTranslations` itself.
const RowsLabelContext = createContext<
  ReturnType<typeof usePendingTextLabel> | undefined
>(undefined);

export const useRowsLabel = () => use(RowsLabelContext) ?? skeletonLabel;
const skeletonLabel = () => ({ type: "skeleton" }) as const;

const PendingIntlContext = createContext<
  ReturnType<typeof createFormatter> | undefined
>(undefined);

/**
 * Whether the app's intl is mounted above, for a label `PendingText` cannot
 * name (a frame's nav label): render its text only then.
 */
export const useIntlMounted = (): boolean =>
  use(PendingIntlContext) !== undefined;

/** Marks the subtree where the app's intl provider has its messages. */
export const PendingTextIntlScope = ({
  children,
  formattingLocale,
}: PropsWithChildren<{ formattingLocale: string }>) => {
  const formatter = createFormatter({
    locale: formattingLocale,
    timeZone: "UTC",
  });
  const label = usePendingTextLabel();
  return (
    <PendingIntlContext value={formatter}>
      <RowsLabelContext value={label}>{children}</RowsLabelContext>
    </PendingIntlContext>
  );
};

/**
 * Draws the labels under it as bars while `withheld`, for names the member may
 * turn out not to be shown.
 */
export const PendingNamesScope = ({
  children,
  withheld,
}: PropsWithChildren<{ withheld: boolean }>) => {
  const formatter = use(PendingIntlContext);
  const label = use(RowsLabelContext);
  return (
    <PendingIntlContext value={withheld ? undefined : formatter}>
      <RowsLabelContext value={withheld ? undefined : label}>
        {children}
      </RowsLabelContext>
    </PendingIntlContext>
  );
};

// The static labels pending views show. A closed union keeps the
// translator's key type small (`t` checks each one is a real message); a
// page adds its labels here as it gains a pending view.
type PendingTextMessageKey =
  | "admin.ai"
  | "admin.auditArchiveDescription"
  | "admin.deleteConsequence"
  | "admin.deleteOrganization"
  | "admin.general"
  | "admin.leaveDescription"
  | "admin.leaveOrganization"
  | "admin.modelsAndProviders"
  | "admin.organizationId"
  | "admin.planAndUsage"
  | "admin.toolsDescription"
  | "agentClaim.access"
  | "agentClaim.accessReadSearch"
  | "agentClaim.approve"
  | "agentClaim.codeLabel"
  | "agentClaim.codePlaceholder"
  | "agentClaim.description"
  | "agentClaim.title"
  | "agentSetup.addressLabel"
  | "agentSetup.copy"
  | "agentSetup.description"
  | "agentSetup.pasteHint"
  | "agentSetup.selfSetupHint"
  | "agentSetup.title"
  | "appearance.calendar"
  | "appearance.numbers"
  | "appearance.regionalFormat"
  | "appearance.weekStart"
  | "auth.chooseOrganization"
  | "auth.continueWithEmail"
  | "auth.emailConfirmation.title"
  | "auth.emailPlaceholder"
  | "auth.error.generic"
  | "auth.error.providerUnavailable"
  | "auth.error.title"
  | "auth.handoffTitle"
  | "auth.professionalUse.title"
  | "auth.professionalUseStatement"
  | "chat.webSearch.sources"
  | "common.you"
  | "feedback.whatHappened"
  | "session.reauthenticationRequired"
  | "auth.selectOrganization"
  | "session.signIn"
  | "auth.signInBeforeInvitation"
  | "auth.subtitle"
  | "auth.twoFactor.enterAuthenticatorCode"
  | "auth.twoFactor.title"
  | "auth.twoFactor.useBackupCode"
  | "auth.useDifferentEmail"
  | "bilingualTranslate.rows.title"
  | "billing.addEntry"
  | "billing.amount"
  | "billing.approval.everyone"
  | "billing.approval.myTime"
  | "billing.approval.returnComment"
  | "billing.approval.timeEntries"
  | "billing.approval.title"
  | "billing.approve"
  | "billing.codes.manageCodes"
  | "billing.codes.teamCodes"
  | "billing.codes.teamCodesDescription"
  | "billing.hours"
  | "billing.invoiceComposer.billedHours"
  | "billing.invoiceComposer.continueToDetails"
  | "billing.invoiceComposer.include"
  | "billing.invoiceComposer.noCharge"
  | "billing.invoiceComposer.rate"
  | "billing.invoiceComposer.steps.issue"
  | "billing.invoiceComposer.steps.items"
  | "billing.invoiceComposer.timeEntries"
  | "billing.invoiceComposer.title"
  | "billing.invoices.createInvoice"
  | "billing.invoices.dueDate"
  | "billing.invoices.invoiceDate"
  | "billing.invoices.invoiceDetail"
  | "billing.invoices.invoiceNumber"
  | "billing.invoices.linkedTimeEntries"
  | "billing.invoices.totalAmount"
  | "billing.narrative"
  | "billing.numberSeries.add"
  | "billing.numberSeries.description"
  | "billing.numberSeries.title"
  | "billing.rates.onlyDefaultCardApplies"
  | "billing.rates.rateCardSectionDescription"
  | "billing.rates.rateCards"
  | "billing.rates.rates"
  | "billing.revertToDraft"
  | "billing.sellerProfiles.add"
  | "billing.sellerProfiles.defaultCurrency"
  | "billing.sellerProfiles.description"
  | "billing.sellerProfiles.legalName"
  | "billing.sellerProfiles.title"
  | "billing.timeReport.privacy"
  | "billing.timeReport.title"
  | "billing.timeReport.total"
  | "billing.timesheets"
  | "billing.vatRates.add"
  | "billing.vatRates.addCzechia"
  | "billing.vatRates.addSlovakia"
  | "billing.vatRates.code"
  | "billing.vatRates.description"
  | "billing.vatRates.name"
  | "billing.vatRates.rate"
  | "billing.vatRates.title"
  | "billing.vatRates.validFrom"
  | "billing.vatRates.validTo"
  | "capabilityActions.openSettings"
  | "caseLaw.columns.caseNumber"
  | "caseLaw.columns.citedBy"
  | "caseLaw.columns.headnote"
  | "caseLaw.columns.summary"
  | "caseLaw.corpusStatus.newLast7Days"
  | "caseLaw.coverage.completeness"
  | "caseLaw.coverage.countryNavigation"
  | "caseLaw.coverage.sourcesCurrent"
  | "caseLaw.coverage.title"
  | "caseLaw.pagination.perPage"
  | "caseLaw.searchPlaceholder"
  | "caseLaw.viewer.appealReviews.title"
  | "catalogue.addCustom"
  | "catalogue.cost.free"
  | "catalogue.filter.mcps"
  | "catalogue.filter.skills"
  | "catalogue.setup.none"
  | "chat.composerMenu.context"
  | "chat.greeting"
  | "chat.history.search"
  | "chat.landing.recentChats"
  | "chat.landing.skills"
  | "chat.newChat"
  | "chat.placeholder"
  | "chat.share.action"
  | "clauses.allClauses"
  | "clauses.createClause"
  | "clauses.export"
  | "clauses.searchPlaceholder"
  | "common.accept"
  | "common.action"
  | "common.actions"
  | "common.active"
  | "common.add"
  | "common.advanced"
  | "common.all"
  | "common.anonymizationLabels.miscellaneous"
  | "common.anonymizationLabels.person"
  | "common.askInChat"
  | "common.assignee"
  | "common.author"
  | "common.back"
  | "common.cancel"
  | "common.caseLaw"
  | "common.catalogue"
  | "common.category"
  | "common.chooseFile"
  | "common.clauses"
  | "common.clearDate"
  | "common.columns"
  | "common.confirm"
  | "common.copied"
  | "common.copy"
  | "common.country"
  | "common.court"
  | "common.createCategory"
  | "common.date"
  | "common.decisions"
  | "common.decline"
  | "common.description"
  | "common.details"
  | "common.displayName"
  | "common.document"
  | "common.documents"
  | "common.done"
  | "common.download"
  | "common.email"
  | "common.expenses"
  | "common.files"
  | "common.filter"
  | "common.filters"
  | "common.folder"
  | "common.history"
  | "common.import"
  | "common.invite"
  | "common.invoices"
  | "common.kind"
  | "common.language"
  | "common.lastUpdated"
  | "common.loading"
  | "common.logTime"
  | "common.matter"
  | "common.matters"
  | "common.members"
  | "common.name"
  | "common.newMatter"
  | "common.next"
  | "common.none"
  | "common.notes"
  | "common.organization"
  | "common.organizationName"
  | "common.organizations"
  | "common.playbooks"
  | "common.preview"
  | "common.previous"
  | "common.profile"
  | "common.reference"
  | "common.remove"
  | "common.role"
  | "common.save"
  | "common.saveChanges"
  | "common.search"
  | "common.selectDate"
  | "common.settings"
  | "common.showAll"
  | "common.showDetails"
  | "common.signOut"
  | "common.sort"
  | "common.source"
  | "common.stale"
  | "common.start"
  | "common.status"
  | "common.taxId"
  | "common.timeBilling"
  | "common.today"
  | "common.tryAgain"
  | "common.type"
  | "common.uncategorized"
  | "common.user"
  | "common.vatId"
  | "common.verify"
  | "common.version"
  | "common.whenToUse"
  | "common.workflows"
  | "consent.allow"
  | "consent.connectionDuration"
  | "consent.useAnotherAccount"
  | "contacts.attorneys.originating"
  | "contacts.attorneys.responsible"
  | "contacts.attorneys.title"
  | "contacts.billing.title"
  | "contacts.columns.phone"
  | "contacts.communication.dataBoxPlaceholder"
  | "contacts.communication.title"
  | "contacts.customFields.title"
  | "contacts.deleteContact"
  | "contacts.fields.firstName"
  | "contacts.fields.lastName"
  | "contacts.fields.middleName"
  | "contacts.fields.paymentTermDays"
  | "contacts.fields.prefix"
  | "contacts.fields.registrationNumber"
  | "contacts.fields.suffix"
  | "contacts.fields.vatPayer"
  | "contacts.filterPersons"
  | "contacts.importStudio.dropFile"
  | "contacts.importStudio.stepMap"
  | "contacts.importStudio.stepUpload"
  | "contacts.importStudio.supportedFiles"
  | "contacts.importStudio.title"
  | "contacts.newContact"
  | "contacts.personalDetails"
  | "contacts.search"
  | "contacts.title"
  | "contacts.type.organization"
  | "contacts.type.person"
  | "correspondence.backToList"
  | "correspondence.deliveryAuthentication"
  | "correspondence.markHandled"
  | "correspondence.markNew"
  | "correspondence.receivedAt"
  | "emailUnsubscribe.confirmAction"
  | "emailUnsubscribe.confirmAllAction"
  | "emailUnsubscribe.confirmTitle"
  | "emailViewer.bodyTitle"
  | "emailViewer.to"
  | "flows.createFlow"
  | "flows.runs.history"
  | "flows.runs.launch"
  | "flows.runs.selectFlow"
  | "flows.steps.instructions"
  | "folio.listsGroup"
  | "guidance.notCaseLaw"
  | "inspector.matterPicker.allMatters"
  | "inspector.review.searchPlaybooks"
  | "knowledge.agentSkills.availabilityFixedHelp"
  | "knowledge.agentSkills.availabilityLabel"
  | "knowledge.agentSkills.create.checks"
  | "knowledge.agentSkills.create.skillLanguage"
  | "knowledge.agentSkills.howItRuns"
  | "knowledge.agentSkills.newSkill"
  | "knowledge.catalogue.addToLibrary"
  | "knowledge.library.kinds.clauses.description"
  | "knowledge.library.kinds.playbooks.description"
  | "knowledge.library.kinds.skills.description"
  | "knowledge.library.kinds.styles.description"
  | "knowledge.library.kinds.styles.title"
  | "knowledge.library.kinds.templates.description"
  | "knowledge.library.mostUsed"
  | "knowledge.library.new"
  | "knowledge.library.searchPlaceholder"
  | "knowledge.mcp.callbackConnectedDescription"
  | "knowledge.mcp.callbackConnectedTitle"
  | "knowledge.mcp.callbackFailedDescription"
  | "knowledge.mcp.callbackFailedTitle"
  | "knowledge.mcp.openTools"
  | "knowledge.playbooks.all"
  | "knowledge.playbooks.allDescription"
  | "knowledge.playbooks.createPlaybook"
  | "knowledge.playbooks.recommended"
  | "knowledge.playbooks.recommendedDescription"
  | "knowledge.playbooks.review.run"
  | "internalLibrary.description"
  | "internalLibrary.title"
  | "knowledge.sections.clauses.description"
  | "knowledge.sections.playbooks.description"
  | "knowledge.sections.templates.description"
  | "knowledge.sections.skills.title"
  | "knowledge.sections.templates.title"
  | "knowledge.sections.tools.description"
  | "knowledge.sections.tools.title"
  | "knowledge.sections.workflows.description"
  | "knowledge.skills.commandHelp"
  | "knowledge.skills.commandLabel"
  | "knowledge.skills.commandPlaceholder"
  | "lawHome.prompt"
  | "lawHome.recent"
  | "lawHome.signals"
  | "lawHome.topCourts"
  | "memory.pageTitle"
  | "memory.searchPlaceholder"
  | "memory.tabs.firm"
  | "memory.tabs.matter"
  | "memory.tabs.mine"
  | "memory.useInAnswers"
  | "memory.useInAnswersDescription"
  | "memory.views.archived"
  | "navigation.chat"
  | "navigation.knowledge"
  | "navigation.search"
  | "navigation.shortcutsDialog.title"
  | "notifications.preferences.channel.inApp"
  | "notifications.preferences.channel.push"
  | "notifications.preferences.kinds.announcement.title"
  | "notifications.preferences.kinds.comment.title"
  | "notifications.preferences.kinds.flowRunAwaitingApproval.title"
  | "notifications.preferences.kinds.flowRunCompleted.title"
  | "notifications.preferences.kinds.flowRunFailed.title"
  | "notifications.preferences.kinds.localRunLimitReset.title"
  | "notifications.preferences.kinds.mention.title"
  | "notifications.preferences.kinds.reportExportFailed.title"
  | "notifications.preferences.kinds.reportExportSucceeded.title"
  | "notifications.preferences.kinds.taskAssigned.title"
  | "notifications.preferences.thisBrowser"
  | "notifications.title"
  | "onboarding.appsSubtitle"
  | "onboarding.appsTitle"
  | "onboarding.catalogueDetailAbout"
  | "onboarding.catalogueDetailLicense"
  | "onboarding.catalogueSearchPlaceholder"
  | "onboarding.continue"
  | "onboarding.orgNameLabel"
  | "onboarding.orgNamePlaceholder"
  | "onboarding.orgReason"
  | "onboarding.orgSubtitle"
  | "onboarding.orgTitle"
  | "onboarding.stepAi"
  | "onboarding.stepApps"
  | "onboarding.stepCountries"
  | "onboarding.stepOrganization"
  | "onboarding.stepTeam"
  | "organization.aiConfig.addProvider"
  | "organization.aiConfig.apiKey"
  | "organization.aiConfig.apiKeyPlaceholder"
  | "organization.aiConfig.configure"
  | "organization.aiConfig.providersPanel"
  | "organization.aiConfig.replaceKey"
  | "organization.aiInstructions.title"
  | "organization.aiInstructions.summary"
  | "organization.documentNaming.pattern"
  | "organization.invitations.expires"
  | "organization.invitations.invited"
  | "organization.matterNumber.nextPreview"
  | "organization.matterNumber.padding"
  | "organization.matterNumber.paddingDescription"
  | "organization.matterNumber.pattern"
  | "organization.matterNumber.showInTitle"
  | "organization.matterNumber.showInTitleDescription"
  | "organization.members.billingAccess"
  | "organization.members.aiClients"
  | "organization.members.joined"
  | "organization.roles.member"
  | "publicTools.addSkill"
  | "publicTools.addToStella"
  | "publicTools.content"
  | "publicTools.contribute.form.authorLabel"
  | "publicTools.contribute.form.authorUrlLabel"
  | "publicTools.contribute.form.costLabel"
  | "publicTools.contribute.form.intro"
  | "publicTools.contribute.form.licenseLabel"
  | "publicTools.contribute.form.name"
  | "publicTools.contribute.form.setupLabel"
  | "publicTools.contribute.form.slugHint"
  | "publicTools.contribute.form.slugLabel"
  | "publicTools.contribute.form.title"
  | "publicTools.contribute.intro"
  | "publicTools.contribute.title"
  | "publicTools.discovery.allBody"
  | "publicTools.discovery.allTitle"
  | "publicTools.discovery.aresBody"
  | "publicTools.discovery.contractReviewBody"
  | "publicTools.discovery.exampleReview"
  | "publicTools.discovery.featuredTitle"
  | "publicTools.discovery.fromCommunity"
  | "publicTools.discovery.groups.dataSources"
  | "publicTools.discovery.groups.dataSourcesBody"
  | "publicTools.discovery.groups.included"
  | "publicTools.discovery.groups.includedBody"
  | "publicTools.discovery.groups.skillsBody"
  | "publicTools.discovery.heroBody"
  | "publicTools.discovery.heroTitle"
  | "publicTools.discovery.howTitle"
  | "publicTools.discovery.jurisRankBody"
  | "publicTools.discovery.openSkill"
  | "publicTools.discovery.review.aligned"
  | "publicTools.discovery.review.governingLaw"
  | "publicTools.discovery.review.liabilityCap"
  | "publicTools.discovery.review.missing"
  | "publicTools.discovery.review.outsidePlaybook"
  | "publicTools.discovery.review.termination"
  | "publicTools.discovery.searchPlaceholder"
  | "publicTools.discovery.tasks.prepareDocuments"
  | "publicTools.discovery.tasks.protectClientData"
  | "publicTools.discovery.tasks.researchPrecedents"
  | "publicTools.discovery.tasks.reviewAgreements"
  | "publicTools.discovery.tasks.verifyOrganizations"
  | "publicTools.discovery.tasksTitle"
  | "search.dateFrom"
  | "search.dateTo"
  | "search.kinds.link"
  | "search.kinds.message"
  | "search.kinds.task"
  | "search.timeFilterCustom"
  | "settings.account.beta"
  | "settings.account.betaActivity"
  | "settings.account.betaActivityDescription"
  | "settings.account.betaInbox"
  | "settings.account.betaInboxDescription"
  | "settings.account.betaLocalAgents"
  | "settings.account.betaLocalAgentsDescription"
  | "settings.account.betaTimeBillingDescription"
  | "settings.account.chatNotifications"
  | "settings.account.chatNotificationsDescription"
  | "settings.account.chatTechnicalDetails"
  | "settings.account.chatTechnicalDetailsDescription"
  | "settings.account.checkCitationsWhileWriting"
  | "settings.account.checkCitationsWhileWritingDescription"
  | "settings.account.dangerZone"
  | "settings.account.deleteAccount"
  | "settings.account.deleteAccountWarning"
  | "settings.account.displayNameDescription"
  | "settings.account.personalDataExportDescription"
  | "settings.account.personalDataExportTitle"
  | "settings.account.preferredName"
  | "settings.account.preferredNameDescription"
  | "settings.account.security.description"
  | "settings.account.security.desktopApp"
  | "settings.account.security.emails.title"
  | "settings.account.security.emails.description"
  | "settings.account.security.yourData"
  | "settings.account.security.devicesTitle"
  | "settings.account.security.title"
  | "settings.account.signInMethods.title"
  | "settings.account.localePreferences"
  | "settings.account.timezoneDescription"
  | "settings.account.title"
  | "settings.account.twoFactor.description"
  | "settings.account.twoFactor.authenticatorApp"
  | "settings.account.wordEditShortcut"
  | "settings.account.wordEditShortcutDescription"
  | "settings.connections.connectedAppsDescription"
  | "settings.connections.connectedAppsTitle"
  | "settings.connections.integrationsDescription"
  | "settings.connections.integrationsTitle"
  | "settings.connections.searchPlaceholder"
  | "settings.connections.title"
  | "settings.menu.billing"
  | "settings.menu.mattersAndDocuments"
  | "settings.menu.numbersAndTypes"
  | "settings.menu.search"
  | "settings.menu.signIn"
  | "settings.menu.signingIn"
  | "settings.menu.vocabulary"
  | "settings.menu.whereFilesLive"
  | "settings.menu.yourFirm"
  | "settings.organization.aiPage.addKey"
  | "settings.organization.aiPage.behaviour"
  | "settings.organization.aiPage.runs"
  | "settings.organization.aiPage.services"
  | "settings.organization.anonymization.addPlaceholder"
  | "settings.organization.anonymization.listDescription"
  | "settings.organization.anonymization.listTitle"
  | "settings.organization.anonymization.title"
  | "settings.organization.citationStyle.title"
  | "settings.organization.dictation.description"
  | "settings.organization.dictation.title"
  | "settings.organization.dictation.wordsTitle"
  | "settings.organization.auditLogs"
  | "settings.organization.auditLogsAnyone"
  | "settings.organization.auditLogsExport"
  | "settings.organization.auditLogsMoreFilters"
  | "settings.organization.auditLogsPerformer"
  | "settings.organization.auditLogsPerformerPeople"
  | "settings.organization.billingDrafts.title"
  | "settings.organization.billingDrafts.consent"
  | "settings.organization.billingDrafts.toggle"
  | "settings.organization.dataBoxes.description"
  | "settings.organization.dataBoxes.title"
  | "settings.organization.desktopAIActions.summary"
  | "settings.organization.desktopAIActions.title"
  | "settings.organization.documentProcessing.description"
  | "settings.organization.documentProcessing.title"
  | "settings.organization.documentTypes.addPlaceholder"
  | "settings.organization.documentTypes.description"
  | "settings.organization.documentTypes.title"
  | "settings.organization.matterNumbering"
  | "settings.organization.memoryExtraction.title"
  | "settings.organization.memoryExtraction.summary"
  | "settings.organization.organizationIdHint"
  | "settings.organization.slug.title"
  | "settings.organization.pendingInvitations"
  | "settings.organization.legalPractice"
  | "settings.organization.logo"
  | "settings.organization.notificationDetails.description"
  | "settings.organization.notificationDetails.title"
  | "settings.organization.practiceJurisdictions"
  | "settings.organization.practiceJurisdictionsDescription"
  | "settings.organization.promptCaching.title"
  | "settings.organization.promptCaching.summary"
  | "settings.organization.sso.intro"
  | "settings.organization.sso.title"
  | "settings.organization.timePolicy.editWindow"
  | "settings.organization.timePolicy.editWindowHelp"
  | "settings.organization.timePolicy.lockedThrough"
  | "settings.organization.timePolicy.lockedThroughHelp"
  | "settings.organization.timePolicy.minimumUnit"
  | "settings.organization.timePolicy.minimumUnitHelp"
  | "settings.organization.timePolicy.narrativeRequired"
  | "settings.organization.timePolicy.narrativeRequiredHelp"
  | "settings.organization.timePolicy.title"
  | "settings.organization.timeZone.description"
  | "settings.organization.timeZone.title"
  | "settings.organization.twoFactor.title"
  | "settings.organization.uploadLogo"
  | "settings.organization.usageDescription"
  | "settings.organization.usageManage"
  | "settings.organization.usagePacksDescription"
  | "settings.organization.usagePacksTitle"
  | "settings.organization.usagePlanCheckout"
  | "settings.organization.lawSuggestions.summary"
  | "settings.organization.lawSuggestions.title"
  | "settings.organization.usagePlansDescription"
  | "settings.organization.usagePlansTitle"
  | "settings.organization.usageUnitsThisPeriod"
  | "settings.organization.verificationDecisionModel.title"
  | "settings.organization.verificationDecisionModel.section"
  | "settings.organization.verificationDecisionModel.summary"
  | "sharepoint.title"
  | "statutes.columns.act"
  | "statutes.columns.amendments"
  | "statutes.columns.firstVersion"
  | "statutes.columns.lastAmended"
  | "statutes.searchPlaceholder"
  | "statutes.title"
  | "styleSets.compose.defaultStyle"
  | "styleSets.compose.saved"
  | "styleSets.compose.description"
  | "styleSets.stellaDescription"
  | "styleSets.stellaStyle"
  | "styleSets.compose.library"
  | "tasks.dueDate"
  | "tasks.priority"
  | "tasks.status"
  | "templates.addItem"
  | "templates.allTemplates"
  | "templates.downloadPdf"
  | "templates.importFromDocument"
  | "templates.newTemplate"
  | "templates.searchTemplates"
  | "templates.useTemplate"
  | "timesheets.week.title"
  | "translate.settings.apiKeyPlaceholder"
  | "translate.settings.description"
  | "webSearch.settings.fetchDescription"
  | "webSearch.settings.searchDescription"
  | "workspaces.importOrganizer.action"
  | "workspaces.lists.addEntry"
  | "workspaces.lists.newList"
  | "workspaces.overview.askAboutMatter"
  | "workspaces.overview.totalItems"
  | "workspaces.parties.client"
  | "workspaces.properties.newColumn"
  | "workspaces.table.portraitDescription"
  | "workspaces.table.portraitReveal"
  | "workspaces.table.portraitTitle"
  | "workspaces.team"
  | "workspaces.views.calendar.addDates"
  | "workspaces.views.calendar.createdAt"
  | "workspaces.views.calendar.month"
  | "workspaces.views.calendar.showBy"
  | "workspaces.views.calendar.week"
  | "workspaces.views.calendar.year"
  | "workspaces.views.exportCsv"
  | "workspaces.views.groupBy"
  | "workspaces.views.layouts.grid"
  | "workspaces.views.layouts.kanban"
  | "workspaces.views.layouts.table"
  | "workspaces.views.reportExport.title"
  | "workspaces.views.timeline.day"
  | "workspaces.views.timeline.endDate"
  | "workspaces.views.timeline.month"
  | "workspaces.views.timeline.quarter"
  | "workspaces.views.timeline.startDate"
  | "workspaces.views.timeline.week";

// Messages whose label is their text before one placeholder: a column called
// "Last active" from "Last active {time}". The placeholder is left empty and
// the rest trimmed, the one way every surface names that column.
type PendingTextLeadKey = "common.createdAt" | "workspaces.lastActive";

export type PendingTextKey = PendingTextMessageKey | PendingTextLeadKey;

/**
 * A pending label's text, as the loaded page shows the same label: for a
 * live surface that names a thing the way its pending view does.
 */
export const usePendingTextLabel = (): ((id: PendingTextKey) => string) => {
  const t = useTranslations();
  return (id) => {
    if (id === "common.createdAt") {
      return t(id, { date: "" }).trim();
    }
    if (id === "workspaces.lastActive") {
      return t(id, { time: "" }).trim();
    }
    return t(id);
  };
};

const TranslatedText = ({ id }: { id: PendingTextKey }) =>
  usePendingTextLabel()(id);

/**
 * A static label in a pending view: the translated message where the app's
 * intl is mounted, and a bar on the label's own line where it is not yet, so
 * the label never moves when the text arrives.
 */
export const PendingText = ({
  barClassName = "w-24",
  id,
}: {
  /** The bar's width, roughly the label's. */
  barClassName?: string | undefined;
  id: PendingTextKey;
}) =>
  useIntlMounted() ? (
    <TranslatedText id={id} />
  ) : (
    <PendingTextBar className={barClassName} />
  );

/** The bar a text shows as until it is known: one line box of the
 *  surrounding text, so it keeps the text's height inside a flex row as well
 *  as in running text. Top-aligned: on the baseline, an inline box with no
 *  text of its own adds a descent and grows the line by a pixel. */
export const PendingTextBar = ({ className }: { className: string }) => (
  <span
    aria-hidden="true"
    className="inline-flex h-[1lh] items-center align-top"
  >
    <InlineSkeleton className={cn("h-[0.75em]", className)} />
  </span>
);

const PENDING_SHORT_DATE = {
  day: "numeric",
  month: "short",
  timeZone: "UTC",
} as const satisfies Intl.DateTimeFormatOptions;

export const PendingDate = ({
  date,
  options = PENDING_SHORT_DATE,
}: {
  date?: string | undefined;
  options?: DateTimeFormatOptions;
}) => {
  const formatter = use(PendingIntlContext);
  const plainDate = date === undefined ? null : parsePlainDate(date);
  return formatter !== undefined && plainDate !== null ? (
    formatter.dateTime(
      plainDate.toZonedDateTime("UTC").epochMilliseconds,
      options,
    )
  ) : (
    <FaceLabelPending className="w-10" />
  );
};
