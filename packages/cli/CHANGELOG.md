# @stll/cli

## 11.5.3

### Patch Changes

- [#14142](https://github.com/stella/stella/pull/14142) [`a193c27`](https://github.com/stella/stella/commit/a193c27d6cc63d043302d6b7d38c16c01ae913f5) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Law reads name three more kinds of gap in an official text: text missing at its source, a part of a text missing there, and most of an act.

## 11.5.2

### Patch Changes

- [#14068](https://github.com/stella/stella/pull/14068) [`af25057`](https://github.com/stella/stella/commit/af25057c24ee8cf22954ec4ccf0ea0a6b58d4153) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Statute reads can return `taken-down` as the basis on which a version was withdrawn.

- [#14090](https://github.com/stella/stella/pull/14090) [`4e1b2b9`](https://github.com/stella/stella/commit/4e1b2b968226cf3281579c69353c72bcfc52b5f3) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Statute reads with `--all` keep the `inlineScriptWarning` of every window, not only the first. A table shows the warning of a resolved citation, and of a read without a text, in full. `annotation list` and `annotation create` show the warning for marks on a statute.

- [#14066](https://github.com/stella/stella/pull/14066) [`c9c8cfe`](https://github.com/stella/stella/commit/c9c8cfebbe2fd08ff66efe2995e670a7cc4bf3ea) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `stella legislation history` prints the note on powers and indices for each wording in its table form.

- [#14082](https://github.com/stella/stella/pull/14082) [`87e6f42`](https://github.com/stella/stella/commit/87e6f420ecc3f0eae53a6c928f6f0931045f8ed1) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Allow creating an IBAN settlement account from a Czech or Slovak domestic account number without passing `iban` explicitly.

- [#14070](https://github.com/stella/stella/pull/14070) [`04d8793`](https://github.com/stella/stella/commit/04d8793cc9de5bf0137d68b25e56618e0e87c801) Thanks [@jz850](https://github.com/jz850)! - `stella capability uploads create` accepts `importOrigin` for a new version of an existing document, so a version imported from another system keeps its source, id, original dates and author.

- [#14004](https://github.com/stella/stella/pull/14004) [`5990e77`](https://github.com/stella/stella/commit/5990e771632f487986b5330aefead4fe1bf35cea) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Add seller profile settlement account capabilities and invoice settlement account fields to the CLI contract.

- [#14016](https://github.com/stella/stella/pull/14016) [`a441dec`](https://github.com/stella/stella/commit/a441dec17c23fbe0500efcad4c6af5b2ee4c2e94) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `stella capability document-types list` gives each document type's former names, and a renamed type keeps them, so documents classified under a former name still belong to it. Adding or renaming a type is refused when another type has or had the name.

- [#14028](https://github.com/stella/stella/pull/14028) [`a579633`](https://github.com/stella/stella/commit/a579633e4855c39e9cd6e5444088fbb822ac10e5) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Statute text reads include `inlineScriptWarning`, a note that powers and indices may be missing; plain text and table output send it to stderr so copied quotations stay intact.

## 11.5.1

### Patch Changes

- [#13904](https://github.com/stella/stella/pull/13904) [`d713c7f`](https://github.com/stella/stella/commit/d713c7ff7716ce6c392547a2b80bfe6146d3bb71) Thanks [@jan-kubica](https://github.com/jan-kubica)! - When requesting an upload URL for a new file version, pass `expectedCurrentVersionId` to stop the upload if the document has changed since you opened it.

- [#13840](https://github.com/stella/stella/pull/13840) [`d0bd0c1`](https://github.com/stella/stella/commit/d0bd0c1eab891247a417628a02e0345d5d90fe4e) Thanks [@jan-kubica](https://github.com/jan-kubica)! - The bundled tool reference says when a run of playbook columns is refused because the matter's document types use another name, and that a run without named columns leaves such columns as they are.

- [#13895](https://github.com/stella/stella/pull/13895) [`df8401f`](https://github.com/stella/stella/commit/df8401f3b8d4b9eca9d3711dd5b012308eaef716) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Clarify that the task link listing also accepts a linked document ID.

- [#13865](https://github.com/stella/stella/pull/13865) [`23e9f6e`](https://github.com/stella/stella/commit/23e9f6e4c4976e483685a8c4110137a596152979) Thanks [@jan-kubica](https://github.com/jan-kubica)! - When a selected time entry or expense is already on an invoice, `invoices.create` and `client-invoices.create` now return 409 with `time_entry_invoiced` or `expense_invoiced`. `stella` exits with 10 (conflict) instead of 2 for it. Refresh the selection before trying again.

- [#13877](https://github.com/stella/stella/pull/13877) [`fcbd09c`](https://github.com/stella/stella/commit/fcbd09c6c2a864b3318c072ba86030bb3ee5a2eb) Thanks [@jan-kubica](https://github.com/jan-kubica)! - The quotation check names a quote that has the same letters as the decision and differs only in the gaps between words. It stays unverified.

- [#13833](https://github.com/stella/stella/pull/13833) [`d03269b`](https://github.com/stella/stella/commit/d03269b9ecef5d2a86463b7773941969bcd17426) Thanks [@jan-kubica](https://github.com/jan-kubica)! - The help of `billing-codes update` and `billing-codes firm update` says which activity codes keep their code string: those that rates use, and every firm-wide one.

- [#13835](https://github.com/stella/stella/pull/13835) [`b07b4e4`](https://github.com/stella/stella/commit/b07b4e4dcc73ab29d86bd9b6e813b34b2bc16587) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Document read endpoints report busy and document-size limit responses in the capability catalog.

- [#13845](https://github.com/stella/stella/pull/13845) [`ad833cb`](https://github.com/stella/stella/commit/ad833cb8f3146069131cb7e2be575469cc51a172) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `stella capability entities copy` lists the values and files the target matter has no column for, as `droppedColumns` and `droppedFiles`. With `deleteSource`, which moves the item, the command is refused until you confirm the listed values: repeat it with the `confirmedDroppedColumns` value from the answer. A file without a file column in the target matter cannot be moved; copy the item instead, or give the target matter a file column of the same name.

- [#13776](https://github.com/stella/stella/pull/13776) [`7122c56`](https://github.com/stella/stella/commit/7122c56221bf70d64a26698173c8a706327bd6f8) Thanks [@jan-kubica](https://github.com/jan-kubica)! - The help for creating and changing the status of invoices explains when to acknowledge that some XML formats cannot carry a payment method or reference. Arguments are unchanged.

- [#13920](https://github.com/stella/stella/pull/13920) [`24e0a54`](https://github.com/stella/stella/commit/24e0a54d333581f1b19b8f50a06c70cfef10cfe3) Thanks [@jan-kubica](https://github.com/jan-kubica)! - The statute tool descriptions and the generated tool reference say that `versionValidTo` and `windowEnd.on` are exclusive: the first day the version does not cover.
- Updated dependencies [[`ab07cba`](https://github.com/stella/stella/commit/ab07cba967ec45c68d61629a93900cdd76461a69)]:
  - @stll/fetch@0.3.2

## 11.5.0

### Minor Changes

- [#13697](https://github.com/stella/stella/pull/13697) [`d9e5630`](https://github.com/stella/stella/commit/d9e5630e3bf6f2c323999d45efb60b53f61d0550) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `stella matter delete` takes `--confirmed-unsaved-text`. When people have unpublished changes in the matter, the command deletes nothing and answers `unsaved_text_would_end` with their names and the value that confirms the deletion.

### Patch Changes

- [#13690](https://github.com/stella/stella/pull/13690) [`2bd4e60`](https://github.com/stella/stella/commit/2bd4e608bb7801dc1e4df35570deec89be2d482a) Thanks [@jan-kubica](https://github.com/jan-kubica)! - The case-law coverage command describes the stored decision count together with the date it was taken, in total and for each country.

- [#13734](https://github.com/stella/stella/pull/13734) [`f8cd365`](https://github.com/stella/stella/commit/f8cd365a42e27bb31a7f4075c9b9cd64e9820cb2) Thanks [@jan-kubica](https://github.com/jan-kubica)! - When `stella update` cannot download the standalone executable, the message names the file to remove before switching to npm. An executable installed before the CLI had its own releases cannot update itself: run the stella installer again. To switch to npm instead, first remove the file the installer placed (`~/.local/bin/stella`, on Windows `%USERPROFILE%\.local\bin\stella.exe`), then run `npm install -g @stll/cli`; otherwise the old program stays first in `PATH`.

## 11.4.0

### Minor Changes

- [#13654](https://github.com/stella/stella/pull/13654) [`1e297d6`](https://github.com/stella/stella/commit/1e297d64a173b0601ad00bcb59a17abd44a8b10e) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Monthly invoice reports show current excess payments on the selected documents separately from outstanding balances and refunds recorded in the month. When present, the ZIP lists these amounts in `current-excess.csv`.

- [#13651](https://github.com/stella/stella/pull/13651) [`2cd7f10`](https://github.com/stella/stella/commit/2cd7f102f6fdb35cfb4e7939a4582ef301857db4) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `stella capability invoices get` reports `unreservedLineNet` on lines with linked credits, including draft reservations. The total including VAT still applies separately.

- [#13673](https://github.com/stella/stella/pull/13673) [`330e081`](https://github.com/stella/stella/commit/330e081ed5788cf4b93395527412876add118eba) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `stella document delete` takes `--confirmed-unsaved-text`. When people have unpublished changes in the document or version, the command deletes nothing and answers `unsaved_text_would_end` with their names, what becomes of the changes, and the value that confirms the deletion.

- [#13677](https://github.com/stella/stella/pull/13677) [`df985b5`](https://github.com/stella/stella/commit/df985b59a2e5de3398a79c950c58699934017b9a) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Add a draft command for domestic CZK invoices requesting cash or card when enabled. Finalizing such a draft requires confirming the payment instruction and the absence of XML export.

- [#13643](https://github.com/stella/stella/pull/13643) [`9027147`](https://github.com/stella/stella/commit/902714791d5c8020b8d8de9418b5e5cdeaf8e782) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Standalone executables are released under `cli-v<version>`, and `stella update` installs from there. An executable installed earlier cannot update itself to this version: install it again, for example with `npm install -g @stll/cli`.

### Patch Changes

- [#13578](https://github.com/stella/stella/pull/13578) [`4c28aee`](https://github.com/stella/stella/commit/4c28aeec538ae517964638df8987d15166ad42a5) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Let the audit log filter take `chat_agent_permission`, the kind for what members let AI do without asking.

## 11.3.0

### Minor Changes

- [#13547](https://github.com/stella/stella/pull/13547) [`56b65d1`](https://github.com/stella/stella/commit/56b65d17200f17d5eb36f0f6688b89beb1032c82) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `stella capability matters correspondence-list` and `correspondence-get` return `coverings`: what a forwarder sent with an original message. `correspondence-get` also returns `coveringOf`, the original such a message belongs to.

- [#13209](https://github.com/stella/stella/pull/13209) [`aecb58c`](https://github.com/stella/stella/commit/aecb58c61f5c74491d94d5bb792e035823cf5e4b) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `stella capability invoices transition` issues a credit note with a `credited_line` only when its other lines state VAT that the original states. `stella capability invoices get` answers `vat_is_final` when the credit notes that hold a replacement can no longer be voided.

- [#13563](https://github.com/stella/stella/pull/13563) [`286dc4f`](https://github.com/stella/stella/commit/286dc4f33e8998cc4897e1931f203c20d19f43d7) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `stella capability rates first-create` creates a matter’s first rate table and one person’s hourly rate together.

- [#13487](https://github.com/stella/stella/pull/13487) [`668ba9c`](https://github.com/stella/stella/commit/668ba9c6afbde72ca65f290ffd48002e43102c25) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `stella capability invoices get` returns `draftNumber`: whether a draft that was never finalized can take its invoice number, or its seller already used it.

- [#13612](https://github.com/stella/stella/pull/13612) [`7aca249`](https://github.com/stella/stella/commit/7aca249f665558142c33b2f5fc7e8ba82d9e0b70) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `stella capability rates suggestions-list` lists up to three suggested hourly rates for a time entry.

### Patch Changes

- [#13623](https://github.com/stella/stella/pull/13623) [`ba4d1c2`](https://github.com/stella/stella/commit/ba4d1c2fe52ed59b175fdc7b9417cc9d29967a73) Thanks [@jan-kubica](https://github.com/jan-kubica)! - The standalone executables carry the schema pattern engine, so they start without any other file.

- [#13545](https://github.com/stella/stella/pull/13545) [`dad8dcc`](https://github.com/stella/stella/commit/dad8dccde5adc1520346274f53b53210262de020) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Comparing document versions answers `unresolvedTrackedChanges`: how many tracked changes of each version could not be accepted or rejected and are still in the compared text. The version list carries the same counts for a saved comparison.

- [#13559](https://github.com/stella/stella/pull/13559) [`8324440`](https://github.com/stella/stella/commit/832444027f3c8ad2504795ff161babf71a8f926b) Thanks [@jan-kubica](https://github.com/jan-kubica)! - The tool reference describes how a result names the pages of a PDF that have no text: `missingText` when searching or reading across matters, a partial `contentState` when reading one document.

- [#13479](https://github.com/stella/stella/pull/13479) [`c753190`](https://github.com/stella/stella/commit/c753190e5eb6d3296db8fc71678a401f9e7e58de) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Expose the sign-in methods available on an installation. The CLI explains when signing in through an organization limits the permissions an app can request and how to connect again.

  DialogProvider now accepts an optional holdDirtyForm callback so an app can keep a dialog open while it contains unsaved changes.

## 11.2.0

### Minor Changes

- [#13283](https://github.com/stella/stella/pull/13283) [`1d53417`](https://github.com/stella/stella/commit/1d53417cf36224c10d6dfbb9428e37f217968fd1) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `stella capability views update` accepts `removeUnknownFilters: true` on its own to remove filters that stella cannot apply. Ordinary layout edits keep those filters.

- [#13393](https://github.com/stella/stella/pull/13393) [`6887bdb`](https://github.com/stella/stella/commit/6887bdbb350a7fe8f27427f45f4dab457ae81902) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `stella capability number-series create` and `update` accept a `nextSequence` the current period continues from. `stella capability number-series draft-preview` shows the next number and the numbers a higher start leaves unused before anything is saved, and `preview` steps over numbers already used.

- [#13273](https://github.com/stella/stella/pull/13273) [`56d462e`](https://github.com/stella/stella/commit/56d462e80fd9493c22c15c8be09c255eba676470) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `stella capability notifications list` also returns emails sent to a matter that were not filed.

### Patch Changes

- [#13385](https://github.com/stella/stella/pull/13385) [`91e9d24`](https://github.com/stella/stella/commit/91e9d24a9cea46df239f81055f237bd1afbbedbd) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `stella capability chat threads update` accepts the optional `expectedThread`: with `stored`, a chat that no longer exists answers 404 with `chat_thread_not_found` and is not created again.

- [#13449](https://github.com/stella/stella/pull/13449) [`6e2ff91`](https://github.com/stella/stella/commit/6e2ff918a63bd3f5acc6e4076b37f87b7eb9d1b1) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Describe how the main practice country sets the default time zone in the organization settings reference.

## 11.1.0

### Minor Changes

- [#13337](https://github.com/stella/stella/pull/13337) [`85f8a5c`](https://github.com/stella/stella/commit/85f8a5c17f484af12f92946e8dfad29e598a300c) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Add `xlsx_payments` to the invoice export formats for reviewing payments, refunds and legacy settlements in a workbook.

- [#13171](https://github.com/stella/stella/pull/13171) [`191a4a2`](https://github.com/stella/stella/commit/191a4a2d046fded05ac07f14e8667efeada49761) Thanks [@jan-kubica](https://github.com/jan-kubica)! - A seller uses an invoice number once for each document type, in all matters: `stella capability invoices transition` refuses to issue an invoice whose typed number the seller already used, and a number series steps over used numbers. Upper and lower case A to Z and white space do not make two numbers different.

- [#13352](https://github.com/stella/stella/pull/13352) [`3427d98`](https://github.com/stella/stella/commit/3427d9856178f4a0764d5151f8d9b0172beec2f6) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Show legacy settlements separately by record date in monthly invoice reports and archives. Payment and refund totals include only recorded movements.

- [#13144](https://github.com/stella/stella/pull/13144) [`1ddaff4`](https://github.com/stella/stella/commit/1ddaff4d54afebe845152dc936e30545491dd8f5) Thanks [@jan-kubica](https://github.com/jan-kubica)! - A corrected invoice is credited in full, its VAT included, before its replacement is issued: finalize the credit note first, then the replacement, each with `stella capability invoices transition`, which refuses the replacement until then. `stella capability invoices get` names what a replacement waits for (`replacementIssue`), the invoice that replaces a credited one (`creditNoteReplacement`) and the way on after a voided replacement.

- [#13144](https://github.com/stella/stella/pull/13144) [`1ddaff4`](https://github.com/stella/stella/commit/1ddaff4d54afebe845152dc936e30545491dd8f5) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `stella capability invoices get` says whether a credit note can no longer be voided or reverted to draft: `creditNoteFinal` on the credit note, `final` on each credit note of an original.

- [#11490](https://github.com/stella/stella/pull/11490) [`2939f79`](https://github.com/stella/stella/commit/2939f79cf71f42dcdd24913a384960f0f86207f4) Thanks [@jan-kubica](https://github.com/jan-kubica)! - List access with `skills.access.list`. A skill admin can lower a level with `skills.access.update` or remove a grant with `skills.access.remove`. To add or raise access to one skill, open its Share window and review the files. Organization owners and admins can also manage grants for all team skills and add group members without reviewing individual files.

### Patch Changes

- [#13215](https://github.com/stella/stella/pull/13215) [`5006ea4`](https://github.com/stella/stella/commit/5006ea4b7adeb45711b2d733d6a98a2e6790f5d9) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Clarify in the help for `clauses.update` that saving a version compares the working text with the published snapshot.

- [#13199](https://github.com/stella/stella/pull/13199) [`a275f59`](https://github.com/stella/stella/commit/a275f593fd1ec42e5dd5bad8581cb4cc6d1a4c38) Thanks [@jan-kubica](https://github.com/jan-kubica)! - A credit note over its original's total is refused with `credit_note_exceeds_original`; the hint and `creditLimit` name the largest net amount that still fits, or say that nothing does. Credit notes that miss the original's net and total by no more than VAT rounding credit it in full.

- [#13136](https://github.com/stella/stella/pull/13136) [`2323dfe`](https://github.com/stella/stella/commit/2323dfe1169ddf28f182f997bfc83377e6f4ecec) Thanks [@jan-kubica](https://github.com/jan-kubica)! - The capability catalog now includes the optional `protectAiActivity` setting for organization updates.

- [#13355](https://github.com/stella/stella/pull/13355) [`125fa3f`](https://github.com/stella/stella/commit/125fa3f5633d27eeb8c0f57443dff00aa7f0af68) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Describe what rejecting a redline suggestion answers about the caller's own unfinished edit of the document.

- [#13184](https://github.com/stella/stella/pull/13184) [`9640111`](https://github.com/stella/stella/commit/9640111fd421bd4bde79683702fa4afca3f576a9) Thanks [@jan-kubica](https://github.com/jan-kubica)! - A credit note keeps the seller of its original invoice: `stella capability invoices create` and `update` refuse another one with `credit_note_seller_differs`, and so does issuing such a draft. The original's seller is accepted even when its profile was archived.

## 11.0.0

### Major Changes

- [#12945](https://github.com/stella/stella/pull/12945) [`d8f91f0`](https://github.com/stella/stella/commit/d8f91f09071347c32a9c4c6c4f3116ec2f74d05b) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Remove the `flows` capability commands of the workflows preview, and with them `flows.create.json`, `flows.delete.json`, `flows.get.json`, `flows.list.json`, `flows.runs.cancel.json`, `flows.runs.get.json`, `flows.runs.list.json`, `flows.runs.review.json`, `flows.runs.start.json` and `flows.update.json` from the `./capabilities/*.json` entrypoint.

### Minor Changes

- [#13134](https://github.com/stella/stella/pull/13134) [`692890a`](https://github.com/stella/stella/commit/692890aa5bd6bea7d6236c96fba7ce96a5fc81f3) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Inbox lists include tasks accepted without a due date and the version of each task. Send that version as `expectedUpdatedAt` when updating a task.

- [#13064](https://github.com/stella/stella/pull/13064) [`f2975f6`](https://github.com/stella/stella/commit/f2975f67968c8bef28d769047d8dacb0a905cecf) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `invoices get` says in `workOnRemoval` what deleting or voiding an invoice does to its time entries and expenses. An invoice that a live one replaces cannot be deleted, voided or reverted to draft until that one is gone.

- [#13151](https://github.com/stella/stella/pull/13151) [`96e1735`](https://github.com/stella/stella/commit/96e1735c6a4f1b72812d14159ad00492cf1fec15) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Clause list entries include a short preview from the description or opening text.

- [#13056](https://github.com/stella/stella/pull/13056) [`df2461e`](https://github.com/stella/stella/commit/df2461ed79e67fd2a0bc6692da72ef436c49888b) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `stella capability signals acceptances-create` accepts a `dueDate` for the task it creates and assigns that task to you.

- [#12987](https://github.com/stella/stella/pull/12987) [`edab695`](https://github.com/stella/stella/commit/edab6956362bb510b4d93e3d3fee3b542062452b) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `stella capability notifications list` also returns items passed on to you in the Inbox and the answers to requests you made.

- [#13074](https://github.com/stella/stella/pull/13074) [`46d1950`](https://github.com/stella/stella/commit/46d19508b3f3ff993792df179b2cea94f77e7e5c) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `stella capability signals reopenings-create` takes back the answer to an Inbox item, and `stella capability notifications list` also returns requests that are open again.

- [#13017](https://github.com/stella/stella/pull/13017) [`30abb70`](https://github.com/stella/stella/commit/30abb70902b7cb43dbdac7e69ee6b7f09310c3fa) Thanks [@jan-kubica](https://github.com/jan-kubica)! - The API contract for replacing a style set's source requires `expectedUpdatedAt`, the `updatedAt` read with the style set. A style set changed since is refused with `version_conflict`.

- [#12955](https://github.com/stella/stella/pull/12955) [`bf52b33`](https://github.com/stella/stella/commit/bf52b33ea2bdb5a8268a2958ce50cef12afc75d6) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Invoice status changes accept the version the caller read, and refuse when the invoice changed since.

- [#13010](https://github.com/stella/stella/pull/13010) [`0f61c96`](https://github.com/stella/stella/commit/0f61c9698fdfb9e4090e9723c60f9f5370fd1b44) Thanks [@jan-kubica](https://github.com/jan-kubica)! - The API contract for storing an edited file as a new document version requires `expectedFieldId`, the file it was made from. A document changed since is refused with `version_conflict`. `stella upload --entity-id` is unaffected.

### Patch Changes

- [#13059](https://github.com/stella/stella/pull/13059) [`848ed94`](https://github.com/stella/stella/commit/848ed946f2105d6cd09cfa99a9ec938c6dc88d3a) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Legislation commands can return `windowEnd` for a version whose publisher states until which day it vouches for the wording. Other versions are returned as before.

- [#13020](https://github.com/stella/stella/pull/13020) [`04944cb`](https://github.com/stella/stella/commit/04944cb2e980d3a32bb433ad63221fd376e44d51) Thanks [@jan-kubica](https://github.com/jan-kubica)! - The description of `capability entities copy` says that a move is refused while an edit holds text that is in no version, and that the answer names the document.

- [#13054](https://github.com/stella/stella/pull/13054) [`6fbfd6f`](https://github.com/stella/stella/commit/6fbfd6fc0b39bf422c4bc46c6411b9594bb20263) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Send the version read before editing when replacing a record, a field, or a list order. Reload and reconcile changes if the version has moved.

- [#12994](https://github.com/stella/stella/pull/12994) [`9295169`](https://github.com/stella/stella/commit/929516912440e081bd9d9b3802a2cf2cb6513327) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Refresh the capability catalog for document recovery.

- [#13090](https://github.com/stella/stella/pull/13090) [`b5b5723`](https://github.com/stella/stella/commit/b5b57239a07073330e7e0c4b94ea19ce98f5db4f) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `capability entities copy` names the number of task links a move would remove, and takes that number as `confirmedTaskLinks` to go ahead.

- [#13109](https://github.com/stella/stella/pull/13109) [`2d983e4`](https://github.com/stella/stella/commit/2d983e4787066589afd8086eac9cfd0b7fd73be4) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `stella capability time-entries approval-queue-list` shows owners and admins the submitted entries without an approver who can decide them: one whose role allows it and who reaches the matter.

- [#13032](https://github.com/stella/stella/pull/13032) [`5d83e70`](https://github.com/stella/stella/commit/5d83e7039561f584928a83936065813064c36197) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Allow the skill update command to set an icon. Export `SkillMark` from `./skill-mark`, the shared icon names and checks from `./skill-icon`, and the corresponding line icons from `./icons`.
- Updated dependencies [[`2b57aee`](https://github.com/stella/stella/commit/2b57aee52ffe372f1e5238515e404cfe18966831), [`347d716`](https://github.com/stella/stella/commit/347d71630554b45e97832255d36fd016c2b6a857)]:
  - @stll/agent-input@0.9.0

## 10.1.0

### Minor Changes

- [#12906](https://github.com/stella/stella/pull/12906) [`e136c17`](https://github.com/stella/stella/commit/e136c1759a628e70deeeea9f6a9de5e9179358d7) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `stella capability notifications list` lists one row per task, document or other item, with its newest event and how many are unread, and `notifications read-state-update` marks the item's earlier unread events read with it.

- [#12907](https://github.com/stella/stella/pull/12907) [`28c7fcf`](https://github.com/stella/stella/commit/28c7fcfc2f26c645f32031a650ea6c02b0df42db) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Silence a task, or let its news through again, with `tasks mute-state-update`. `tasks mute-state-get` and the notifications list say whether a task is muted.

- [#12839](https://github.com/stella/stella/pull/12839) [`243c9ef`](https://github.com/stella/stella/commit/243c9effa9801a1b1b4025b0b3d4b3b0b6cb626b) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `stella capability notifications list` also returns comments on your chats and chats shared with you by name, each with the `commentId` it is about.

### Patch Changes

- [#12933](https://github.com/stella/stella/pull/12933) [`f0a4946`](https://github.com/stella/stella/commit/f0a49468b5acedc05edfdf149c602d84a3f2aeaf) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `stella capability inbox` lists what waits for you: tasks, requests and hearings. It can put an item off until a later day or mark a hearing as seen.

- [#12950](https://github.com/stella/stella/pull/12950) [`7fad9e9`](https://github.com/stella/stella/commit/7fad9e92217633c416cc304048e3350fd1542a27) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Raise the default MCP request timeout to 45 seconds so queued public reads have time to finish.

- [#12922](https://github.com/stella/stella/pull/12922) [`b7938ed`](https://github.com/stella/stella/commit/b7938edce1773853722ad0c5e5e4cb69289a53f7) Thanks [@jan-kubica](https://github.com/jan-kubica)! - The reference says how a suggestion for a changed law waits for a member's own computer, whether a skill cites a law, where a suggestion was written, and that AI availability says whether one is being written now.

- [#12881](https://github.com/stella/stella/pull/12881) [`0dc6fb0`](https://github.com/stella/stella/commit/0dc6fb07bf56c18f5f540bbb789123a6d26a172c) Thanks [@jan-kubica](https://github.com/jan-kubica)! - The reference for resuming a timer says to review the changed time entry and discard the timer.

- [#12954](https://github.com/stella/stella/pull/12954) [`d219a55`](https://github.com/stella/stella/commit/d219a55f3cbe0eee6de838b114b8b236114abefd) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `stella capability inbox passed-on-update` passes an item of your Inbox on to a colleague who can open it.

- [#12798](https://github.com/stella/stella/pull/12798) [`e225717`](https://github.com/stella/stella/commit/e22571707c29e65c19793044113239f329d1be6d) Thanks [@jan-kubica](https://github.com/jan-kubica)! - The tool registry snapshot lists `suggest_changes`, with which a run on the
  member's computer suggests changes to the document open beside its chat. No
  command runs it.

## 10.0.0

### Major Changes

- [#12801](https://github.com/stella/stella/pull/12801) [`a6ed0f7`](https://github.com/stella/stella/commit/a6ed0f7200068c329ac0f6458fb76fede20a78b6) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `stella capability lists items-comments-create` is removed, and with it `lists.items.comments.create.json` from the `./capabilities/*.json` entrypoint. A list item is a task: write its comments with `tasks comments-create`.

### Minor Changes

- [#12810](https://github.com/stella/stella/pull/12810) [`75b3b99`](https://github.com/stella/stella/commit/75b3b99ec62b1dcbb87c1365d475153ed90123b8) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `preview_template_conditions` reports the reason `at_generation` for a condition that the fill itself decides.

- [#12727](https://github.com/stella/stella/pull/12727) [`38f1b30`](https://github.com/stella/stella/commit/38f1b303f84fb3117883b6b91b93676fcb302e78) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `stella chat messages list` says where an empty thread's first turn would run, on the member's computer or in the cloud, following the choice the member made last.

- [#12791](https://github.com/stella/stella/pull/12791) [`a816ef0`](https://github.com/stella/stella/commit/a816ef05ec2ef09853fc9f20259a7b4e31b2c512) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Contact updates name the version they were read at: `save_contact` takes `expected_updated_at` with `contact_id`, `contacts.update` takes `expectedUpdatedAt`, and `read_contact` and `save_contact` return `updatedAt`. A contact changed in between is refused and nothing is saved.

- [#12829](https://github.com/stella/stella/pull/12829) [`a380210`](https://github.com/stella/stella/commit/a3802103cd7d9a65d3bcab7cb165fce6e358604d) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `tasks assignees-add`, `assignees-move` and `create`, the owner of a governed task, and the person who takes work over from a removed matter member can be anyone who can open the matter, not only people on its team. `tasks people-list` lists them.

- [#12816](https://github.com/stella/stella/pull/12816) [`b3e7f15`](https://github.com/stella/stella/commit/b3e7f151d277d68eb0a85ed8872ac298686567f7) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Time entry and expense commands accept the version the caller read, and refuse a write when the entry changed since.

- [#12739](https://github.com/stella/stella/pull/12739) [`cac6433`](https://github.com/stella/stella/commit/cac643342ec16ba0c0c1eaf21eee8ebce510561e) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `stella capability tasks comments-list`, `comments-create`, `comments-update` and `comments-delete` read and write the comments on a task, and `tasks people-list` lists the people a comment can name.

- [#12730](https://github.com/stella/stella/pull/12730) [`8f99d08`](https://github.com/stella/stella/commit/8f99d08c091f1ec7f6a44b4bff17d9c9cf549ad4) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `sharepoint.links.create` and `sharepoint.links.push` start a background write and answer with its run; read how it ended with the new `sharepoint.write-runs.get`. `sharepoint.links.push` takes the `versionId` to write.

- [#12823](https://github.com/stella/stella/pull/12823) [`044ad3e`](https://github.com/stella/stella/commit/044ad3ef0cfc945ea43266ab076523ef9941c91d) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Always-mask terms accept the label "reference number", in the organization list and in a matter's.

### Patch Changes

- [#12764](https://github.com/stella/stella/pull/12764) [`2d8ac2d`](https://github.com/stella/stella/commit/2d8ac2d1bb90010a89b0d9cde2f4030533435a11) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Refresh the MCP client and schema validation dependencies.

- [#12737](https://github.com/stella/stella/pull/12737) [`d8c81d2`](https://github.com/stella/stella/commit/d8c81d2a33b13f0cef85900e91e5b381a30f2db6) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Mark `catalogue.install` as supporting keyed retries in the capability catalog and return the id of the installed skill.

- [#12797](https://github.com/stella/stella/pull/12797) [`da28dad`](https://github.com/stella/stella/commit/da28dad9bac1a1d995fc74c312ff5ff99129464f) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `stella capability tasks comments-create` says that the people on the task and earlier commenters are told of the comment.

- [#12840](https://github.com/stella/stella/pull/12840) [`f122ed6`](https://github.com/stella/stella/commit/f122ed62e18695a2e3720fe20f598aebd37ac816) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Keep generated command annotations and library import previews aligned with the API, including optional command settings and multi-volume metadata.

- [#12737](https://github.com/stella/stella/pull/12737) [`d8c81d2`](https://github.com/stella/stella/commit/d8c81d2a33b13f0cef85900e91e5b381a30f2db6) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Mark `matters.members.add` as supporting keyed retries in the capability catalog.

- [#12849](https://github.com/stella/stella/pull/12849) [`3ba4c71`](https://github.com/stella/stella/commit/3ba4c71512d4bcd588b2f118af19c20c3ee7fd10) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `stella capability notifications list` answers with `documentComment`: the comment in a document that a mention points at, or `null`.
- Updated dependencies [[`624d8ec`](https://github.com/stella/stella/commit/624d8ec97a96b2523273c578ca0522a7741de4d0)]:
  - @stll/agent-input@0.8.1

## 9.22.0

### Minor Changes

- [#12594](https://github.com/stella/stella/pull/12594) [`0b647c2`](https://github.com/stella/stella/commit/0b647c2d70c48449b82f087075b09bad86fa854e) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `stella capability lists items-list` takes `order`: `position` (the default) or `date`, which puts the earliest item first and items without a date last.

- [#12594](https://github.com/stella/stella/pull/12594) [`0b647c2`](https://github.com/stella/stella/commit/0b647c2d70c48449b82f087075b09bad86fa854e) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `stella capability lists create` takes `purpose` (`timeline`, `facts`, `questions`, `requirements` or `open`), and `lists list` and `lists get` report it. `lists items-list` says when a verified item was last checked and by whom.

- [#12594](https://github.com/stella/stella/pull/12594) [`0b647c2`](https://github.com/stella/stella/commit/0b647c2d70c48449b82f087075b09bad86fa854e) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `stella capability lists items-update` takes `occurredOn` (a date with day, month or year precision) for `fact` and `event` items, and `save_task` takes `occurred_on` when it creates one in a list. `lists items-list` shows an event's date.

### Patch Changes

- [#12700](https://github.com/stella/stella/pull/12700) [`d0a81d6`](https://github.com/stella/stella/commit/d0a81d608e2c9afde53d3b1af9a2d61f5fa7508a) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Mark `templates.clauses.link` as supporting keyed retries in the capability catalog.

- [#12713](https://github.com/stella/stella/pull/12713) [`2d110fb`](https://github.com/stella/stella/commit/2d110fb2324c62c6c004ebdd4401a27bde84cf3a) Thanks [@jan-kubica](https://github.com/jan-kubica)! - The version list names the file a version was uploaded with.

- [#12690](https://github.com/stella/stella/pull/12690) [`bcd0b1f`](https://github.com/stella/stella/commit/bcd0b1f30f6e35e47764da8fe9200560e3e215e7) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Wait as long as the server works on commands that ask a model or convert a document, instead of the general 30 seconds.

- [#12641](https://github.com/stella/stella/pull/12641) [`a71cdbe`](https://github.com/stella/stella/commit/a71cdbeaab1258ea103fae562983c06e8192eeb6) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Repeating an Inbox decision (accept, assign, dismiss, snooze) with the same idempotency key returns the stored answer.

- [#12622](https://github.com/stella/stella/pull/12622) [`8c98d78`](https://github.com/stella/stella/commit/8c98d782ec2aeb6aae0a532ecfe7a17ceba90eae) Thanks [@jan-kubica](https://github.com/jan-kubica)! - The sign-in result page sets its title in stella's shared heading style.

- [#12613](https://github.com/stella/stella/pull/12613) [`d762d88`](https://github.com/stella/stella/commit/d762d88b4a3f931f802c03b4a6a1a430e05f4b17) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Mark `entities.blank-document.create` as supporting keyed retries in the capability catalog.

- [#12640](https://github.com/stella/stella/pull/12640) [`a8fe7f2`](https://github.com/stella/stella/commit/a8fe7f2d996f5cb6000772cdca159934ac7a1823) Thanks [@jan-kubica](https://github.com/jan-kubica)! - The `entities.placements.suggest` capability says that each description it asks for is one AI action, on the caller's own computer or in the cloud.

- [#12651](https://github.com/stella/stella/pull/12651) [`8ec8b7f`](https://github.com/stella/stella/commit/8ec8b7f690746ec373417b7343ab5b60201afcbc) Thanks [@jan-kubica](https://github.com/jan-kubica)! - List the countries `resolve_law_citation` and `resolve_case_law_decision` read in the tool registry snapshot.

- [#12657](https://github.com/stella/stella/pull/12657) [`3fc6830`](https://github.com/stella/stella/commit/3fc6830a4b293e6cfabab67c36ef2a9271e3bd9c) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Repeating `reports.builtins.clone` with the same idempotency key returns the first copy.

- [#12629](https://github.com/stella/stella/pull/12629) [`7d201f0`](https://github.com/stella/stella/commit/7d201f0f67e685b128ee337a62917d03b8bdaae1) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `reports.builtins.clone` names every copy after the built-in with a (copy) suffix.

- [#12587](https://github.com/stella/stella/pull/12587) [`7bd1511`](https://github.com/stella/stella/commit/7bd1511abc5ca392c4425fb5b7bbbfb84b036953) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Decision reads name a further text from the same source for what it is: a dissent, a concurrence or another copy of the decision.

- [#12613](https://github.com/stella/stella/pull/12613) [`d762d88`](https://github.com/stella/stella/commit/d762d88b4a3f931f802c03b4a6a1a430e05f4b17) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Mark `templates.blank.create` and `templates.from-style-set.create` as supporting keyed retries in the capability catalog.

- [#12700](https://github.com/stella/stella/pull/12700) [`d0a81d6`](https://github.com/stella/stella/commit/d0a81d608e2c9afde53d3b1af9a2d61f5fa7508a) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Mark `style-sets.create`, `style-sets.from-editor.create` and `views.create` as supporting keyed retries in the capability catalog.

- [#12700](https://github.com/stella/stella/pull/12700) [`d0a81d6`](https://github.com/stella/stella/commit/d0a81d608e2c9afde53d3b1af9a2d61f5fa7508a) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Mark `templates.create` and `templates.fills.create` as supporting keyed retries in the capability catalog.

- [#12689](https://github.com/stella/stella/pull/12689) [`2518f17`](https://github.com/stella/stella/commit/2518f179afab50ca2ccfac0c89f647a4c4f0dbae) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Splitting a time entry shares out its billed minutes exactly; the parts bill what the entry did.

- [#12649](https://github.com/stella/stella/pull/12649) [`e650429`](https://github.com/stella/stella/commit/e6504294ffa455edb05fb577963a4e5ea5dce4b3) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Mark `skills.create`, `skills.upload`, `skills.from-blueprint.create`, `skills.comments.create`, `skills.proposals.create`, `skills.proposals.from-comments.create` and `skills.proposals.suggest-improvements.create` as supporting keyed retries in the capability catalog.

- [#12700](https://github.com/stella/stella/pull/12700) [`d0a81d6`](https://github.com/stella/stella/commit/d0a81d608e2c9afde53d3b1af9a2d61f5fa7508a) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Mark `entities.create` and `properties.create` as supporting keyed retries in the capability catalog.

- [#12613](https://github.com/stella/stella/pull/12613) [`d762d88`](https://github.com/stella/stella/commit/d762d88b4a3f931f802c03b4a6a1a430e05f4b17) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Mark `clauses.create`, `clauses.variants.create`, `clauses.categories.create` and `templates.categories.create` as supporting keyed retries in the capability catalog.

- [#12613](https://github.com/stella/stella/pull/12613) [`d762d88`](https://github.com/stella/stella/commit/d762d88b4a3f931f802c03b4a6a1a430e05f4b17) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Mark `playbooks.create` and `playbooks.from-run.create` as supporting keyed retries in the capability catalog.
- Updated dependencies [[`577ef0d`](https://github.com/stella/stella/commit/577ef0d5a568d46cfcd27d8f36930254bafe892f), [`8ec8b7f`](https://github.com/stella/stella/commit/8ec8b7f690746ec373417b7343ab5b60201afcbc)]:
  - @stll/agent-input@0.8.0

## 9.21.0

### Minor Changes

- [#12580](https://github.com/stella/stella/pull/12580) [`dc40515`](https://github.com/stella/stella/commit/dc40515e3af93c3da4f3ebf07dbe8a6dd16c3526) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `stella capability time-entries report-get` also counts the entries in the range that await the signed-in user's approval.

- [#12537](https://github.com/stella/stella/pull/12537) [`c115072`](https://github.com/stella/stella/commit/c1150725237e61a7ed82d2c2e3c1edddc69e8f6b) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `stella capability docx-suggestions list` names in `draftHolder` who has a pending suggestion's change in an unfinished browser draft. `docx-suggestions resolve` and `docx-suggestions revert` say with a `reason` why a suggestion was left as it is, and `resolve` accepts the caller's `editSessionId`.

- [#12484](https://github.com/stella/stella/pull/12484) [`e7a4984`](https://github.com/stella/stella/commit/e7a498408943ae9c9064697de72c2d2ac58607c6) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `stella capability organization-settings ai-availability-get` also reports whether the member's own computer is ready to run AI actions, or why not, and which kinds of action it runs.

### Patch Changes

- [#12561](https://github.com/stella/stella/pull/12561) [`2aec156`](https://github.com/stella/stella/commit/2aec156d4c82b0215342747fb7d3750d10d90caf) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `stella capability search-history delete` and `clear` no longer need `expectedOrganizationId` and `expectedUserId`. Both stay accepted, and are compared when sent.

- [#12335](https://github.com/stella/stella/pull/12335) [`3e8be31`](https://github.com/stella/stella/commit/3e8be318a19a77292e9e108e80d717d59cb8d3e0) Thanks [@carlomarmo](https://github.com/carlomarmo)! - The default `read_document` response includes recognised legal citations, text offsets, available page numbers, `citationsStatus`, and links to uniquely matched authorities, with `citations_cursor` and `nextCitationsCursor` for reading pages beyond the first 100 occurrences.

- [#12557](https://github.com/stella/stella/pull/12557) [`de56127`](https://github.com/stella/stella/commit/de56127f24aebc10fe7660b50fae0180977d59b3) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `stella capability sharepoint links-get` reports `lastCheck`: `missed` means the last check could not read the file, so a document shown in sync may be out of date.

- [#12461](https://github.com/stella/stella/pull/12461) [`2d1c1c6`](https://github.com/stella/stella/commit/2d1c1c6c11dbd8ff62b3b0d682122d33d52bd73b) Thanks [@jan-kubica](https://github.com/jan-kubica)! - The registry snapshot includes `search_library` and `read_library_section`. CLI commands are unchanged.

- [#12568](https://github.com/stella/stella/pull/12568) [`00f2794`](https://github.com/stella/stella/commit/00f2794322bba2bf2159676d1dd8cbfbb3d95c74) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Statute reads say where the source prints something their text does not carry: `textComplete`, `textGaps` with the places and kinds, and a marker at each place in the text.

- [#12336](https://github.com/stella/stella/pull/12336) [`534458e`](https://github.com/stella/stella/commit/534458e568a5f31ab75a3354f6c7dae97144f5ae) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Add `missing-end` to the reasons a statute version's window is reported as inconsistent.

- [#12574](https://github.com/stella/stella/pull/12574) [`eab8a9a`](https://github.com/stella/stella/commit/eab8a9a69c3b06fb35a752a2c9ea160289a589d9) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Mark `number-series.create` as supporting keyed retries in the capability catalog.

## 9.20.0

### Minor Changes

- [#12457](https://github.com/stella/stella/pull/12457) [`b645657`](https://github.com/stella/stella/commit/b645657d7b084771530f1a94c82e2200b311305f) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `skills update` accepts `proposal` to save an open proposal's text as the skill's draft instructions, and `skills proposals-get` returns `takeOver`.

### Patch Changes

- [#12399](https://github.com/stella/stella/pull/12399) [`395f0ed`](https://github.com/stella/stella/commit/395f0ed5bf41d5743726eb251c418d48a097484f) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Return the court's own legal sentences with a decision's details, apart from the text of the decision.

## 9.19.0

### Minor Changes

- [#12421](https://github.com/stella/stella/pull/12421) [`58a94a6`](https://github.com/stella/stella/commit/58a94a6bf4f08cfa70df80be03d43415f0362609) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `capability library editions-readings-create` reads the stored files of a library edition again. The current text stays until the new one is ready.

- [#12394](https://github.com/stella/stella/pull/12394) [`d161809`](https://github.com/stella/stella/commit/d161809bd783cfb2a5ad3900fa94f779d296ee9a) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `stella capability tasks entity-links-list` and `stella capability skills
comments-list` return one page at a time: `items` and `nextCursor`, which goes
  back as `cursor`. `stella task list --detail full` adds `linksTotal`, the number
  of links a task has.

## 9.18.0

### Minor Changes

- [#12395](https://github.com/stella/stella/pull/12395) [`7c4e900`](https://github.com/stella/stella/commit/7c4e90091cf8b25f8988dc546e323b4b00211b98) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `stella capability organization-settings anonymization-blacklist-update` and `stella capability matters anonymization-terms-create` accept the entity labels their input schema lists.

## 9.17.1

### Patch Changes

- [#12375](https://github.com/stella/stella/pull/12375) [`83d448f`](https://github.com/stella/stella/commit/83d448ffddd525ff5b706847b6ff76b27aeddb2c) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Export `FINALIZE_CLAIM_TIMEOUT_MS` from the generated document version upload transport module.

## 9.17.0

### Minor Changes

- [#12323](https://github.com/stella/stella/pull/12323) [`64dc56b`](https://github.com/stella/stella/commit/64dc56b7b60edffc5f915024190ba3120cdd949e) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Library commands take the people of a book with their names and roles, and its place of publication.

- [#12324](https://github.com/stella/stella/pull/12324) [`11c76ed`](https://github.com/stella/stella/commit/11c76ed5c76cbb0c7ffa3d378a7adb3d72cf713e) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `stella capability time-entries csv-export` and `ledes-export` return every
  entry of the selection.

### Patch Changes

- [#12325](https://github.com/stella/stella/pull/12325) [`b9a57aa`](https://github.com/stella/stella/commit/b9a57aa758fcc2ea757363bd49af378b3664c810) Thanks [@jan-kubica](https://github.com/jan-kubica)! - The tool registry snapshot lists `remember`, which saves a memory from a chat
  after the member approves the call. No command runs it.

- [#12329](https://github.com/stella/stella/pull/12329) [`b606ecf`](https://github.com/stella/stella/commit/b606ecf7cd1fe7706e8eab94efb9e53bcbe59b78) Thanks [@carlomarmo](https://github.com/carlomarmo)! - Correspondence detail now reports the original attachment count for newly filed Data Box messages. Compare it with the linked attachments to spot an incomplete filing.

## 9.16.0

### Minor Changes

- [#12303](https://github.com/stella/stella/pull/12303) [`a0823d5`](https://github.com/stella/stella/commit/a0823d5ef967c08fc6e0a59e370f101bd163c05f) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `stella capability expenses update` approves an expense, or returns it to draft, for owners, admins and the matter lead. Changing or writing off an approved expense needs the approval access owners and admins hold, and `stella capability expenses delete` removes a draft for whoever recorded it or with that access. An organization API key with its own permission list approves expenses once the list includes `expense:approve`; create a new key to add it.

- [#12235](https://github.com/stella/stella/pull/12235) [`9362bac`](https://github.com/stella/stella/commit/9362bac556f0dbc83bf9e989c38d02a783b3fc67) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `matters duplicate` accepts an idempotency key: repeating it returns the first copy, or says that it is still running.

- [#12235](https://github.com/stella/stella/pull/12235) [`9362bac`](https://github.com/stella/stella/commit/9362bac556f0dbc83bf9e989c38d02a783b3fc67) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `flows runs-review` requires `stepIndex`, the index `flows runs-get` lists for the step under review. A decision on a step the run no longer waits on is refused with `flow_review_step_changed`.

- [#12223](https://github.com/stella/stella/pull/12223) [`c7334be`](https://github.com/stella/stella/commit/c7334be2e19b4082e7142477a47341a92d493ca8) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `capability entities delete` accepts a `mode`: `only_if_empty` refuses to delete a folder that still holds other items.

- [#12302](https://github.com/stella/stella/pull/12302) [`a3bf4ec`](https://github.com/stella/stella/commit/a3bf4ecf7659e87d2d75a576cae07da67e0afff0) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `capability library list` pages through the whole library in the order of the last change, the title or the publication year, and filters by search, part, jurisdiction and collection. `capability library counts-get` counts the books.

- [#12220](https://github.com/stella/stella/pull/12220) [`e4c93ee`](https://github.com/stella/stella/commit/e4c93ee177003efc3f8fb05372d06a7dcd91ad66) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `stella capability organization-settings anonymization-blacklist-update` takes
  the terms to add and the terms to remove. Terms it does not name stay as they
  are.

- [#12263](https://github.com/stella/stella/pull/12263) [`1a00bd9`](https://github.com/stella/stella/commit/1a00bd9f963a2ecb489b656e6c3a796d82a14654) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Edits of a published skill are kept as unpublished changes until `stella capability skills publish` makes them available to everyone who uses the skill. `stella capability skills draft-delete` discards them, and `stella capability skills get` reads either state. Every read and write of a skill returns `copyVersion`, which names the text and files it saw; commands that change a skill take it as `expectedCopyVersion` in place of `expectedUpdatedAt`.

- [#12033](https://github.com/stella/stella/pull/12033) [`e868fba`](https://github.com/stella/stella/commit/e868fba3a18e745d4185df6d13154a2cc664def0) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Preview monthly invoices and payments across accessible matters and download the accountant archive. Credit note payments record refunds against the original invoice.

- [#12231](https://github.com/stella/stella/pull/12231) [`3d52b8c`](https://github.com/stella/stella/commit/3d52b8c5d67883f30d8d9dc5bef279051b19aae0) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `stella capability views update` takes only the layout parts to change; the ones left out keep their value and `null` clears an optional part.

- [#12219](https://github.com/stella/stella/pull/12219) [`5dc2f35`](https://github.com/stella/stella/commit/5dc2f35b2bd5cd474cc51b45edc35e1b5cd2a886) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `invoices.sends.create` accepts a `requestId`: a repeated call with the same id returns the send it already made instead of emailing the recipients again.

- [#12235](https://github.com/stella/stella/pull/12235) [`9362bac`](https://github.com/stella/stella/commit/9362bac556f0dbc83bf9e989c38d02a783b3fc67) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `entities copy` accepts `targetEntityId`, so repeating a copy returns the first one.

- [#12231](https://github.com/stella/stella/pull/12231) [`3d52b8c`](https://github.com/stella/stella/commit/3d52b8c5d67883f30d8d9dc5bef279051b19aae0) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `stella capability lists items-fact-details-update` takes only the details to change; the ones left out keep their value and `null` clears them.

- [#12244](https://github.com/stella/stella/pull/12244) [`0d72184`](https://github.com/stella/stella/commit/0d7218489cd404e6399923203bbecc5bed27071d) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `library import` accepts books in Markdown, reads their description, and reports the links to the law they state.

- [#12220](https://github.com/stella/stella/pull/12220) [`e4c93ee`](https://github.com/stella/stella/commit/e4c93ee177003efc3f8fb05372d06a7dcd91ad66) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `stella capability organization-settings practice-jurisdictions-update` takes
  the countries to add, the countries to remove and, optionally, the primary one.
  Countries it does not name stay as they are.

- [#12235](https://github.com/stella/stella/pull/12235) [`9362bac`](https://github.com/stella/stella/commit/9362bac556f0dbc83bf9e989c38d02a783b3fc67) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `flows runs-start` accepts an optional `runId`: repeating a start with the same ID returns the run it already started.

### Patch Changes

- [#12281](https://github.com/stella/stella/pull/12281) [`1b7fa89`](https://github.com/stella/stella/commit/1b7fa8916bcc759e7db89b1c81666b85020290e2) Thanks [@jan-kubica](https://github.com/jan-kubica)! - The registry snapshot includes `search_memory`. CLI commands are unchanged.

- [#12203](https://github.com/stella/stella/pull/12203) [`ef0e6b3`](https://github.com/stella/stella/commit/ef0e6b3f85fc83bcda6ce4e21106f8a4f609870e) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Clarify that `search_case_law` requires `queries` or `provision`.

- [#12254](https://github.com/stella/stella/pull/12254) [`f59d2bd`](https://github.com/stella/stella/commit/f59d2bd5e5b08d9c06827a6accb4ef9a18b37419) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Audit log entries can name a blind test of a skill (`skill_blind_test`) as their resource type.

- [#12270](https://github.com/stella/stella/pull/12270) [`ae5e82e`](https://github.com/stella/stella/commit/ae5e82ea63c2eed0187addb423cbe12e6f84ad13) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `preview_cited_provision` takes `as_of`, the day a cited provision is read for,
  and states which printed wording that day reads, or that none is determined.

- [#12198](https://github.com/stella/stella/pull/12198) [`bae3165`](https://github.com/stella/stella/commit/bae31659311d315c1ade6770f84cc7e4b3a09bdc) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `library import` leaves the edition label out when neither the flags nor the files state one.

- [#12301](https://github.com/stella/stella/pull/12301) [`19246ab`](https://github.com/stella/stella/commit/19246ab08d65b8c658ecc0009ccce6f9d4bd3ab9) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `stella capability invoices entries-add` gives the added lines the VAT decided
  by the draft's seller profile, buyer and taxable supply date. A draft without a
  seller profile needs one first.

- [#11524](https://github.com/stella/stella/pull/11524) [`aa33b7d`](https://github.com/stella/stella/commit/aa33b7d0248628266bd0ab8c69d5d7919e2c9b0e) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Allow moving and deleting several skill resources in one version-checked request. Moves update links between skill files.

- [#12305](https://github.com/stella/stella/pull/12305) [`59719cb`](https://github.com/stella/stella/commit/59719cb2f8d085072ec2831b30ff35a26f1d732d) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `save_time_entry` states that a new entry is billable unless `billable` says otherwise.

## 9.15.0

### Minor Changes

- [#11919](https://github.com/stella/stella/pull/11919) [`2eaffa6`](https://github.com/stella/stella/commit/2eaffa668d65e727a35bc2f867b58e691b8ce3e8) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `case_law_coverage` requires matching totals and a comparison of every closed publication month before it calls a source complete. The current month counts toward the totals but is still open. Matching totals alone are `unverified` with the reason `not-reconciled`.

- [#11919](https://github.com/stella/stella/pull/11919) [`2eaffa6`](https://github.com/stella/stella/commit/2eaffa668d65e727a35bc2f867b58e691b8ce3e8) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `citedPart` answers `not-checked` where the citing language has no rules for the part it cites.

### Patch Changes

- [#11919](https://github.com/stella/stella/pull/11919) [`2eaffa6`](https://github.com/stella/stella/commit/2eaffa668d65e727a35bc2f867b58e691b8ce3e8) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Decision reads report `not_served` when a decision leaves the corpus or the countries served by the reader before its text is returned.

## 9.14.0

### Minor Changes

- [#11901](https://github.com/stella/stella/pull/11901) [`e724de4`](https://github.com/stella/stella/commit/e724de47029382a372bba155ecdb0a04606d0bff) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `read_case_law_citations` names in `linkedOnlyByEcli` the courts whose citations link to a decision only where they print an ECLI.

- [#11901](https://github.com/stella/stella/pull/11901) [`e724de4`](https://github.com/stella/stella/commit/e724de47029382a372bba155ecdb0a04606d0bff) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `search_case_law` warns agents with `citation_counts_unread` when a zero stands for an unknown count. `read_case_law_citations` lists recorded citations. Positive counts are lower bounds.

## 9.13.1

### Patch Changes

- [#11915](https://github.com/stella/stella/pull/11915) [`be73a47`](https://github.com/stella/stella/commit/be73a471571db55eb4ac265c48e1c273dcd4f0da) Thanks [@jan-kubica](https://github.com/jan-kubica)! - A page whose search stopped before it read every match now says so: an empty one prints `(no results reached)` instead of `(no results)`, and every format writes a `stopped:` line to stderr, including a full read and the last page of `--all`.

## 9.13.0

### Minor Changes

- [#11897](https://github.com/stella/stella/pull/11897) [`6d9b5e4`](https://github.com/stella/stella/commit/6d9b5e4c885e26b7ec7255f9d4d08003c57a5c7e) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `read_statute` answers `pendingChanges` and each version's `amendedBy` with a list that always states its `coverage`. `not-tracked`, with a null `observedAt`, means no amendment data was read for the act; it replaces a null answer.

### Patch Changes

- [#11897](https://github.com/stella/stella/pull/11897) [`6d9b5e4`](https://github.com/stella/stella/commit/6d9b5e4c885e26b7ec7255f9d4d08003c57a5c7e) Thanks [@jan-kubica](https://github.com/jan-kubica)! - An empty table page that has a cursor prints "(no results on this page)" instead of "(no results)".

## 9.12.0

### Minor Changes

- [#11950](https://github.com/stella/stella/pull/11950) [`2ce05b4`](https://github.com/stella/stella/commit/2ce05b442448689fed44f636d3c561bb6ac36d95) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Start a playbook review of one document and read its findings. Matter-wide playbook runs now report matched documents and skips by reason.

### Patch Changes

- [#12032](https://github.com/stella/stella/pull/12032) [`418c921`](https://github.com/stella/stella/commit/418c92106ef1a2a0fac86f8d2913db34325ecc88) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Allow playbook drafts to link preferred wording to a library clause, pin a version or remove the link.

## 9.11.13

### Patch Changes

- [#11954](https://github.com/stella/stella/pull/11954) [`a167627`](https://github.com/stella/stella/commit/a167627dbd29e8505f2e3bea8406aba7d45adc70) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Allow document creation to select stationery and editable starter sections.

## 9.11.12

### Patch Changes

- [#11960](https://github.com/stella/stella/pull/11960) [`c5a1835`](https://github.com/stella/stella/commit/c5a183520789cbd46638f8ef62de89155bc9244b) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Mark document translation starts as replayable in the capability catalog. Retrying the same request with the same idempotency key returns its original run ID.

- [#11926](https://github.com/stella/stella/pull/11926) [`060ed04`](https://github.com/stella/stella/commit/060ed046437cdba2cba97c757d20eeec3c821e13) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Allow a complete US law citation without a separate section in `stella legislation resolve`.

- [#11956](https://github.com/stella/stella/pull/11956) [`970a63a`](https://github.com/stella/stella/commit/970a63abb3063a0c3018abf9d68c9116cd48162d) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Accept provider-issued user identifiers in capability inputs such as task assignees and owners while keeping application resource IDs in UUID format.

## 9.11.11

### Patch Changes

- [#11939](https://github.com/stella/stella/pull/11939) [`5cb3e31`](https://github.com/stella/stella/commit/5cb3e315deccd9b6ab55799c875cd4acd78b70ac) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Expose letterhead status and removal commands for organization settings.

- [#11927](https://github.com/stella/stella/pull/11927) [`4ae8ffe`](https://github.com/stella/stella/commit/4ae8ffe6785a3617cd80535c3b46c5397940e165) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `read_statute_provisions` returns `public_country_unavailable` as the reason for each entry whose country is unavailable.
- Updated dependencies [[`4ae8ffe`](https://github.com/stella/stella/commit/4ae8ffe6785a3617cd80535c3b46c5397940e165)]:
  - @stll/agent-input@0.7.4

## 9.11.10

### Patch Changes

- [#11920](https://github.com/stella/stella/pull/11920) [`ac5f863`](https://github.com/stella/stella/commit/ac5f86376c2ddc686076fdef39ccf2156092fd47) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Mark DOCX suggestion reverts as replayable in the capability catalog. Reusing the same idempotency key returns the recorded outcome of that undo.

## 9.11.9

### Patch Changes

- [#11898](https://github.com/stella/stella/pull/11898) [`05d3f96`](https://github.com/stella/stella/commit/05d3f965d37e8e1396a42a1bcc90145cf4b2c048) Thanks [@jan-kubica](https://github.com/jan-kubica)! - An `ambiguous` result of `resolve_law_citation` can list the provisions a statute citation may mean in the new optional `provisionCandidates`.

- [#11696](https://github.com/stella/stella/pull/11696) [`4bc9f35`](https://github.com/stella/stella/commit/4bc9f35852bd08fb82f80365ad82d0ee59a312ee) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Allow `ITA` in the case-law coverage filter while Italian case law is in preparation.

- [#11887](https://github.com/stella/stella/pull/11887) [`fcc5cf6`](https://github.com/stella/stella/commit/fcc5cf6765b1141cda862cd6744b13193ce11716) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `read_statute_provisions` and `read_provision_history` results state the consolidation's own status as `documentStatus`, beside the `status` of the read. `fetch` and `resolve_law_citation` state it too, each entry in a `read_statute` result's `versions` carries its `status`, and `resolve_law_citation` names the recorded window `versionValidFrom` and `versionValidTo`; `inForce` keeps the same dates.

- [#11849](https://github.com/stella/stella/pull/11849) [`d170022`](https://github.com/stella/stella/commit/d170022e35eed739c2329e67382d6850796e2490) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Keep the ERÚ facility parser and CLI file argument generator compatible with Bun 1.5 lint checks while preserving how they handle missing input.

- [#11849](https://github.com/stella/stella/pull/11849) [`d170022`](https://github.com/stella/stella/commit/d170022e35eed739c2329e67382d6850796e2490) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Preserve decimal padding and CLI example lengths while avoiding unnecessary allocations when measuring textarea placeholders.

- [#11911](https://github.com/stella/stella/pull/11911) [`8e8da9b`](https://github.com/stella/stella/commit/8e8da9bda1e0c95664563275f677a3e6e79daf44) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Mark DOCX suggestion resolution as replayable in the capability catalog. Retrying the same decision with the same idempotency key returns its recorded response.
- Updated dependencies [[`d170022`](https://github.com/stella/stella/commit/d170022e35eed739c2329e67382d6850796e2490)]:
  - @stll/agent-input@0.7.3

## 9.11.8

### Patch Changes

- [#11877](https://github.com/stella/stella/pull/11877) [`346f812`](https://github.com/stella/stella/commit/346f812d3c3796fa6594ed6781fca6cc590d3356) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Describe the `status_unknown` version status and shorten two field descriptions in the CLI capability reference for legal resolve.

## 9.11.7

### Patch Changes

- [#11720](https://github.com/stella/stella/pull/11720) [`2aad2bb`](https://github.com/stella/stella/commit/2aad2bb6cf7c9672904677c34ae0995e43490265) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Accept Darkline text offsets in PDF source ranges while continuing to support references saved with earlier readers.

## 9.11.6

### Patch Changes

- [#11860](https://github.com/stella/stella/pull/11860) [`157300f`](https://github.com/stella/stella/commit/157300fd7dbdbc9e89fdb454fe4d9326ab606bd0) Thanks [@jan-kubica](https://github.com/jan-kubica)! - The registry snapshot includes `preview_case_law_results` and updated guidance for case-law searches. CLI commands are unchanged.

- [#11698](https://github.com/stella/stella/pull/11698) [`15d8a02`](https://github.com/stella/stella/commit/15d8a0249a7e0de684e96da2f781fa2654626238) Thanks [@jan-kubica](https://github.com/jan-kubica)! - The case-law tool schemas now include Spain, the BOE licence identifier and inline image markers.

## 9.11.5

### Patch Changes

- [#11820](https://github.com/stella/stella/pull/11820) [`dfd02b6`](https://github.com/stella/stella/commit/dfd02b61a7d216d069edf06c08c467322a922571) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Explain how to use revision zero for a first billing arrangement and the saved revision for subsequent updates in the CLI capability reference.

## 9.11.4

### Patch Changes

- [#11834](https://github.com/stella/stella/pull/11834) [`8e9b050`](https://github.com/stella/stella/commit/8e9b0507cbf9eb04fac45e0e36b3c75355fd1300) Thanks [@jan-kubica](https://github.com/jan-kubica)! - The case-law decision read schema says `matches_cursor` is reused with the same single decision id, query, section and `preferred_language`.

## 9.11.3

### Patch Changes

- [#11828](https://github.com/stella/stella/pull/11828) [`6d798bf`](https://github.com/stella/stella/commit/6d798bfe172411e9082cd37c9852d3369a214bbc) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Reduce standalone CLI download sizes and use ahead-of-time compilation for faster startup on ARM64 macOS and Linux.

## 9.11.2

### Patch Changes

- [#11691](https://github.com/stella/stella/pull/11691) [`bfdc4dd`](https://github.com/stella/stella/commit/bfdc4dd0cc9ed1c0b4eb779ab7ccb745e0ef838f) Thanks [@jan-kubica](https://github.com/jan-kubica)! - The case-law decision read schema now describes the `sourceAttribution` field.

## 9.11.1

### Patch Changes

- [#11660](https://github.com/stella/stella/pull/11660) [`c6a969d`](https://github.com/stella/stella/commit/c6a969d4563c1cf802c1d77a6a20293206e0fb4b) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Include the PDF text offset version in the document annotation contract.

- [#11678](https://github.com/stella/stella/pull/11678) [`966f04d`](https://github.com/stella/stella/commit/966f04d898289983f764d636ef449c6342c4ec86) Thanks [@jan-kubica](https://github.com/jan-kubica)! - The bulk contact deletion tool now says that it skips the clients of invoices as well as those of matters.

- [#11639](https://github.com/stella/stella/pull/11639) [`a4db9aa`](https://github.com/stella/stella/commit/a4db9aa82000546e69d61f94e29d711f25150e13) Thanks [@jan-kubica](https://github.com/jan-kubica)! - The capability catalog marks `flows.create` as supporting replay with an idempotency key. Retrying the same request with the same key returns the original workflow ID.

## 9.11.0

### Minor Changes

- [#11537](https://github.com/stella/stella/pull/11537) [`e852d11`](https://github.com/stella/stella/commit/e852d113d7e048ce35bcd0f14c35a7b2bc45000b) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `search` asks the organization's practice jurisdictions and the EU first and widens to the other corpus jurisdictions when those answer thin; `jurisdictionsNotSearched` lists any it left out, with the per-country search to use.

## 9.10.0

### Minor Changes

- [#11540](https://github.com/stella/stella/pull/11540) [`c1bf21c`](https://github.com/stella/stella/commit/c1bf21c15f20479d63c33e086141f255a53261e8) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `stella matter lookup-court-proceeding` with a `cz-isir` source also states the proceeding's trustees, its deadline for claims and the day it ended. Pass `document_url` in the source to read the text of one filed document, page by page; the answer names the pages it could not read in full.

## 9.9.1

### Patch Changes

- [#11636](https://github.com/stella/stella/pull/11636) [`e7a1ab9`](https://github.com/stella/stella/commit/e7a1ab91cd5ae97b4b1bf6f655501fe697d19064) Thanks [@jan-kubica](https://github.com/jan-kubica)! - The column flag tool now describes how bulk verification and locking apply to editable documents in the selection.

- [#11522](https://github.com/stella/stella/pull/11522) [`f94e99b`](https://github.com/stella/stella/commit/f94e99ba91593b6b95cac466984f0427b3de58b1) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Read an insolvency court by its code or its name, and name the refused input and the reason for every entity check input refusal. `EntityCheckInputError` now requires `input` and `reason` when constructed.

## 9.9.0

### Minor Changes

- [#11431](https://github.com/stella/stella/pull/11431) [`bc47d3d`](https://github.com/stella/stella/commit/bc47d3d3bdb652a749ddfbecbafe9c28b310258f) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `search_case_law`, `search_legislation` and `search` answer inside the call: a complete page, `action_concurrency_busy` with `retryAfterMs` while capacity is full, or `public_read_timeout` with a hint on how to narrow the search. `continuation_token` and the `status: "running"` answer are gone; a request that still sends `continuation_token` is refused with a hint to remove it.

- [#11431](https://github.com/stella/stella/pull/11431) [`bc47d3d`](https://github.com/stella/stella/commit/bc47d3d3bdb652a749ddfbecbafe9c28b310258f) Thanks [@jan-kubica](https://github.com/jan-kubica)! - A counterparty check's sanctions list can answer `warming` while the list loads; ask again shortly.

### Patch Changes

- [#11431](https://github.com/stella/stella/pull/11431) [`bc47d3d`](https://github.com/stella/stella/commit/bc47d3d3bdb652a749ddfbecbafe9c28b310258f) Thanks [@jan-kubica](https://github.com/jan-kubica)! - A search page merged from several reads reports a stop that depends on the moment (`empty_page`, `exclusion_budget`, `partial_matches_budget`) over `scan_budget` when its parts stopped differently.

- [#11431](https://github.com/stella/stella/pull/11431) [`bc47d3d`](https://github.com/stella/stella/commit/bc47d3d3bdb652a749ddfbecbafe9c28b310258f) Thanks [@jan-kubica](https://github.com/jan-kubica)! - A search page merged from several reads keeps `empty_page` when one of them read empty, even beside hits another read found.

- [#11606](https://github.com/stella/stella/pull/11606) [`482eda4`](https://github.com/stella/stella/commit/482eda45a3c9588bdbd13f8fc4ca6905e1c75f9c) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Mark `invoices.payments.create` as supporting keyed retries in the capability catalog.

- [#11576](https://github.com/stella/stella/pull/11576) [`fd4e28d`](https://github.com/stella/stella/commit/fd4e28d07847591723a68ba60247fe2ad959f5b5) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `batch` waits out a busy server like a rate limit, honouring its `retryAfterMs`, and reports `action_concurrency_busy` if it stays busy.

## 9.8.0

### Minor Changes

- [#11486](https://github.com/stella/stella/pull/11486) [`fdd5b96`](https://github.com/stella/stella/commit/fdd5b9643dd5efd9c7920019bf602fbc5ccf7f27) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Skill proposal review supports scheduling publication for the effective date of a law change.

- [#11465](https://github.com/stella/stella/pull/11465) [`abd54ef`](https://github.com/stella/stella/commit/abd54ef28bbc6e75bdd8d7db06b64b18fc538488) Thanks [@jan-kubica](https://github.com/jan-kubica)! - List knowhow groups and their members with `stella capability organization-settings groups-list`. Organization owners and admins can also create, rename and delete groups and add or remove members.

- [#11464](https://github.com/stella/stella/pull/11464) [`c5bb0f6`](https://github.com/stella/stella/commit/c5bb0f6d5e030c1470f69a7c5d5c7e637777077a) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Add `stella capability skills proposals-base-update`, which moves an open skill change proposal onto the skill's newest revision. Accepting a proposal no longer takes `allowStale`: a proposal on an older revision must be updated first, and its author cannot accept it.

- [#11517](https://github.com/stella/stella/pull/11517) [`3ed5adb`](https://github.com/stella/stella/commit/3ed5adb77bb5d94d89bf8086517ab9c64822dc47) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `resolve_case_law_decision` states how far an identifier settles the decision: `identityMatch` is `exact`, `only_held` where the number names a case and one decision of it is stored, or `sheet_unchecked`. Every decision that was not found carries `coverage`, and its `basis` is `partial` where the lookup stopped early.

- [#11509](https://github.com/stella/stella/pull/11509) [`eed3dc3`](https://github.com/stella/stella/commit/eed3dc370010e17366e48d87efc1f1448fd2c0cf) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `stella matter lookup-court-proceeding` with a `cz-isir` source also lists the proceeding's published filings, newest first, with links to their documents, and its incidental disputes. Pass `cursor` in the source to list older filings.

### Patch Changes

- [#11531](https://github.com/stella/stella/pull/11531) [`d8f748a`](https://github.com/stella/stella/commit/d8f748a76ecb917a968574032b6fdc6838056e31) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `resolve_case_law_decision` distinguishes `only_of_kind` when a decision is the only one of the named kind in a case file holding others, and preserves `file_truncated` read bounds when the file read is cut.

- [#11477](https://github.com/stella/stella/pull/11477) [`2f0f6fb`](https://github.com/stella/stella/commit/2f0f6fbbe70eeaa2ee3709fc68d7f7ff52baecfb) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Describe the single-file skill download in the capability catalog and point JSON clients to skill text and package exports.

- [#11511](https://github.com/stella/stella/pull/11511) [`3e6b64c`](https://github.com/stella/stella/commit/3e6b64cee3d95124a5fc38dccb9574bd281afee9) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Name the FDIC register by its registry value in the business registry lookup's field descriptions.

- [#11519](https://github.com/stella/stella/pull/11519) [`3384504`](https://github.com/stella/stella/commit/3384504d1c4d81c192604debc63a690df1375296) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Expose reviewed skill file changes and the atomic apply operation in the capability catalog.

- [#11518](https://github.com/stella/stella/pull/11518) [`19bd359`](https://github.com/stella/stella/commit/19bd3597ce571be15b6c0b024973c44f7b364eda) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Describe selected skill file archives and their package export alternative in the capability catalog.

- [#11581](https://github.com/stella/stella/pull/11581) [`5e77f60`](https://github.com/stella/stella/commit/5e77f6066d411b508f7ccb3d25a8b4b2caecac0b) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Document the empty link result for files that are not linked to SharePoint.

- [#11553](https://github.com/stella/stella/pull/11553) [`f6c7953`](https://github.com/stella/stella/commit/f6c795352a2345f321bd1ab0f6197002022c7d82) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Describe the per-part SHA256SUMS digest returned by data-exports.get in the capability catalog.

## 9.7.2

### Patch Changes

- [#11458](https://github.com/stella/stella/pull/11458) [`2ac137a`](https://github.com/stella/stella/commit/2ac137a33d7ec3268941ce3c48ce9d02cda0d9bc) Thanks [@jan-kubica](https://github.com/jan-kubica)! - The CLI reference explains how to pass `updatedAt` from the last read as `expectedUpdatedAt` when editing a skill, its files or a proposal. If the version has changed, reload the latest copy and reconcile your edits.

## 9.7.1

### Patch Changes

- [#11348](https://github.com/stella/stella/pull/11348) [`ad3d098`](https://github.com/stella/stella/commit/ad3d0989ab73364dcef92a6c1b0ef60dabb11c8a) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Tool inputs whose omission narrows the result declare that value as their schema `default` (list `detail` is `summary`, `list_tasks` `assignee` is `any`, `search_case_law` `sort` is `relevance`, page sizes state theirs, and the registry lookup, citation, comparison and reformat options likewise), and a refused field names its reason. A cursor the server did not issue is refused with the way to start again, instead of returning the first page.
- Updated dependencies [[`ad3d098`](https://github.com/stella/stella/commit/ad3d0989ab73364dcef92a6c1b0ef60dabb11c8a)]:
  - @stll/agent-input@0.7.0

## 9.7.0

### Minor Changes

- [#11459](https://github.com/stella/stella/pull/11459) [`865253b`](https://github.com/stella/stella/commit/865253b4206ad3532f29a2aec9d968b51fcd9563) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Use `skills.proposals.create` with `submitRule` and `summary` to append a rule to the latest skill revision and submit the proposal for review in one request. Omitting `submitRule` still creates a draft.

## 9.6.0

### Minor Changes

- [#11400](https://github.com/stella/stella/pull/11400) [`e39f2ae`](https://github.com/stella/stella/commit/e39f2ae2335ade273a482577ac0915956f912dd3) Thanks [@jan-kubica](https://github.com/jan-kubica)! - A case-law or statute search reads on until a page has a hit to show; a page that read all it may without one says `empty_page` and carries the cursor for the rest.

- [#11250](https://github.com/stella/stella/pull/11250) [`c8fe38e`](https://github.com/stella/stella/commit/c8fe38e3331d383183df56c7ccda75dd11e08148) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Export selected contacts by ID as a portable CSV string.

- [#11212](https://github.com/stella/stella/pull/11212) [`d0af980`](https://github.com/stella/stella/commit/d0af9803e944dec693263adb1134a84fb362e12e) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Organization settings report `notificationDetailsHidden`: whether notification emails and push alerts leave out the item's name and who caused it. `@stll/ui` rows gain `RowsGrid` and `GridRow`, a section whose rows each turn on one box per column.

- [#11292](https://github.com/stella/stella/pull/11292) [`bd97a1b`](https://github.com/stella/stella/commit/bd97a1b4e972d250c9cad112eb7e6b813c99479d) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `expressionKind` of a statute version can be `as-published`: the text as first published, which applied in its window until the publisher's first consolidation.

### Patch Changes

- [#11256](https://github.com/stella/stella/pull/11256) [`ef80306`](https://github.com/stella/stella/commit/ef80306dca8c51fe590a00a97f4252ce34ad3862) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Extend MCP capability request timeouts for `stella library import` preview and commit operations so multi-volume uploads do not time out at the default 30-second limit.

## 9.5.0

### Minor Changes

- [#11133](https://github.com/stella/stella/pull/11133) [`3d6b207`](https://github.com/stella/stella/commit/3d6b207b9335b03b734b67b57acf8f644c2fddb4) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Show the read, scope and date behind a legal lookup that found no stored wording.

  A provision read and a provision's history name a stored wording that was not checked for the provision.

- [#11126](https://github.com/stella/stella/pull/11126) [`9ce8df3`](https://github.com/stella/stella/commit/9ce8df325f23304eae1e912b2b00ce4cd82cf5f9) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Add `stella library import` CLI command backed by presigned S3 upload MCP capabilities (`library.imports.uploads.create`, `library.imports.uploads.previews.create`, `library.imports.uploads.commits.create`, and `library.works.collections.update`).

- [#11147](https://github.com/stella/stella/pull/11147) [`750e7ab`](https://github.com/stella/stella/commit/750e7ab048267b950204f50253a4ecfc06454367) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `fetch` says why a decision came back without text: `textState` is `pending` while the text is still being retrieved and `unavailable` when there is none. A pending decision always carries its details and the publisher link.

- [#11223](https://github.com/stella/stella/pull/11223) [`b065986`](https://github.com/stella/stella/commit/b065986e8158d5442c100f318165c539360f311a) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Say why a decision's text was held back during a read: the decision left the corpus, or its source stopped redistribution. The read's body reason names the hold (`withheld`, `leftCorpus`, or `readFailed` when reading again answers it). A quote that cannot be checked now says what to do next for each reason.

- [#11200](https://github.com/stella/stella/pull/11200) [`a9e712a`](https://github.com/stella/stella/commit/a9e712a69f8e76bf3356919a8223a9987b7f0772) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Say when a case-law or statute search stopped before it read every match, and that a narrower search reaches the rest.

### Patch Changes

- [#11169](https://github.com/stella/stella/pull/11169) [`02d3e98`](https://github.com/stella/stella/commit/02d3e9884bd70de288e0874c113dc11829c6d3be) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Describe searching memories by the words they contain in the tool reference.

- [#11186](https://github.com/stella/stella/pull/11186) [`b41d904`](https://github.com/stella/stella/commit/b41d904e1283148983b852612afc00bbea1c61aa) Thanks [@jan-kubica](https://github.com/jan-kubica)! - MCP SDK diagnostics no longer reach stdout: warnings go to stderr with the `stella:` prefix and debug notes are dropped, so command output stays parseable.

- [#10887](https://github.com/stella/stella/pull/10887) [`0ca3680`](https://github.com/stella/stella/commit/0ca3680548beb915e06f0d928741f043768099ba) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Document permanent suggestion dismissal in the `memories.update` capability reference.
- Updated dependencies [[`339aefb`](https://github.com/stella/stella/commit/339aefb1eeadbe09f2f5f05c696aaace4972363e)]:
  - @stll/agent-input@0.6.4

## 9.4.3

### Patch Changes

- [#11134](https://github.com/stella/stella/pull/11134) [`2467789`](https://github.com/stella/stella/commit/2467789acec0be58a8f84b395fb401d8c50397f9) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Name the decisions whose appeal reviews are not read in the case-law tool reference.

## 9.4.2

### Patch Changes

- [#11124](https://github.com/stella/stella/pull/11124) [`ce1149a`](https://github.com/stella/stella/commit/ce1149ad1124949b0141aae782ca0e084eb3c5ef) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Update `valibot` to `1.6.0`, `lucide-react` to `1.89.0` and `use-intl` to `4.16.1`.

## 9.4.1

### Patch Changes

- [#11114](https://github.com/stella/stella/pull/11114) [`6b687d1`](https://github.com/stella/stella/commit/6b687d1ed60461dc1672d1dc8ff9e7acbb19cbcb) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Add an explicit handwritten CLI command manifest and verify its declared capability dependencies against the exported catalog.

## 9.4.0

### Minor Changes

- [#10906](https://github.com/stella/stella/pull/10906) [`9839069`](https://github.com/stella/stella/commit/9839069febbb3a124501889dbab0d19228ff47c5) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Add internal library CLI capabilities and `search_library` / `read_library_passage` tool metadata.

## 9.3.8

### Patch Changes

- [#11024](https://github.com/stella/stella/pull/11024) [`d77d0ed`](https://github.com/stella/stella/commit/d77d0ed18b2e74e78f72903b12a1439715da0fe0) Thanks [@andreadorizza](https://github.com/andreadorizza)! - `capability sharepoint` gains `links-create`: save a document that has no SharePoint file as a new file in a SharePoint or OneDrive folder, or beside another document's SharePoint file, and keep the document up to date with it. The caller's Microsoft account must have granted file write access. A folder that already holds the name is refused and no file is replaced.

- [#11080](https://github.com/stella/stella/pull/11080) [`34180cb`](https://github.com/stella/stella/commit/34180cb025bfc595544298b8faf74df8798825a9) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `case-law read` marks a matched paragraph that comes from a further edition of the decision with `otherEdition`, and its neighbours come from the same edition.

- [#11030](https://github.com/stella/stella/pull/11030) [`fa5a667`](https://github.com/stella/stella/commit/fa5a667b1bd759bb7212170e8ad64afd508bced9) Thanks [@jan-kubica](https://github.com/jan-kubica)! - State the reference type next to each case number in case-law results.

- [#11057](https://github.com/stella/stella/pull/11057) [`c661414`](https://github.com/stella/stella/commit/c6614149c3058a4108adce14cefc67caf2ddf186) Thanks [@andreadorizza](https://github.com/andreadorizza)! - When the organization asks members to confirm who can read files from SharePoint, `capability sharepoint links-create` is refused with `sharepoint_access_warning_unconfirmed` while anyone else can open the matter, until it is sent again with `confirmAccessWarning: true`; confirm with the user first.

## 9.3.7

### Patch Changes

- [#11026](https://github.com/stella/stella/pull/11026) [`ae9606f`](https://github.com/stella/stella/commit/ae9606f6a97d4a3d89bfa03baf4d137ecb24f9a6) Thanks [@andreadorizza](https://github.com/andreadorizza)! - `capability sharepoint` gains `readers-list`: list who besides the caller can open a matter, and so read every file imported into it from SharePoint, whatever SharePoint allows them. When the organization asks for it, `imports-create`, and a `links-update` that turns on `mode: synced`, are refused with `sharepoint_access_warning_unconfirmed` until they are sent again with `confirmAccessWarning: true`; confirm with the user first.

## 9.3.6

### Patch Changes

- [#10978](https://github.com/stella/stella/pull/10978) [`4e71042`](https://github.com/stella/stella/commit/4e710428ac5df521bffc44d113e9d34b3fd287ee) Thanks [@andreadorizza](https://github.com/andreadorizza)! - `capability sharepoint conflicts-resolve` takes kept_both and dismissed while SharePoint's file is not a version of the document yet; only compared waits for it. dismissed closes the conflict without changing the document; a decision taken before SharePoint's changed file is a version does not stop it from becoming current once nobody edits the document. After a refused `links-push`, SharePoint's changed file becomes the document's current version once nobody edits the document, not at once. `links-push` answers superseded, not an error, when the link moved on while SharePoint's file was being pulled; its link is null when the document was unlinked meanwhile. A refused `links-push` opens no second conflict for a version whose conflict a member already decided.

## 9.3.5

### Patch Changes

- [#11001](https://github.com/stella/stella/pull/11001) [`b00ee67`](https://github.com/stella/stella/commit/b00ee67022b61b2d1f0eebd69c01c31e0b86944e) Thanks [@jan-kubica](https://github.com/jan-kubica)! - A failed document state's `retryable` is `false` once no further processing attempt is due.

## 9.3.4

### Patch Changes

- [#10937](https://github.com/stella/stella/pull/10937) [`e080022`](https://github.com/stella/stella/commit/e080022a85c3d15a643a48e7c9e6d6d6f0c5a161) Thanks [@andreadorizza](https://github.com/andreadorizza)! - `capability sharepoint` gains `conflicts-list` and `conflicts-resolve`: list a document's versions that SharePoint did not take because its file changed or was locked, and decide each one (compared, kept_both or dismissed); both versions stay in the document's history. `conflicts-list` answers 50 conflicts a page, newest first; pass its `nextCursor` as `--cursor` for older ones. `links-push` now makes a changed file's content the document's current version at once and records a sync conflict for the refused version.

## 9.3.3

### Patch Changes

- [#10889](https://github.com/stella/stella/pull/10889) [`e5b1c4d`](https://github.com/stella/stella/commit/e5b1c4d94d5cdcadc219901d04446b859d78591e) Thanks [@andreadorizza](https://github.com/andreadorizza)! - `capability sharepoint links-push` describes its guard as it works: the upload opens only on the file as the document last took it, and a file that changed before then is refused.

## 9.3.2

### Patch Changes

- [#10847](https://github.com/stella/stella/pull/10847) [`1dcc7c0`](https://github.com/stella/stella/commit/1dcc7c01b006f7d6db265eb7688029b1e0cd7694) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Defer leaf command full help description generation until help text is accessed.

## 9.3.1

### Patch Changes

- [#10816](https://github.com/stella/stella/pull/10816) [`a2f0f9c`](https://github.com/stella/stella/commit/a2f0f9cf0e114665ce9bd5d6e4aa222d2dabc07e) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Index kanban board matrix cells in a single pass and use water-filling for CLI table column width fitting.

- [#10779](https://github.com/stella/stella/pull/10779) [`9e1805c`](https://github.com/stella/stella/commit/9e1805ce0100198ae2c53a24e782e6ebd9db7204) Thanks [@andreadorizza](https://github.com/andreadorizza)! - `capability sharepoint` gains `links-push`: write a document's current version to the SharePoint or OneDrive file it is kept up to date with. The push is refused if the file has changed before its upload session opens; a changed or locked file is refused and left as it was.

- [#10697](https://github.com/stella/stella/pull/10697) [`d49ebde`](https://github.com/stella/stella/commit/d49ebde279e0cddfa0a0a5b4076209fcb0225def) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Update generated CLI capability contracts for case-law visibility revision cursor metadata.
- Updated dependencies [[`c76ee80`](https://github.com/stella/stella/commit/c76ee80f42bbf2246cfedb68d8ad58b4fd8abe03)]:
  - @stll/agent-input@0.6.3

## 9.3.0

### Minor Changes

- [#10479](https://github.com/stella/stella/pull/10479) [`692d6aa`](https://github.com/stella/stella/commit/692d6aae88baf29250b4f1806a4d89bb7867757c) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `invoices.delete` deletes an issued invoice that may still be removed, given `confirm` and a `reason`, and releases its series number. The new `invoices.corrections.create` corrects a delivered invoice of a VAT payer with a credit note and a linked replacement draft. `invoices.get` returns `removal`, which says which of the two applies or what to do first.

### Patch Changes

- [#10666](https://github.com/stella/stella/pull/10666) [`69d07d7`](https://github.com/stella/stella/commit/69d07d7f759f3ee532dc79a637d0b6667b2c2098) Thanks [@jan-kubica](https://github.com/jan-kubica)! - A `read_statute_provisions` entry with status `uncovered_date` states its `reason`: `no_version_in_force`, or `publisher_window_inconsistent` when the publisher's version dates leave the applicable version undecided.

- [#10670](https://github.com/stella/stella/pull/10670) [`41333a8`](https://github.com/stella/stella/commit/41333a81c2d889dc264c7bab65dffa4930ddbdd8) Thanks [@andreadorizza](https://github.com/andreadorizza)! - `capability sharepoint` gains `links-get`, `links-update`, `links-delete` and `links-sync`: read a document's link to the SharePoint or OneDrive file it was imported from, choose whether it is kept up to date, unlink it, or bring it up to date now. `imports-create` takes `mode`: `snapshot` copies the file once, `synced` keeps the document up to date.

## 9.2.0

### Minor Changes

- [#10636](https://github.com/stella/stella/pull/10636) [`1309c98`](https://github.com/stella/stella/commit/1309c985d748065d46374675c17b3efbb565bea3) Thanks [@jan-kubica](https://github.com/jan-kubica)! - The audit log capability accepts three more action filters: `ai_client.policy_changed`, `ai_client.member_access_changed` and `ai_client.access_refused`.

## 9.1.0

### Minor Changes

- [#10629](https://github.com/stella/stella/pull/10629) [`cf79075`](https://github.com/stella/stella/commit/cf79075f9454e2446171bfb8bbef4b60c9fb6ce2) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Organization settings can read Claude auto-connect, trust a Claude organization's issuer and remove one. The audit log filter accepts the auto-connect actions: an issuer trusted or removed, a token issued, an account created and a member activated.

## 9.0.0

### Major Changes

- [#10600](https://github.com/stella/stella/pull/10600) [`6da529d`](https://github.com/stella/stella/commit/6da529d6fe7002083e52d6fc8a01ad37d4003be2) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `stella capability <domain> <action>` commands are built from the capability catalog the server serves to the signed-in caller, read once and cached under its digest, and read again when the server advertises a new one. Every capability call carries that digest; a call built from an earlier catalog is refused before it runs, and the next command reads the current catalog. The CLI no longer ships capability schemas of its own, so capability commands need a server that serves the catalog.

### Minor Changes

- [#10592](https://github.com/stella/stella/pull/10592) [`5661779`](https://github.com/stella/stella/commit/5661779fe435d5b7552f49896008339cfd1ae6bc) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `matters.create` no longer accepts a matter `id`; the server mints it and returns it. `filePropertyName` is optional and defaults to `Documents`.

### Patch Changes

- [#10599](https://github.com/stella/stella/pull/10599) [`5b20ff9`](https://github.com/stella/stella/commit/5b20ff901549b69bb64c45d3565c9007064a70cd) Thanks [@jan-kubica](https://github.com/jan-kubica)! - A decision's primary reference may be an authority reference number, as the Polish competition authority numbers its decisions.

## 8.17.5

### Patch Changes

- [#10549](https://github.com/stella/stella/pull/10549) [`e102a19`](https://github.com/stella/stella/commit/e102a19dc537bd28917702af12ff9976e53dabf2) Thanks [@jan-kubica](https://github.com/jan-kubica)! - A case-law citation that names more than one decision answers ambiguous with its candidates, and a citation that states its kind (an order, an Advocate General's opinion) is read as that kind.

## 8.17.4

### Patch Changes

- [#10135](https://github.com/stella/stella/pull/10135) [`b3c33cf`](https://github.com/stella/stella/commit/b3c33cf5c3b5be5aaa0310ae36a0d62a58834e3e) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Refine the case-law ingestion health tool description.

## 8.17.3

### Patch Changes

- Organizations can require two-factor authentication of their members, and an administrator can reset a member's two-factor authentication.

## 8.17.2

### Patch Changes

- [#10486](https://github.com/stella/stella/pull/10486) [`3cafaa7`](https://github.com/stella/stella/commit/3cafaa7febcfe95d027507fe174e9ebd6c70ccb5) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Query inputs declare the longest values the API accepts, and the filing id pattern is exported.

- [#10487](https://github.com/stella/stella/pull/10487) [`a04a712`](https://github.com/stella/stella/commit/a04a712187d17ad78f321267e6a3b7f1b9179bb1) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `organization-settings.get` describes `localRunNetwork`, what the coding agents on members' computers may reach on the internet.

- [#10475](https://github.com/stella/stella/pull/10475) [`b09e35b`](https://github.com/stella/stella/commit/b09e35bac3eacb2edeb7e025954b56e2475fc7d8) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Matter deadline capabilities (list, preview, create) are available to organizations with the matter deadlines feature.
- Updated dependencies [[`3cafaa7`](https://github.com/stella/stella/commit/3cafaa7febcfe95d027507fe174e9ebd6c70ccb5)]:
  - @stll/agent-input@0.6.2

## 8.17.1

### Patch Changes

- [#10311](https://github.com/stella/stella/pull/10311) [`daa7fc9`](https://github.com/stella/stella/commit/daa7fc933bf003c654ce52ad1f6f6ed22c00b8d4) Thanks [@jan-kubica](https://github.com/jan-kubica)! - A resolved statute provision whose version opens after today reports `versionStatus: not_yet_in_force` instead of `outdated`.

## 8.17.0

### Minor Changes

- [#10362](https://github.com/stella/stella/pull/10362) [`c2746ba`](https://github.com/stella/stella/commit/c2746ba98b1fc61a153f29fa4d3600b3f05f4f4c) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `stella seller-profile set-logo` sets an issuer profile's invoice logo (SVG, PNG or JPEG), and the `seller-profiles.logo.*` capabilities upload, store and remove it.

### Patch Changes

- [#10467](https://github.com/stella/stella/pull/10467) [`d3edb37`](https://github.com/stella/stella/commit/d3edb376da483541cd8d5dd06cb2cc78b9437ed7) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Path parameters and numeric inputs declare the longest values the API accepts.

## 8.16.1

### Patch Changes

- [#10401](https://github.com/stella/stella/pull/10401) [`a1b4a22`](https://github.com/stella/stella/commit/a1b4a22706daf693bb4269d9e8510abfb9c0263f) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Case-law search without a `language` filter returns each result as its decision's version in the first language of the caller's reading order that the decision has: `preferred_language`, then the organization's practice-jurisdiction languages, then English, at most eight languages with English always among them. A decision in none of them, and every result with `language`, stays in the version that matched. The snippet, matching passages, headnote and keywords stay those of the version that matched.
- Updated dependencies []:
  - @stll/agent-input@0.6.1

## 8.16.0

### Minor Changes

- [#10406](https://github.com/stella/stella/pull/10406) [`edc1d3d`](https://github.com/stella/stella/commit/edc1d3d771fce27bd511eff3306fb03537d2aafa) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `case_law_coverage` states each country's headline: its `health`, `latestSourceSyncAt` (the newest sync among the sources expected to update) and `sourcesBehind` (how many of them are not current).

- [#10358](https://github.com/stella/stella/pull/10358) [`4f89384`](https://github.com/stella/stella/commit/4f893847df4051bf2d97db0e99fb0d95c26a8fdb) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Seller profiles take an `invoiceLayout` (`clarity` or `chambers`) on create and update, and return it on get and list.

- [#10332](https://github.com/stella/stella/pull/10332) [`315d0fb`](https://github.com/stella/stella/commit/315d0fb5255a0602fb979e1a7fa046823387af91) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Document, version, matter and matter contact ids in tool results are also returned under the names the inputs take them by (`documentId`, `versionId`, `matterId`, `matterContactId`); the earlier keys stay for one release.

## 8.15.0

### Minor Changes

- [#10330](https://github.com/stella/stella/pull/10330) [`451eb02`](https://github.com/stella/stella/commit/451eb029d4d81dfa0a9ffe5608aeb07305563603) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Save a delivered file as a new version of an existing document with the document save command, by passing the document together with the delivered download link.

### Patch Changes

- [#10337](https://github.com/stella/stella/pull/10337) [`4e60f1a`](https://github.com/stella/stella/commit/4e60f1a96a6e8cc7428656d889d6878efdafce7a) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `skills.list` reports each installed skill's last change as `updatedAt` and `updatedBy` in place of `lastEdit`, and `style-sets.list` reports the member who last changed each style set.

## 8.14.1

### Patch Changes

- [#10247](https://github.com/stella/stella/pull/10247) [`ab9cd0b`](https://github.com/stella/stella/commit/ab9cd0b38211cabbca5e03f7e6131f36b23535ab) Thanks [@jan-kubica](https://github.com/jan-kubica)! - A long act's outline from `legislation read` keeps every division heading (part, title, chapter) before its sections, and `outlineOmitted` counts the divisions and provisions it left out.

- [#10168](https://github.com/stella/stella/pull/10168) [`c15ec4e`](https://github.com/stella/stella/commit/c15ec4e9442a9291395bc781b577858095826452) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `template configure-fields` takes a described field back as it stands: a described field states its branch condition as `visible_when` (null for none), and an entry stating another condition than the document's is reported and not applied.

- [#10137](https://github.com/stella/stella/pull/10137) [`d8a26ef`](https://github.com/stella/stella/commit/d8a26ef6ea9d5657c87684c454bdafb39bcabe85) Thanks [@jan-kubica](https://github.com/jan-kubica)! - The case-law coverage tool states each source's health and completeness and whether ingestion is running, with a sentence for each.

- [#10251](https://github.com/stella/stella/pull/10251) [`1fd3e9a`](https://github.com/stella/stella/commit/1fd3e9a30cf77173af1f1b76a14d8fd9c61e367a) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `legislation read` takes `--query`: it lists every provision of the act that uses a term, in any inflection, with its anchor, the part and title it sits in, and a snippet.

- [#10249](https://github.com/stella/stella/pull/10249) [`5ba454b`](https://github.com/stella/stella/commit/5ba454b436dea8ebfa938f5e4d7c2793ddfcea02) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Statute provision reads name the headings each found provision sits under, outermost first, ending with its own designation and caption.

- [#10191](https://github.com/stella/stella/pull/10191) [`1287a17`](https://github.com/stella/stella/commit/1287a17812c38cb920779c8e0b03eb0ef53437f5) Thanks [@dependabot](https://github.com/apps/dependabot)! - Install tldts 7.6.3, temporal-polyfill 1.0.9 and lucide-react 1.84.0.

- [#10254](https://github.com/stella/stella/pull/10254) [`343f536`](https://github.com/stella/stella/commit/343f5364c5be0fe2d0a45d43dc464edc8dfe1db1) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Statute provision reads in Czech and Slovak acts name the terms a provision defines, with the provisions that use them, and the terms it uses that the act defines elsewhere.

## 8.14.0

### Minor Changes

- [#10163](https://github.com/stella/stella/pull/10163) [`426b2f9`](https://github.com/stella/stella/commit/426b2f9c301a9c6a7a85516fc2fc58c38b0e108c) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Add `@stll/business-registries/eru`: request builders and parsers for the Czech Energy Regulatory Office licence register. They plan a search by licence number, holder IČO or name, or facility location, licence type, status and installed capacity; build the filter, list and detail requests of one call; and read the answers into typed holder, capacity and facility data, reporting a natural-person holder as withheld. The package performs no requests.
  The CLI lists Czech energy licences through the registry tools.

- [#10086](https://github.com/stella/stella/pull/10086) [`f2b66ce`](https://github.com/stella/stella/commit/f2b66ce26c53f9742c335a5a0c86ab6496936048) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Tool commands use one name per concept: a document is `document_id`, a search string is `query`, a date range is `date_from` and `date_to`. The command options are renamed to match, and the earlier option names are removed.

- [#10101](https://github.com/stella/stella/pull/10101) [`f23e9bb`](https://github.com/stella/stella/commit/f23e9bb48f5b06ae4de99c5bc456af5e5e2638b5) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Recognize `COE` as the Council of Europe corpus jurisdiction in country normalization and CLI case-law filters. For a corpus jurisdiction without a region code, `CountryValue.alpha2` and the alpha-2 result of `countryCodeIn` can be `null`.

- [#10174](https://github.com/stella/stella/pull/10174) [`cff5466`](https://github.com/stella/stella/commit/cff54660fc217e898f24b2895d14acec4e6a90ef) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Add requests and readers for Czech collection of deeds filing lists and PDF and XHTML downloads, and CLI commands that list a company's filings and fetch one.

- [#10082](https://github.com/stella/stella/pull/10082) [`fc0b73b`](https://github.com/stella/stella/commit/fc0b73b42e4c639067e950a6d9fccd552ca70fc5) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Add read-only commands for downloading document comparisons and reformatted documents. Read more text from a delivered file without generating it again, and save a delivered file into a matter with the document save command. Existing comparison and template commands remain available.

- [#10048](https://github.com/stella/stella/pull/10048) [`35a2c01`](https://github.com/stella/stella/commit/35a2c011fceeae08705a3879b1f87002d79a28b1) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Add Companies House request builders and parsers for officer, reported control, statement, and charge lists.
  Enable UK company-number sanctions checks and Companies House full details through the registry tools.

- [#10165](https://github.com/stella/stella/pull/10165) [`acca825`](https://github.com/stella/stella/commit/acca8255ed4c55b53baa15146bfbf2262658ade1) Thanks [@jan-kubica](https://github.com/jan-kubica)! - List commands that also read one record take `--ids` to keep a page to the records named and `--detail full` to read one of them whole, shown as that record's fields. These replace the per-record id options on those commands.

- [#10040](https://github.com/stella/stella/pull/10040) [`238bb7b`](https://github.com/stella/stella/commit/238bb7bea71cd2d90d8703ce1e74c2fab3c15952) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Add GLEIF legal-entity and FDIC BankFind lookups, name searches, and optional source-specific details. Add built-in document formats for both registries.

- [#10035](https://github.com/stella/stella/pull/10035) [`84737be`](https://github.com/stella/stella/commit/84737be6cd042bfa855b1ecf3b31f0eefb92457f) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Add optional Czech trade register enrichment to ARES company lookups. The CLI displays licence dates and status in table output and preserves the full register details in JSON.

### Patch Changes

- [#9967](https://github.com/stella/stella/pull/9967) [`4421eaf`](https://github.com/stella/stella/commit/4421eaf7a0a192bf9bd530a60f5e7859a9bc5cb2) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Describe how `entities.organize-suggestions` reads files: it requests a description, as the caller, of each eligible file that lacks one (each description one metered AI action), waits briefly for them, and the response's `coverage` says which files were judged by name alone.

- [#10155](https://github.com/stella/stella/pull/10155) [`68a7d1e`](https://github.com/stella/stella/commit/68a7d1ec2ca6cc137abc3ec6e4a378bb56fd4f19) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Clarify that the case-law coverage tool groups publication-month coverage by the year the court published each decision.
- Updated dependencies [[`f23e9bb`](https://github.com/stella/stella/commit/f23e9bb48f5b06ae4de99c5bc456af5e5e2638b5)]:
  - @stll/agent-input@0.6.0

## 8.13.0

### Minor Changes

- [#10065](https://github.com/stella/stella/pull/10065) [`a60cd58`](https://github.com/stella/stella/commit/a60cd583eeea2634364447ae03b41bd834c0756e) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Add a court proceeding lookup for Czech file numbers in InfoSoud and ISIR.

### Patch Changes

- [#10042](https://github.com/stella/stella/pull/10042) [`677405c`](https://github.com/stella/stella/commit/677405c166b996e91f0ddd71d338a761f0360131) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Preserve ORSR upstream refusals as lookup errors and confirm the current extract before requesting optional history and filing metadata.

## 8.12.0

### Minor Changes

- [#10037](https://github.com/stella/stella/pull/10037) [`0ed78b8`](https://github.com/stella/stella/commit/0ed78b85e54911cc34f0f362937a3a6e9af76b93) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Add domestic Polish VAT status checks by NIP and date, plus KRS full details and KRS-based counterparty screening. Polish sanctions screening covers the lists shown in the result and excludes the MSWiA and GIIF national lists.

## 8.11.1

### Patch Changes

- [#10045](https://github.com/stella/stella/pull/10045) [`d02281b`](https://github.com/stella/stella/commit/d02281bb115478918d454de35155e6e1d1d4243d) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Describe the Národná banka Slovenska financial licence section available in full Slovak IČO lookups through RPO.

  Expose the shared request observer through the RPO entry point for callers that enrich an RPO result.

## 8.11.0

### Minor Changes

- [#10041](https://github.com/stella/stella/pull/10041) [`a8070e1`](https://github.com/stella/stella/commit/a8070e15f045592fac2e91c260c102b62103d017) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Expose shared registry result types and add Slovak VAT status, tax reliability, and published tax arrears to the counterparty tool.

## 8.10.0

### Minor Changes

- [#9862](https://github.com/stella/stella/pull/9862) [`29f5d41`](https://github.com/stella/stella/commit/29f5d41b877f5e2416d76f4387eaf2ca1fa04556) Thanks [@NavpreetSSidhu](https://github.com/NavpreetSSidhu)! - Add the `matters cells-translate` capability command, which translates the text answers of a matter's AI columns into another language.

## 8.9.5

### Patch Changes

- [#9963](https://github.com/stella/stella/pull/9963) [`c314c5e`](https://github.com/stella/stella/commit/c314c5e6aa30fd7ce2e60c94d25ae0610840eb11) Thanks [@jan-kubica](https://github.com/jan-kubica)! - The chat fork command continues a thread shared with you in a private copy of your own, and keeps every answer when no boundary is given; the read and pin commands keep your own state of a shared thread, and message pages name who wrote each message of a shared thread.

## 8.9.4

### Patch Changes

- [#9960](https://github.com/stella/stella/pull/9960) [`b6d8c20`](https://github.com/stella/stella/commit/b6d8c204f15953cd2bd3608cd537a376bc7e099e) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Support empty task names in the task command and render unnamed tasks with a localized label in the shared UI.

## 8.9.3

### Patch Changes

- [#9951](https://github.com/stella/stella/pull/9951) [`0681d3a`](https://github.com/stella/stella/commit/0681d3ab78de4611f57768041ec7618d04665bf0) Thanks [@jan-kubica](https://github.com/jan-kubica)! - The chat thread, message page and revision commands describe threads shared with you as well as your own, and the thread read says how you reach it.

- [#9925](https://github.com/stella/stella/pull/9925) [`8b200c2`](https://github.com/stella/stella/commit/8b200c23cb49d7d20628a0d7008eba9bcf062d0c) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Describe `desktopAIActions` in the organization settings reference: whether AI actions run on the acting member's connected computer when it can take them (`preferred`) or never on members' computers, chats run there included (`off`).

- [#9612](https://github.com/stella/stella/pull/9612) [`900c0ea`](https://github.com/stella/stella/commit/900c0ea5758acc35fb69c1f2f8a45e31f770c194) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Case-law decision queries say whether the decision's paragraphs carry the court's own numbers (`matches.numbering`: `court` or `none`).

## 8.9.2

### Patch Changes

- [#9784](https://github.com/stella/stella/pull/9784) [`dec2a07`](https://github.com/stella/stella/commit/dec2a0725bd636f300b9913b8f398725b5e4c32c) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Invoice updates accept `advanceDeductions`, the paid advances a draft final invoice deducts.

## 8.9.1

### Patch Changes

- [#9845](https://github.com/stella/stella/pull/9845) [`f1737ec`](https://github.com/stella/stella/commit/f1737ec93e2e707379cfd2724c781b6cb159e787) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `overlap-stack` (with `overlap-stack-<n>`) lays out overlapping round items cut out of each other by a mask, so the gap holds on any surface. The outline rail's faces use it, and the outcome screen's badge is cut out of its tile and connector instead of ringed in the page colour.

## 8.9.0

### Minor Changes

- [#9779](https://github.com/stella/stella/pull/9779) [`c5b43ef`](https://github.com/stella/stella/commit/c5b43ef670c46c233fad5f0a10c46b5c98d63ddc) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `invoices.prefill` reports each `issueBlockers` entry as an object naming its `code`, the `party` whose record supplies it (`settings`, `seller`, `buyer` or `invoice`), the `field` to fill and, for a particular the seller country's law requires, the `rule` that requires it; it also returns the `clientId` the buyer is copied from. `invoices.transition` refuses to finalize an invoice that lacks a required particular (seller and buyer identifiers and addresses, register entry, taxable supply date, a reverse-charge buyer's VAT ID, a credit note's original) with a 409 whose `issues` list every blocker by `party.field` and code.

- [#9773](https://github.com/stella/stella/pull/9773) [`5706d3a`](https://github.com/stella/stella/commit/5706d3a3cb1881e8132e9805f5ca05c70a311a7f) Thanks [@jan-kubica](https://github.com/jan-kubica)! - New `rates.cards.*` capabilities manage team-wide and client rate cards and their rate lines, and `billing-codes.firm.*` manage team-wide billing codes. `resolve_rate` reports which owner's table priced a rate.

### Patch Changes

- [#9794](https://github.com/stella/stella/pull/9794) [`d570c77`](https://github.com/stella/stella/commit/d570c7723791fd29268b85750a1b7756b9639424) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `invoices.create` replays a repeated call that carries the same idempotency key instead of creating a second draft.

- [#9769](https://github.com/stella/stella/pull/9769) [`24ba74c`](https://github.com/stella/stella/commit/24ba74ccc9ba8fc33c25ef611915763a43cfd8bc) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Invoice creation accepts the credit note's `creditLines`, and the invoice list filters by document type.

## 8.8.0

### Minor Changes

- [#9729](https://github.com/stella/stella/pull/9729) [`e4d19f4`](https://github.com/stella/stella/commit/e4d19f481db569300361fbda32f82ed6f7b65a7c) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `stella template reformat` takes `--ask-role-questions` to return the paragraphs whose role the formatter was unsure of, with the roles each may take, and `role_decisions` (via `--input`) to answer them on a second call.

## 8.7.0

### Minor Changes

- [#9636](https://github.com/stella/stella/pull/9636) [`c6845b5`](https://github.com/stella/stella/commit/c6845b50db3852d22cf21dde246f08a2aae82472) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `stella template reformat` takes `--tracked-changes` (`keep`, `accept` or `reject`) for a document with tracked changes: keep them as tracked changes in the reformatted document, or reformat the text with all of them accepted or rejected.

## 8.6.0

### Minor Changes

- [#9603](https://github.com/stella/stella/pull/9603) [`69a6fff`](https://github.com/stella/stella/commit/69a6fff6d58142e40bc49620a8ca0865a144653b) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Add `stella template reformat` to apply an organisation template's house style to a stored document and save the result as a new document beside it.

## 8.5.0

### Minor Changes

- [#9508](https://github.com/stella/stella/pull/9508) [`b0f3597`](https://github.com/stella/stella/commit/b0f3597dcef8a540bd0a6a08f4713251453218f0) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Add `stella site-notes save` to add, confirm, replace or remove the research notes an agent keeps about how a research website works.

### Patch Changes

- [#9506](https://github.com/stella/stella/pull/9506) [`b587e43`](https://github.com/stella/stella/commit/b587e43d708853910665d9b4826126ae4d2716b3) Thanks [@jan-kubica](https://github.com/jan-kubica)! - A document's version history names where a file the member's browser downloaded for a chat came from (`browserDownload`).

- [#9517](https://github.com/stella/stella/pull/9517) [`c5eddf7`](https://github.com/stella/stella/commit/c5eddf7057a283edae1c21d461d0448f26d8959d) Thanks [@NavpreetSSidhu](https://github.com/NavpreetSSidhu)! - Transcribe a recording in a matter (`recording-transcriptions runs-create`) and follow the run (`recording-transcriptions runs-get`); the transcript is saved beside the recording.

## 8.4.1

### Patch Changes

- [#9448](https://github.com/stella/stella/pull/9448) [`f729183`](https://github.com/stella/stella/commit/f72918383c6f86f702435f2394d7486d9f60a6ac) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Add skill monitor and suggest-improvements capability endpoints to CLI reference.

## 8.4.0

### Minor Changes

- [#9409](https://github.com/stella/stella/pull/9409) [`1169629`](https://github.com/stella/stella/commit/1169629996628d4daeec5fffd597402089f731de) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `save_matter` takes `visibility` (`all_members`, `admins_and_assigned` or `assigned_only`) to choose who can open a matter without being assigned, and `confirm_widening` to show an existing matter to more people. A client no longer decides who can see a matter.

## 8.3.1

### Patch Changes

- [#9416](https://github.com/stella/stella/pull/9416) [`b5f41b1`](https://github.com/stella/stella/commit/b5f41b12652e58d0094a4c1ec049fe4110a0dbb2) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Bound remaining API request schema fields in the generated capability catalog.

## 8.3.0

### Minor Changes

- [#9313](https://github.com/stella/stella/pull/9313) [`746341c`](https://github.com/stella/stella/commit/746341c81b0a44a75e98a28da82d3edf15c9deba) Thanks [@NavpreetSSidhu](https://github.com/NavpreetSSidhu)! - `entities.placements.suggest` takes `suggestMatter` to also propose a matter name and client from the documents, for turning a personal matter into a client matter.

## 8.2.2

### Patch Changes

- [#9187](https://github.com/stella/stella/pull/9187) [`1ab906c`](https://github.com/stella/stella/commit/1ab906cc4ad7916de5ef21284416343ea2e2810c) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Read detached CAdES and XAdES signature files through document content commands: their unverified signers, the document they carry, and the matter documents they sign.

## 8.2.1

### Patch Changes

- [#9294](https://github.com/stella/stella/pull/9294) [`1798f66`](https://github.com/stella/stella/commit/1798f6615a61ddf02e091d925269ed735bef75fe) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Read Outlook mailboxes (`.pst`) through document content commands: each message's folder, sender, recipients, date, subject, text and attachments' names.

## 8.2.0

### Minor Changes

- [#9069](https://github.com/stella/stella/pull/9069) [`4932387`](https://github.com/stella/stella/commit/4932387e20c4c0fd8c3ec7a7af623ae55261aeee) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Manage the organization's dictation words: list and search them, check and add words in batches, delete words, and export the whole list.

### Patch Changes

- [#9209](https://github.com/stella/stella/pull/9209) [`54dbe8c`](https://github.com/stella/stella/commit/54dbe8c85eea53a1fbc2b0aba01a406f4dd60e29) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Read an XML file that holds no structured invoice as its indented text through document content commands.

## 8.1.4

### Patch Changes

- [#9211](https://github.com/stella/stella/pull/9211) [`b5b04e6`](https://github.com/stella/stella/commit/b5b04e6e95a0defd44bd24d13a102ab7e5295e90) Thanks [@jan-kubica](https://github.com/jan-kubica)! - The `matters.correspondence.get` and `matters.correspondence.list` references describe `pec` records: uploaded Italian certified emails whose `certifiedEmail` carries the provider's certification data as stated in the file.

- [#9275](https://github.com/stella/stella/pull/9275) [`e1d953a`](https://github.com/stella/stella/commit/e1d953a644572aabd221066d6b567d05f17cbb5b) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Read mailboxes (`.mbox`) through document content commands: each message's sender, recipients, date, subject, text and attachments' names.

## 8.1.3

### Patch Changes

- [#9254](https://github.com/stella/stella/pull/9254) [`fcf4215`](https://github.com/stella/stella/commit/fcf421569917f12d081fec6faed0188b0003b8a6) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Read Outlook TNEF messages (`winmail.dat`), alone or attached to an email, through document content commands.

## 8.1.2

### Patch Changes

- [#9246](https://github.com/stella/stella/pull/9246) [`f292e0a`](https://github.com/stella/stella/commit/f292e0af50fa6912cdced0f28f0b4cfd22c61c01) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Uploads of `.heic` and `.heif` photos declare `image/heic` and `image/heif`.

## 8.1.1

### Patch Changes

- [#9242](https://github.com/stella/stella/pull/9242) [`06795f2`](https://github.com/stella/stella/commit/06795f299fc300e130bd3c92a749e01ecf4c0853) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Read the files of ZIP archives, with their folders, through document content commands.

## 8.1.0

### Minor Changes

- [#9227](https://github.com/stella/stella/pull/9227) [`b1101fe`](https://github.com/stella/stella/commit/b1101fe79d727bb86a8335dddb85bca2b9ceeb76) Thanks [@NavpreetSSidhu](https://github.com/NavpreetSSidhu)! - Turn on automatic document naming for a matter, and read and set the organization's document name pattern.

## 8.0.1

### Patch Changes

- [#9185](https://github.com/stella/stella/pull/9185) [`7192259`](https://github.com/stella/stella/commit/7192259afbb8e3e3ffbbb906b9be3129e1ab3882) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Read the document names, available text and stated signers of Hungarian e-akta dossiers and Slovak ZEPf containers through document content commands.

- [#8962](https://github.com/stella/stella/pull/8962) [`f656590`](https://github.com/stella/stella/commit/f6565905a3c1b8d322efb026432aa8a70757f4c1) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Read an attached official collection text when a published decision's host has no body, preserving source provenance and licence restrictions.

- [#9202](https://github.com/stella/stella/pull/9202) [`f55e84a`](https://github.com/stella/stella/commit/f55e84a17a4847c2d6722799990f5932fdd7b004) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Read the signed data objects and stated signers of Slovak XAdES_ZEP envelopes, and name Hungarian e-akta delivery receipts as receipts, through document content commands.

- [#9189](https://github.com/stella/stella/pull/9189) [`b0f575f`](https://github.com/stella/stella/commit/b0f575f1ef2b403299e222e2dc21293b916785c7) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Read Czech ISDOC, Italian FatturaPA and EN 16931 UBL and CII invoices through document content commands.

## 8.0.0

### Major Changes

- [#6826](https://github.com/stella/stella/pull/6826) [`8dfc22c`](https://github.com/stella/stella/commit/8dfc22cc04040f5267aa53e6031b47a8d4f3db9f) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Require the current rate-table currency when creating or updating a rate entry, and reject stale currency units after a concurrent table conversion.

### Minor Changes

- [#9019](https://github.com/stella/stella/pull/9019) [`5cc9c9f`](https://github.com/stella/stella/commit/5cc9c9f2fe3f2a772216c7fe0b35a93c8006bdff) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Capability commands take `--save <path>` (`-o`): when the result carries a `downloadUrl`, the CLI fetches it and writes the file to that path, for example `stella capability skills export --skill-id <id> --format skill -o review.skill`.

### Patch Changes

- [#8948](https://github.com/stella/stella/pull/8948) [`846c016`](https://github.com/stella/stella/commit/846c016a47690b5c6c88db2f78881aa68758668a) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Read the member filenames and available text of ASiC-E, ASiC-S, and Estonian BDOC containers through document content commands.

- [#8943](https://github.com/stella/stella/pull/8943) [`036acf9`](https://github.com/stella/stella/commit/036acf965aae01184cee165c28dd8d7c0a4443b9) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Read the embedded text and unverified signers of P7M files through document content commands.

- [#8966](https://github.com/stella/stella/pull/8966) [`6d0d7f7`](https://github.com/stella/stella/commit/6d0d7f79e8792da0ef60232ce75cf98b6ee204b0) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Read the text of Turkish UYAP documents and Chinese OFD pages through document content commands.

- [#8979](https://github.com/stella/stella/pull/8979) [`8c60d46`](https://github.com/stella/stella/commit/8c60d46473c75811d6cb608b17f0d7c3e34b10d2) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `skills.resources.upload` keeps the uploaded bytes of a DOCX, a PDF or a file with no text beside the stored text, and refusals carry `skill_resource_path_invalid` and `skill_resource_text_unreadable`.

## 7.2.0

### Minor Changes

- [#8967](https://github.com/stella/stella/pull/8967) [`1f75117`](https://github.com/stella/stella/commit/1f7511718e3a1245aa182763633d57979dc9b4c5) Thanks [@jan-kubica](https://github.com/jan-kubica)! - The capability catalog lists `skills.export`, which downloads a skill as an Agent Skills archive (a ZIP with one folder named after the skill, holding `SKILL.md` and every resource file). It returns file bytes, so the generic `stella capability` transport does not run it; `skills get` covers the skill as JSON.

### Patch Changes

- [#8858](https://github.com/stella/stella/pull/8858) [`70ed5d3`](https://github.com/stella/stella/commit/70ed5d37580192e843944dc55a1247fc628cbf5a) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `case-law ingestion-get` states, per source, whether it is parked: failing the same way for so long that it asks its publisher once a day, since when, and when it asks next.

- [#8941](https://github.com/stella/stella/pull/8941) [`ebad08f`](https://github.com/stella/stella/commit/ebad08f97010ad9f165d09b4d498233c6e6c1b76) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `case-law search` describes `strict` as every word, not necessarily adjacent, and a page ranked by score reports its partial matches as `partial_matches_ranked` instead of saying they were appended after the full ones.

- [#8951](https://github.com/stella/stella/pull/8951) [`5109f95`](https://github.com/stella/stella/commit/5109f956c059f63355803964a4261bde2e866735) Thanks [@jan-kubica](https://github.com/jan-kubica)! - The `guidance search` and `guidance read` descriptions name the tax and administrative authorities the guidance corpus covers, and the authority filter's example names `cz-gfr`.

- [#8918](https://github.com/stella/stella/pull/8918) [`7c25f4c`](https://github.com/stella/stella/commit/7c25f4c58aae936df826a758d3f14554ac3d198f) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Tool output schemas admit fields they do not list and publish their known values as examples, so a result that gains a field or a value still validates against a tool list fetched before it.

- [#8896](https://github.com/stella/stella/pull/8896) [`ae28909`](https://github.com/stella/stella/commit/ae289095a92f756251d9e3aad516cb8e267261c7) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Statute reads answer a work held only as published with that text, labelled `expressionKind: promulgated`. Provision reads carry `expressionKind` and `windowDisposition`.

- [#8934](https://github.com/stella/stella/pull/8934) [`f6360bf`](https://github.com/stella/stella/commit/f6360bff82e3a13fcaa16dc85db2097f1300c9c9) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Content reads of a data-box file list its filed attachments as `attachments`, each with its one-based `position` in the envelope and its `entityId`.

- [#8969](https://github.com/stella/stella/pull/8969) [`5da16af`](https://github.com/stella/stella/commit/5da16af851eec5616bbeda3484c04572e3b42855) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Resolve exact stored docket identities with complete bounded candidate evidence and mark truncated candidate sets explicitly.
- Updated dependencies [[`f1d0195`](https://github.com/stella/stella/commit/f1d019508fa4bdcd2160b4f90d555ce0ed99cc10)]:
  - @stll/agent-input@0.5.0

## 7.1.0

### Minor Changes

- [#7360](https://github.com/stella/stella/pull/7360) [`f0fd35c`](https://github.com/stella/stella/commit/f0fd35cdd1f2ea9dd4f7432b16945c944e86339f) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Email an issued invoice as a secure link with `invoices sends-create`, list its sends with `invoices sends-list` and withdraw a link with `invoices sends-revoke`. Seller profiles take an `email` that receives the replies.

- [#7613](https://github.com/stella/stella/pull/7613) [`a739024`](https://github.com/stella/stella/commit/a739024d926e4f530d1e397518d20d6ae87c3867) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Add standalone native installation, checksum-verified self updates, and installation diagnostics. Check the server protocol and minimum CLI version before API operations, using a fresh cached contract when available.

### Patch Changes

- [#8854](https://github.com/stella/stella/pull/8854) [`af74f9f`](https://github.com/stella/stella/commit/af74f9f00b5503a2d90983ab006af94c7e9eced7) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Statute `amendedBy` and `pendingChanges` show an instruction the publisher restates under several links once, naming every link in `duplicatePublisherIds`. Provision reads document `governingText`, `governingTextTruncated` and reading an annex by its number.

- [#8822](https://github.com/stella/stella/pull/8822) [`02e421a`](https://github.com/stella/stella/commit/02e421ae319b02973c148ee6e18dcb084c869bab) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `search_case_law` says which query words each decision holds, how many decisions hold each word when few hold them all, and gives a cursor that runs a phrasing again when its partial matches went unread.

- [#8851](https://github.com/stella/stella/pull/8851) [`3aa0b3e`](https://github.com/stella/stella/commit/3aa0b3ec0b76d1240a5024c03071ce3d233771de) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `dictation.transcribe` describes its optional `labels` field: sent as `1` only when the client showed which models leave the organization's region or keep the audio.

- [#7360](https://github.com/stella/stella/pull/7360) [`f0fd35c`](https://github.com/stella/stella/commit/f0fd35cdd1f2ea9dd4f7432b16945c944e86339f) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Sending invoice links requires the organization's invoice-links invitation grant and time-billing access. History and revocation remain available through normal invoice access without an invitation or personal enrolment.

- [#8835](https://github.com/stella/stella/pull/8835) [`693e387`](https://github.com/stella/stella/commit/693e387fe6c57ac4075dd1aa052c78e4dae65101) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `read_statute_provisions` and `read_provision_history` return `governingText` beside a subdivision's text: the lead-in and closing wording of every unit it is nested in, so a letter is never read without the sentence that qualifies it.

- [#8814](https://github.com/stella/stella/pull/8814) [`85406ec`](https://github.com/stella/stella/commit/85406ec1d179cca1acd00118247f5fbcb3935c8a) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `resolve_case_law_decision` answers a decision it does not find with what the reconciled publisher listings say about it.

- [#8803](https://github.com/stella/stella/pull/8803) [`d1159d8`](https://github.com/stella/stella/commit/d1159d8d2f578700fda1bf7c45e6126d088176bd) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `save_contact` describes its registration, tax and VAT fields as a business's numbers.

- [#8836](https://github.com/stella/stella/pull/8836) [`e96cbe2`](https://github.com/stella/stella/commit/e96cbe2cda938d3a4e364f899bc5ff86136c1e31) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Statute reads accept an annex by its number in any spelling (`priloha_3`, `příloha č. 3`), `read_statute` keeps every annex in a bounded outline, and a missing annex lists the annex anchors the consolidation carries.

## 7.0.0

### Major Changes

- [#8799](https://github.com/stella/stella/pull/8799) [`19eceaf`](https://github.com/stella/stella/commit/19eceaf2e74281a6883c86b1236428763841270b) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Require `expectedUpdatedAt` when replacing a workflow definition with `flows.update`. Read the definition with `flows.get` and send its `updatedAt` value with the edited fields. A stale version returns `version_conflict` without changing the workflow; read the current definition and reconcile the intended changes before submitting again. Successful updates return the new `updatedAt` value.

### Minor Changes

- [#5966](https://github.com/stella/stella/pull/5966) [`fc38c10`](https://github.com/stella/stella/commit/fc38c10f9175cc88326b65878c1dea072039768a) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Case-law coverage reports publisher slice counts, stored and text counts, and conservative completeness verdicts for each source and country.

### Patch Changes

- [#7269](https://github.com/stella/stella/pull/7269) [`604cc21`](https://github.com/stella/stella/commit/604cc21ae47f2738c83c86c6f3bdae0be4194a6b) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Include procedural review evidence alongside case-law citation results.

- [#8701](https://github.com/stella/stella/pull/8701) [`d30260f`](https://github.com/stella/stella/commit/d30260fb5afb4282a8a5b175639e0935783db83d) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Enforce the shared 500-character search query limit in contact list and search capability schemas.

- [#5572](https://github.com/stella/stella/pull/5572) [`fe13937`](https://github.com/stella/stella/commit/fe1393702ae233ad52d6bd63b7e3a0602baf6909) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Document citation polarity evidence and the cited opinion part in case-law citation reads.

- [#8770](https://github.com/stella/stella/pull/8770) [`334df25`](https://github.com/stella/stella/commit/334df2523710c3102c0088075a751c3a2423cefa) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Apply the existing 500-character search query limit to clause searches in the generated capability contract.

- [#8697](https://github.com/stella/stella/pull/8697) [`3505436`](https://github.com/stella/stella/commit/3505436363a468d70e34faa5d8511a31e6cb80a9) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `dictation transcribe` accepts the direct ElevenLabs Scribe v3 model id.

- [#8679](https://github.com/stella/stella/pull/8679) [`e5dacf4`](https://github.com/stella/stella/commit/e5dacf41a6d171397eb8b81fcd69385d41767005) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `dictation transcribe` accepts the refreshed transcription model ids.

- [#8662](https://github.com/stella/stella/pull/8662) [`b1ce389`](https://github.com/stella/stella/commit/b1ce389d73729179bd174166e78499310331479e) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Add `OutcomeScreen` (`@stll/ui/outcome-screen`), the one screen a finished flow shows. The CLI's browser sign-in page is now rendered from it.

- [#8706](https://github.com/stella/stella/pull/8706) [`6359411`](https://github.com/stella/stella/commit/6359411768fbe352d04d63ead41386de9e70137b) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `OutcomeScreen` lists what a flow connected (`details`) and can offer a command to run (`command`). The CLI's browser sign-in page names the signed-in account and organization, and a failed sign-in shows `stella auth login` to try again.

- [#7598](https://github.com/stella/stella/pull/7598) [`d2b14cc`](https://github.com/stella/stella/commit/d2b14ccccc1164d52d47cd3a5a4c69daf4c4e378) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Generate the packaged capability manifests from API sources during CLI builds and package preparation.

## 6.12.1

### Patch Changes

- [#7365](https://github.com/stella/stella/pull/7365) [`5613d6a`](https://github.com/stella/stella/commit/5613d6aa3e4c87ff5fcf2fb408db801df5d89909) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Require billing visibility for monetary operations and preserve hidden rates as null in time records.

- [#8617](https://github.com/stella/stella/pull/8617) [`3b7aa79`](https://github.com/stella/stella/commit/3b7aa79fba704ac50faaeffd05c02afd13855efc) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Preserve own keys when building command trees, flags, schema examples and output summaries. Read nested input and output fields only from their owning records.

- [#8638](https://github.com/stella/stella/pull/8638) [`1dd60fc`](https://github.com/stella/stella/commit/1dd60fc04d3aa1de8a17d6d7d61a0a8ec1cc33f9) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Support idempotent replay when attaching a source to a list item.
- Updated dependencies []:
  - @stll/agent-input@0.4.5

## 6.12.0

### Minor Changes

- [#7358](https://github.com/stella/stella/pull/7358) [`4a50e24`](https://github.com/stella/stella/commit/4a50e2429f7c746aa946d46f28654e949f878b2d) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Add `stella case-law verify-quote` to check exact quotations, inspect altered passages, and distinguish unreadable decision text.

### Patch Changes

- [#8445](https://github.com/stella/stella/pull/8445) [`1828586`](https://github.com/stella/stella/commit/18285864db463bcf164708623026aef0a7155802) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `lists.verifications.get` claims carry `decider`: who decided the verdict, the generative model (with the reason when the organization's decision model was asked and its answer was not used) or the decision model, with its model, confidence and the state it replaced.

- [#8444](https://github.com/stella/stella/pull/8444) [`6ed69bc`](https://github.com/stella/stella/commit/6ed69bcafbae7e57a4e399c3641cd0ca85751d52) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Document uploads accept files up to 200 MiB, the server's document limit, read from the API contract instead of a copy.

- [#7627](https://github.com/stella/stella/pull/7627) [`dd44086`](https://github.com/stella/stella/commit/dd4408646b7c5ae22763524521ce16e1add29a4d) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Preserve legal_hold_active refusals, map them to conflict exit code 10, and print each hold's scope beside its issue line.

- [#8389](https://github.com/stella/stella/pull/8389) [`a8999a1`](https://github.com/stella/stella/commit/a8999a1d5cb7cd03b2f9f454b8021fa5e1982e27) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `lists.verifications.get` claims carry `assertedOn`: the date the claim's words give, as `dated` with a `day`, `month` or `year` precision (stored as its first day) and its `source` (the words, or the grader when they name no complete date), or `none`. A re-check records its own reading.

- [#8374](https://github.com/stella/stella/pull/8374) [`2a93e95`](https://github.com/stella/stella/commit/2a93e958ddf2070b50e8723690effbd9704a2cf9) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Add `lists.verifications.claim-rechecks.bulk.create`: checks several claims of one verification again in one request, each under its own request key, and reports each claim's outcome. `lists.verifications.get` claims carry `staleness`, the reasons a claim's grade may no longer stand on the list as it is now.

- [#8380](https://github.com/stella/stella/pull/8380) [`f2ea91d`](https://github.com/stella/stella/commit/f2ea91dbe10a7d8694e0bf72766ad094c5d90961) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Three read capabilities query a matter's graph of verified claims, list facts and the documents the facts come from. `lists.graph.nodes.list` finds facts, claims and documents by their words. `lists.graph.neighbours.list` reads one node's links, with a summary by kind, stance and decision and a page of edges. `lists.graph.paths.list` follows links from a node for up to three hops. Every edge comes with the exact text it rests on, who produced it and its decision, and each tool filters by edge kind, stance or decision.

- [#8441](https://github.com/stella/stella/pull/8441) [`a188bba`](https://github.com/stella/stella/commit/a188bba1f054cebf94c8d66505e617c382db07ca) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `lists.verifications.graph.get` gives each claim the printed number of the paragraph it sits in (`paragraph`) and each source link the source's `quote`; `lists.verifications.get` gives each claim its `paragraph`.

- [#8441](https://github.com/stella/stella/pull/8441) [`a188bba`](https://github.com/stella/stella/commit/a188bba1f054cebf94c8d66505e617c382db07ca) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Add `lists.verifications.graph.get`: reads the verification graph of one list, a page of verified documents at a time: their claims with the verdict as reviewers see it, the list's facts (held, tier, off the list), the documents those facts come from, each claim's links to the facts it cites or conflicts on, and each fact's source locators.

- [#8408](https://github.com/stella/stella/pull/8408) [`40a7114`](https://github.com/stella/stella/commit/40a71140af64d782c7ec4036f0b59d2d12422760) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `matters.get` reads one matter, archived ones included, and `matters.contacts.list` lists a matter's parties in their roles. `matter add-member` and `matter remove-member` (and `matters.members.add`/`.remove`) now need the matters write consent instead of the admin one; who may run them is unchanged.

- [#8407](https://github.com/stella/stella/pull/8407) [`5fdff95`](https://github.com/stella/stella/commit/5fdff956561a942bb851fe9d41a44f9cb3a9c292) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `matters.member-candidates.list` lists the people of your organization a matter can be shared with, for `matters.create` and `matters.members.add`.

- [#8456](https://github.com/stella/stella/pull/8456) [`fb0f549`](https://github.com/stella/stella/commit/fb0f5491dbfbe88e6da0ac09239e5f5ead1f8651) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `matters.matter-numbering.get` reads the organization's matter-number pattern and its padding, so a matter number can be checked against them without reading the organization's settings.

- [#8438](https://github.com/stella/stella/pull/8438) [`ffc2eaf`](https://github.com/stella/stella/commit/ffc2eaf28308dac71baf5a8a3652c5c997e749b4) Thanks [@jan-kubica](https://github.com/jan-kubica)! - An organization's run limits answer with `run_active_limit_reached` and `run_daily_limit_reached` for list verifications, fact extractions and document reviews alike; the exit classes are unchanged.

- [#8537](https://github.com/stella/stella/pull/8537) [`001c640`](https://github.com/stella/stella/commit/001c640e64cb00e3948bdf68a18a40347c65a40f) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Refresh the supported chart, editor, icon, and styling dependency versions.

- [#8458](https://github.com/stella/stella/pull/8458) [`cff2057`](https://github.com/stella/stella/commit/cff20574a28919904ab2f7cb95bbf3f214a88db3) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `tasks.delete` deletes one task from its matter at the matters write consent, as `delete_task` does; anything that is not a task is not found.

- [#8458](https://github.com/stella/stella/pull/8458) [`cff2057`](https://github.com/stella/stella/commit/cff20574a28919904ab2f7cb95bbf3f214a88db3) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `tasks.list` lists anyone's or unassigned tasks (`assignee`), one matter's (`matterId`), finished ones too (`openOnly=false`) and those due on or before a day (`dateTo`); without them it lists the caller's own open tasks as before.

- [#8454](https://github.com/stella/stella/pull/8454) [`b5df027`](https://github.com/stella/stella/commit/b5df0276c1c7e3f00f2b392fa11666e9801d63b8) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `lists.verifications.get` returns `unreadParts`: the text a completed run could not read, each from a `start` to an `end` edge (a block id and an offset). No claim was looked for there; verify the document again to read it. Empty when the run read everything.
- Updated dependencies [[`001c640`](https://github.com/stella/stella/commit/001c640e64cb00e3948bdf68a18a40347c65a40f)]:
  - @stll/agent-input@0.4.4

## 6.11.1

### Patch Changes

- [#8352](https://github.com/stella/stella/pull/8352) [`f4683ca`](https://github.com/stella/stella/commit/f4683ca55ff4b4d3e000845611da901904ae35ff) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `skills.resources.create` and `skills.resources.update` accept resource files up to 2,000,000 characters, up from 100,000. `skills.resources.upload` rejects a file whose text exceeds that limit instead of truncating it.

- [#8340](https://github.com/stella/stella/pull/8340) [`bb5330e`](https://github.com/stella/stella/commit/bb5330e5f026aa20fe223b9cc5450d482991d5c0) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `lists.verifications.create` takes `paragraphs` (`82-136`) to check only that range of the document's paragraphs, by the numbers the document prints on them; a range the document does not have is refused. Runs report their `scope`.

## 6.11.0

### Minor Changes

- [#5798](https://github.com/stella/stella/pull/5798) [`a428d7d`](https://github.com/stella/stella/commit/a428d7d0845eb4cc849a4384e65f20666e66c621) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Add the `data-exports` capabilities: start an organization data export, list and read exports, and get download links for their parts and manifest.

- [#6660](https://github.com/stella/stella/pull/6660) [`ab7a496`](https://github.com/stella/stella/commit/ab7a4968b8e0e52dd7006c0b13c0e3096d65c0c7) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Clear law history for the selected country.

### Patch Changes

- [#6815](https://github.com/stella/stella/pull/6815) [`3e19e3e`](https://github.com/stella/stella/commit/3e19e3ea27fe2071bdc0d562d0abb0450a666cb4) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Include the pending Brazil jurisdiction in generated CLI contract schemas.

- [#8341](https://github.com/stella/stella/pull/8341) [`bd9660d`](https://github.com/stella/stella/commit/bd9660dc779559dd6750f3edf3386f8cb7f2b373) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `conflict-checks.list`, `.get`, `.create`, `.review` and `.link` run and record internal conflict-of-interest checks where a deployment enables them.

- [#8188](https://github.com/stella/stella/pull/8188) [`8110007`](https://github.com/stella/stella/commit/81100072265ab161356dc559e29aba9ab910bf17) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `resolve_law_citation` resolves article citations (`čl. 38`, `článok 46`) to their article, and a bare number to the article when the act has no section of that number.

- [#8325](https://github.com/stella/stella/pull/8325) [`1e121e9`](https://github.com/stella/stella/commit/1e121e9c7b6f054d44827b4a216b8ac1ffb21874) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Add `lists.verifications.claim-rechecks.create`: checks one verified claim again against the list's current facts and records the new grade as a review event, leaving the run's claim unchanged. Claim reviews accept `fact-link` to link or unlink a fact of the verified list, and the review history lists links and re-checks.

- [#8369](https://github.com/stella/stella/pull/8369) [`6ecc506`](https://github.com/stella/stella/commit/6ecc50659b97b0e0362b6f8802357d8814e3dc7a) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `lists.verifications.get` returns `carryOver`: what a verification took from the previous verification of the same document against the same list. Notes and fact links follow a claim with the same words or with edited words in the same paragraph or page; other reviewer decisions follow only the same words with an unchanged verdict. It counts the reviewed claims that came across whole and lists the rest as `text-changed`, `verdict-changed`, `unmatched` or `ambiguous`. `lists.verifications.claim-reviews.list` entries carry `carriedFrom`, the earlier verification an action was first taken on.

- [#8338](https://github.com/stella/stella/pull/8338) [`9beb462`](https://github.com/stella/stella/commit/9beb46276580e9949fa6d6d3852d121f1a0b8525) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Add `sharepoint.sites.list`, `sharepoint.drives.list` and `sharepoint.drives.items.list` to browse SharePoint sites, document libraries, OneDrive and folders with your own connected Microsoft account, and `sharepoint.imports.create` to copy chosen files into a matter as documents. Importing a file again adds a version only when its content changed. They are available when the deployment enables SharePoint and your organization has turned the connection on.

- [#8336](https://github.com/stella/stella/pull/8336) [`3f1f76f`](https://github.com/stella/stella/commit/3f1f76f4ad2af44458ae6e89c5538e32709767e1) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `skills.upload` and `uploads.create` (purpose `agent_skill`) accept skill packs up to 50 MB, up from 2 MB. A pack may hold up to 1,000 files, 50 MB uncompressed and 500 resources. `skills.upload` now also answers the installed skill's `name`.

- [#8362](https://github.com/stella/stella/pull/8362) [`5221098`](https://github.com/stella/stella/commit/5221098a06bcc7decbe451071b9af0791df76d1d) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `tasks.create` accepts an idempotency key: a retried create with the same key returns the first task or list item instead of creating another.
- Updated dependencies []:
  - @stll/agent-input@0.4.3

## 6.10.0

### Minor Changes

- [#5730](https://github.com/stella/stella/pull/5730) [`bb3c063`](https://github.com/stella/stella/commit/bb3c0631575a9cb18be3688c80fbb16819802dfd) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Read and update organization-wide AI instructions, including the `--ai-instructions` option for organization settings.

### Patch Changes

- [#8290](https://github.com/stella/stella/pull/8290) [`ceb5745`](https://github.com/stella/stella/commit/ceb5745c39fd4dc6676676cdc797dc5dafc1dc54) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Add `chat.threads.read-state.update` and `chat.threads.pin-state.update`: mark one of your chats read or unread, and pin it to the top of your list or unpin it. `chat.threads.list` now says, for each chat, whether you have read its latest answer and whether you pinned it, and takes `pinState` to list only pinned or only unpinned chats.

- [#8317](https://github.com/stella/stella/pull/8317) [`4571450`](https://github.com/stella/stella/commit/4571450505b901883f85e9d5ff68de355bd0c986) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `chat.threads.read-state.update` and `chat.threads.pin-state.update` describe that asking for the state a chat already has changes nothing and notifies none of your devices.

- [#8282](https://github.com/stella/stella/pull/8282) [`fdc86ae`](https://github.com/stella/stella/commit/fdc86ae113bd086fda0d174b200f59dce7abeaa1) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `entities.files.list` returns each file's size in bytes.

- [#8283](https://github.com/stella/stella/pull/8283) [`b387911`](https://github.com/stella/stella/commit/b3879115ee4a9517c74c212325165bb9cd7409da) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `lists.verifications.get` returns each claim's qualifiers: caveats beside its verdict that never change it (the record is not expected to speak to the point, a cited fact has a different scope, every fact it rests on is unsourced, or it rests on a held fact).

- [#8309](https://github.com/stella/stella/pull/8309) [`7813e23`](https://github.com/stella/stella/commit/7813e230de265794852ca9147146bc21f49b792b) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `lists.verifications.claim-reviews.create` requires `reason` on `override`, `reopen` and `record-conflict` actions and takes an optional one on `status`, which can now also be `needs-evidence` (open until the record can answer it; never accepted in bulk). `lists.verifications.claim-reviews.list` reads a verification's review history, newest first: who acted, when, the action, its reason, and the claim's disposition just before and after, filterable by claim, action kind and reviewer.

- [#8243](https://github.com/stella/stella/pull/8243) [`aa71bbb`](https://github.com/stella/stella/commit/aa71bbba70829a96ad63d85d42d94c0a60578d24) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Add `lists.fact-extractions.create`: stella reads evidence documents and proposes their facts, each citing the passage it comes from, as generation candidates to accept or reject.

- [#8236](https://github.com/stella/stella/pull/8236) [`efafd07`](https://github.com/stella/stella/commit/efafd0742a3e6818cc18113f060d2e01c2dd8956) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Generation candidates of fact items carry their proposed fact details: submitting accepts them, listing returns them, and accepting a fact writes them onto the item. Generation runs list who produced them. A candidate name is held to the task name bound and a source quote to 2,000 characters.

- [#8305](https://github.com/stella/stella/pull/8305) [`05f2f90`](https://github.com/stella/stella/commit/05f2f9073e6eb927ca6bb2a9a120970f6124359a) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `lists.source-documents.update` marks a document as testimony (a witness statement, interview note or transcript) or a record for one list's facts, and `lists.source-documents.list` reads the kind of each named document. `lists.items.list` returns each fact's tier (`document`, `testimony` or `unsourced`); `lists.verifications.get` returns the tier of each pinned fact in place of `sourcing`, the `testimony-only` qualifier, and for a record conflict the fact suggested to govern it.

## 6.9.0

### Minor Changes

- [#8178](https://github.com/stella/stella/pull/8178) [`4f1cb55`](https://github.com/stella/stella/commit/4f1cb55d3b32c02e2913813d2d5634af2fe88271) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Adds `guidance search` and `guidance read` for regulator guidance served by stella.

### Patch Changes

- [#8172](https://github.com/stella/stella/pull/8172) [`23f7f99`](https://github.com/stella/stella/commit/23f7f992d6cc1070dd3799beffe477e797ed2362) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Reading case-law citations accepts `detail: compact` for short passages and `passage_query` to keep only citations whose citing paragraph holds given words.

- [#8166](https://github.com/stella/stella/pull/8166) [`e25f865`](https://github.com/stella/stella/commit/e25f8658da8918e08519a1818ef9c4cf2c711dbd) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `case-law search` accepts `--docket-registers` and `--senate` to filter Czech and Slovak decisions by their docket.

- [#8164](https://github.com/stella/stella/pull/8164) [`f0b45d2`](https://github.com/stella/stella/commit/f0b45d25b1c2d8813ea028e3b0a36b219d412f27) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `case-law search` and `case-law read` accept `--preferred-language` to return a decision in that language where a version exists.

- [#8176](https://github.com/stella/stella/pull/8176) [`7770328`](https://github.com/stella/stella/commit/777032868a3d921d9932673937fd687300a762a4) Thanks [@jan-kubica](https://github.com/jan-kubica)! - The case-law search `provision` description no longer offers EU provisions, which have no recorded links yet; name them in the query instead.

- [#8168](https://github.com/stella/stella/pull/8168) [`04bec78`](https://github.com/stella/stella/commit/04bec78f6570b722b6269b996c7c6b4588e43f12) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `case-law read` accepts `--resume-after` to continue a query's matches and `--section court_reasoning` to restrict them, reporting when the boundary was not found.

- [#8171](https://github.com/stella/stella/pull/8171) [`adfa8f1`](https://github.com/stella/stella/commit/adfa8f1f4ad88cddc45d94f3fe86516a4a22495d) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `search_case_law` returns the phrasings that finished when others run out of time, and the returned cursor runs those phrasings again.

- [#8162](https://github.com/stella/stella/pull/8162) [`1fd0738`](https://github.com/stella/stella/commit/1fd0738aa53af83db7229285149db7b42051c98b) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `search_case_law` reports a total only when the call names facets, for a single phrasing.

- [#8137](https://github.com/stella/stella/pull/8137) [`6fe6aa0`](https://github.com/stella/stella/commit/6fe6aa052474508b3b0c784298231bf77d168c41) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `organization-settings get` also returns `localRunMaxApprovalMode`, the most a chat turn run on a member's computer may do without asking.

- [#8183](https://github.com/stella/stella/pull/8183) [`6f5b448`](https://github.com/stella/stella/commit/6f5b4481750c601bd1935a042789287ccfb61728) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `search_case_law` and `search_legislation` can answer `status: "running"` with `continuation_token` when a search outlives its response deadline, instead of timing out. Calling again with the token collects the answer. Two new error codes: `continuation_expired` and `public_read_unfinished`.

## 6.8.3

### Patch Changes

- [#7940](https://github.com/stella/stella/pull/7940) [`ad81543`](https://github.com/stella/stella/commit/ad81543e9c85c79cc921caa5b72d7ee39cde94c3) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `properties create` and `properties batch-create` accept `toolType: "ai-model"` for a money column, and `properties prompt-suggest` accepts the `money` content type. An AI money column requires the `table-analysis` feature.

- [#7948](https://github.com/stella/stella/pull/7948) [`f0bb587`](https://github.com/stella/stella/commit/f0bb587b3b56b0f59c2e366c6fbf844a1d85a123) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `fields cell-metadata-update` accepts `overrideReason`: why a person replaced the value a run produced in a cell. It is refused with `cell_override_absent` on a cell that holds no such replacement.

- [#7924](https://github.com/stella/stella/pull/7924) [`8bcf336`](https://github.com/stella/stella/commit/8bcf336068af58ccb4a28150967aa128e586ba88) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Update compatible runtime dependencies: `@stll/time` 0.4.2, `temporal-polyfill` 1.0.6, `lucide-react` 1.65.0, Tiptap 3.32.1 and the MCP client 2.4.0.

- [#8045](https://github.com/stella/stella/pull/8045) [`f89caa2`](https://github.com/stella/stella/commit/f89caa2e730c7da753ccd0efe2e67785e77732cf) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `stella case-law read --query` says which words a query with no match could not find together, and which query to try next. It still returns no paragraph unless one holds every word.

- [#8046](https://github.com/stella/stella/pull/8046) [`34d9234`](https://github.com/stella/stella/commit/34d923482605050a0c62be2e17b3e820886cea0d) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `stella case-law search`, `stella legislation search` and `stella legislation read` results carry the publisher link once, as `source_url`. The duplicate `sourceUrl` field is gone.

- [#8041](https://github.com/stella/stella/pull/8041) [`72ba870`](https://github.com/stella/stella/commit/72ba8701d59996f51b43a4f77b3aa42411f355f1) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `stella case-law resolve` returns a decision's identity and whether its text can be read, not the text. Read the text with `stella case-law read`.
- Updated dependencies [[`8bcf336`](https://github.com/stella/stella/commit/8bcf336068af58ccb4a28150967aa128e586ba88)]:
  - @stll/agent-input@0.4.2

## 6.8.2

### Patch Changes

- Carry the current generated tool registry. No command changes.

## 6.8.1

### Patch Changes

- [#7887](https://github.com/stella/stella/pull/7887) [`f902f3b`](https://github.com/stella/stella/commit/f902f3b736adb0ac24e749876e319ad554cdc710) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `search_case_law` returns the phrasings that finished when another phrasing runs out of its time budget; that phrasing reports a `time_budget` truncated outcome and a `phrasing_timed_out` warning instead of failing the call.

## 6.8.0

### Minor Changes

- [#5808](https://github.com/stella/stella/pull/5808) [`620ff13`](https://github.com/stella/stella/commit/620ff13b01484e4863fdc938a6ee9bf1a2db5a52) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Add organization data-box settings commands and expose data-box messages through matter correspondence reads and channel filtering.

### Patch Changes

- [#6937](https://github.com/stella/stella/pull/6937) [`3fdce69`](https://github.com/stella/stella/commit/3fdce69a4490b2d55483c1c6b8e56dd4eb722a57) Thanks [@jan-kubica](https://github.com/jan-kubica)! - A reader mark keeps the words either side of its quote, and listing marks reports each passage as placed at the anchor where its words are now or as orphaned when the document's current text has no single place for them.

## 6.7.1

### Patch Changes

- [#7606](https://github.com/stella/stella/pull/7606) [`6c907e2`](https://github.com/stella/stella/commit/6c907e206ce59165e77e0714b8302160b396d56a) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Use the stella CLI display name and show a themed sign-in completion page with organization context. The browser shows "Signed in" only after the CLI has exchanged the code and saved the credential; otherwise it names what failed and how to retry.

## 6.7.0

### Minor Changes

- [#7569](https://github.com/stella/stella/pull/7569) [`4e29565`](https://github.com/stella/stella/commit/4e2956596d0f3b7685341d263192cd0131dcd212) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Add a capability that deletes several contacts at once and reports, per contact, whether it was deleted or why it was kept.

## 6.6.3

### Patch Changes

- [#7618](https://github.com/stella/stella/pull/7618) [`e9788a3`](https://github.com/stella/stella/commit/e9788a3d95a36f9867195899b98a8760a3733683) Thanks [@jan-kubica](https://github.com/jan-kubica)! - audit-logs.list accepts a performer filter: people for entries members and their agents performed, automations for entries background services wrote.

## 6.6.2

### Patch Changes

- [#7147](https://github.com/stella/stella/pull/7147) [`6437ee1`](https://github.com/stella/stella/commit/6437ee114994c67fdc87348c0ac16d21daee6df4) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Allow matter-list requests to filter matters by active or archived status.

## 6.6.1

### Patch Changes

- [#7839](https://github.com/stella/stella/pull/7839) [`d35400e`](https://github.com/stella/stella/commit/d35400e1f22707188c32659ca94b2e74ca84b527) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `set_field_value` accepts `null` as an int value, which clears the cell.

- [#7616](https://github.com/stella/stella/pull/7616) [`bd8e585`](https://github.com/stella/stella/commit/bd8e585d1c18484955d354b23ca36374d4a08867) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Accept vendor schema annotations, cache trusted registry projections between commands, serialize token refreshes, and distinguish missing scopes, disabled features, incompatible protocols and commands unknown to the server. Add template list paging and validate every generated list and curated command binding against the server contract. Resolve effective scope grants once for command discovery and execution.

  Keep template pagination stable after boundary deletion, allow unrelated credential refreshes to overlap, and report registry persistence failures consistently.

- [#7845](https://github.com/stella/stella/pull/7845) [`abe39ba`](https://github.com/stella/stella/commit/abe39ba8cf2b6828e0fe4663a09c006cc8629d5a) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `invoices.prefill` returns `issueBlockers`, what would stop the new invoice from being issued. `invoices.transition` refuses to finalize an invoice without a seller profile or a default number series with the codes `invoice_seller_profile_missing` and `invoice_number_series_missing`.

- [#7840](https://github.com/stella/stella/pull/7840) [`98d0c2e`](https://github.com/stella/stella/commit/98d0c2eccf00a9445d55a110d1a124e2fbb2785a) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `rates.create` makes a matter's first rate table its default, and `rates.delete` can remove a matter's last table.
- Updated dependencies []:
  - @stll/agent-input@0.4.1

## 6.6.0

### Minor Changes

- Contact create and import no longer accept a contact `id`; the server mints each contact's id and returns it.

### Patch Changes

- `entities.files.list` takes a `search` text that keeps only documents whose file name or name contains it, ignoring case and accents.

- The `matters.update` capability accepts `billingNarrativeLanguage`, the BCP-47 language a matter's billing narratives are written in, or null to clear it.
- Updated dependencies []:
  - @stll/agent-input@0.4.0

## 6.5.1

### Patch Changes

- Keep provision-filtered case-law searches bounded. Exhausting the candidate budget returns a successful partial or empty page with a continuation cursor; only a statement timeout returns the retryable timeout response.

- Add `defaultTranscriptionModelId`, the cheapest transcription model offered in a region. The `dictation transcribe` capability no longer requires a model: without one the server uses that default for the organization's region.

- `search.results.list` searches across the matters you can open, by text and filters, with `stella:read`. Assistant chat results need `stella:chat`.

## 6.5.0

### Minor Changes

- [#7607](https://github.com/stella/stella/pull/7607) [`34a741f`](https://github.com/stella/stella/commit/34a741fa7878e68f1cf01093d1208719e783df75) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Add `stella organization create` and request organization creation consent during CLI login.

- [#7641](https://github.com/stella/stella/pull/7641) [`4370f68`](https://github.com/stella/stella/commit/4370f6896e6db5adf073e9d773d795e2e722b002) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Add statute provision links to matters for Czech and Slovak law through the API capabilities, MCP, and CLI.

- [#7680](https://github.com/stella/stella/pull/7680) [`cfb3814`](https://github.com/stella/stella/commit/cfb381485ca6560ad4e510c2c15d347b03dc2914) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Add a team time report read capability with grouped recorded time and period summaries.

### Patch Changes

- Updated dependencies [[`34a741f`](https://github.com/stella/stella/commit/34a741fa7878e68f1cf01093d1208719e783df75)]:
  - @stll/agent-input@0.3.0

## 6.4.0

### Minor Changes

- [#7633](https://github.com/stella/stella/pull/7633) [`ea026da`](https://github.com/stella/stella/commit/ea026da403d121c9894049e1dd7f803120a73577) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Allow organization owners and admins to change an existing organization's slug through generated capabilities, with an opaque identifier option and shared slug validation.

### Patch Changes

- [#7241](https://github.com/stella/stella/pull/7241) [`921193e`](https://github.com/stella/stella/commit/921193ee4b5062a5c221e68d367ca0829be7dec2) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Activity log entries for a resource type this version does not recognise report their recorded changes as withheld instead of empty.

- [#7610](https://github.com/stella/stella/pull/7610) [`5065f5e`](https://github.com/stella/stella/commit/5065f5eeed5d4504675d06884436a677a2e25f78) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `stella auth login` signs in as the client the server publishes for the CLI and no longer registers a client of its own. A server whose authorization server cannot identify the CLI that way (no https issuer, or no client metadata document support) is refused; use an API key there.

## 6.3.0

### Minor Changes

- [#7624](https://github.com/stella/stella/pull/7624) [`43ac3de`](https://github.com/stella/stella/commit/43ac3dec8b3fec9aff8843eecbd8ffe5e16e138a) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Run JSONL operations with `stella batch`, bounded concurrency, ordered results, local validation, and resumable success receipts. Forward idempotency keys for replay-capable capabilities and preserve uncertain write outcomes for reconciliation. Bulk capability ID flags accept comma-separated values or `@file` and respect endpoint chunk limits.

- [#7635](https://github.com/stella/stella/pull/7635) [`c442a44`](https://github.com/stella/stella/commit/c442a44c7142c39a92ec639dadb29fc43dd43342) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Rename the save task inputs to `assignee` and `description`.

### Patch Changes

- [#7350](https://github.com/stella/stella/pull/7350) [`27375ef`](https://github.com/stella/stella/commit/27375ef28c854e8341c537d18e910ca68b17e883) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Add transcription model metadata and a file-input dictation capability description.

- [#5807](https://github.com/stella/stella/pull/5807) [`35f52af`](https://github.com/stella/stella/commit/35f52afe993eb7c2e4f1f1079896ab6cae06a975) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Expose import provenance fields and the batch contact import capability.

- [#7586](https://github.com/stella/stella/pull/7586) [`2e4e528`](https://github.com/stella/stella/commit/2e4e5285900659c6cfd6da7650a55cc67eb9485e) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `matters.members.list` lists a matter's members, with each user's id, name, email and image, to an access token with `stella:read`. Tasks take assignees with `stella:matters_write`.

## 6.2.2

### Patch Changes

- [#7604](https://github.com/stella/stella/pull/7604) [`71cfcf3`](https://github.com/stella/stella/commit/71cfcf376f59bdabb1358ebace6692c8db6fe3e3) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Resolve Slovak statute citations and look up acts by number.

## 6.2.1

### Patch Changes

- [#7351](https://github.com/stella/stella/pull/7351) [`ed2a1a6`](https://github.com/stella/stella/commit/ed2a1a6c7d277f9c87034b3dd35b67042da9df05) Thanks [@jan-kubica](https://github.com/jan-kubica)! - matters.update accepts expectedClientId and refuses a client change when the matter client no longer matches it.

## 6.2.0

### Minor Changes

- [#5582](https://github.com/stella/stella/pull/5582) [`26685b8`](https://github.com/stella/stella/commit/26685b8622393a3383c305c5cf5c1222b1f6d861) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Add personal account export request, status, and authenticated download-link commands with explicit account-export OAuth consent.

### Patch Changes

- [#7148](https://github.com/stella/stella/pull/7148) [`2e7e0e7`](https://github.com/stella/stella/commit/2e7e0e700343a2cb1d8699972215690bb84d6507) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Describe disabled analysis generation and source restrictions with distinct availability codes.

## 6.1.4

### Patch Changes

- [#7197](https://github.com/stella/stella/pull/7197) [`707df70`](https://github.com/stella/stella/commit/707df70b8b242cb3b77ede702c972ab5848c8f87) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Return publisher-withdrawal markers in matter-link results.

## 6.1.3

### Patch Changes

- [#7373](https://github.com/stella/stella/pull/7373) [`a29ecf8`](https://github.com/stella/stella/commit/a29ecf87046217f6dfe2d2778271fffeb5c53be1) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Expose other-court docket candidates and court mismatch results in case-law resolution.

## 6.1.2

### Patch Changes

- [#7222](https://github.com/stella/stella/pull/7222) [`30ac91c`](https://github.com/stella/stella/commit/30ac91c66e02b341932af6b2eb33d3ab34c472fe) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Describe contact birth dates with one precision-aware rule in the generated MCP contract: a birth date cannot lie in the future or before 1900.

- [#7355](https://github.com/stella/stella/pull/7355) [`23c50da`](https://github.com/stella/stella/commit/23c50da1f61fb0b8f5d2b1bfe030fa136d007c5e) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Support rates per activity code and hour caps on billing arrangements.

- [#7178](https://github.com/stella/stella/pull/7178) [`d86d490`](https://github.com/stella/stella/commit/d86d490c06a74395109041a7ab39581f55e3201a) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `capability invoices payments-create`, `payments-list` and `payments-void` record, list and void payments on a finalized or sent invoice; recording payments that reach the total marks it paid, which replaces the `mark_paid` transition.

- [#7210](https://github.com/stella/stella/pull/7210) [`797fa1c`](https://github.com/stella/stella/commit/797fa1ccd5ed168dff70835a9cdaac2668464613) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Expose distinct limiter store, admission configuration, organization state and lease refusal codes in the generated MCP contract and CLI exit mapping.

- [#7349](https://github.com/stella/stella/pull/7349) [`8dc5ea6`](https://github.com/stella/stella/commit/8dc5ea6da463971430943471c2ad596294a05dc7) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Add `capability matters vocabulary-get` to read a bounded vocabulary sample for a matter.

- [#7296](https://github.com/stella/stella/pull/7296) [`a3b49ee`](https://github.com/stella/stella/commit/a3b49eebfc32c56bd8607a92dfbcb4722d96571c) Thanks [@jan-kubica](https://github.com/jan-kubica)! - List item source and generation candidate locators accept character offsets, a PDF page digest and boxes, and refuse unknown fields.

## 6.1.1

### Patch Changes

- [#7188](https://github.com/stella/stella/pull/7188) [`5aeb625`](https://github.com/stella/stella/commit/5aeb6257e2457a300fd4db319b612ebd00878f4d) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Preserve retry hints and advisory delays for concurrent public-law reads.

## 6.1.0

### Minor Changes

- [#6189](https://github.com/stella/stella/pull/6189) [`34faed5`](https://github.com/stella/stella/commit/34faed5563266a9b413f4e8ca2cc6fe9f57bd179) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Prepare a matter's next invoice with `invoices prefill`, and create prefilled drafts that bill expenses and billed-time changes in one `invoices create` call. Seller profiles record whether the issuer is a VAT payer (`vatPayer`).

### Patch Changes

- [#7183](https://github.com/stella/stella/pull/7183) [`7b30990`](https://github.com/stella/stella/commit/7b3099091efa5a049d157b586adac10fff6c0089) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Expose pending and unprobeable case-law removal reconciliation counts.

- [#7159](https://github.com/stella/stella/pull/7159) [`0f6787d`](https://github.com/stella/stella/commit/0f6787d847630e67782f3a188a4f31d02e2554ad) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `matters delete` refuses a matter that has time entries, expenses or invoices; archive it instead to keep its billing records.

- [#7009](https://github.com/stella/stella/pull/7009) [`d2d46a7`](https://github.com/stella/stella/commit/d2d46a7f6d7e16a64822cd955694a010a6c19dc3) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Expose the public read timeout error code in the generated MCP contract and map it to the server exit class.

- [#5603](https://github.com/stella/stella/pull/5603) [`72d2f00`](https://github.com/stella/stella/commit/72d2f00484a189e4b069bf77fc0bd86f4588ecfd) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Serve shipped skill guidance in the CLI resource catalog.

- [#5603](https://github.com/stella/stella/pull/5603) [`72d2f00`](https://github.com/stella/stella/commit/72d2f00484a189e4b069bf77fc0bd86f4588ecfd) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Expose shipped skill guidance through CLI reference resources.

- [#7160](https://github.com/stella/stella/pull/7160) [`61c786f`](https://github.com/stella/stella/commit/61c786fedac65aee81af9f2c210d2edbedd4b981) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `tasks list` lists your open tasks across every matter you can open, soonest due first, each naming its matter.

- [#7171](https://github.com/stella/stella/pull/7171) [`6ead297`](https://github.com/stella/stella/commit/6ead2978e0c1fdeaf42977b4c64c25e90d2f5eb8) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `time-entries approval-queue return` returns up to 200 entries with one comment and answers per entry, and `time-entries update` moves a draft to another matter with `moveToWorkspaceId`.

- [#7107](https://github.com/stella/stella/pull/7107) [`a640880`](https://github.com/stella/stella/commit/a6408801b667a761f77f46db628184ebec586be9) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `time-entries me suggestions list` lists your pending suggested time entries across matters for up to a week, and `time-entries me list` takes an `endDate` to cover up to seven work dates with per-day totals.

- [#7127](https://github.com/stella/stella/pull/7127) [`3131d0d`](https://github.com/stella/stella/commit/3131d0dde83bd987c1176a951917083e6df38a06) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `time-entries me submissions create` submits your draft time for up to a week to your approvers, and the approval queue now lists submitted entries only.
- Updated dependencies []:
  - @stll/agent-input@0.2.2

## 6.0.2

### Patch Changes

- [#7041](https://github.com/stella/stella/pull/7041) [`38a1dc9`](https://github.com/stella/stella/commit/38a1dc9c439f037dee25d10112da9f26d6cfa2d9) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Expose explicit case-law facet selection; searches omit facets unless requested.

## 6.0.1

### Patch Changes

- [#7018](https://github.com/stella/stella/pull/7018) [`16d1f58`](https://github.com/stella/stella/commit/16d1f58e9f0670401d13294d3199afedd92a4b9d) Thanks [@jan-kubica](https://github.com/jan-kubica)! - The case-law search `sort` option's description now says that `newest` lists undated decisions last instead of leaving them out.

## 6.0.0

### Major Changes

- [#6947](https://github.com/stella/stella/pull/6947) [`e67e5f9`](https://github.com/stella/stella/commit/e67e5f9173316aa577c7a7a4a32c0c7b954b1091) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `organization-settings document-ocr-availability get` reports `type` (`live`, `batched` or `unconfigured`) in place of `available`, and a queued `entities ocr create` response carries the `availability` it was accepted under.

### Patch Changes

- [#6908](https://github.com/stella/stella/pull/6908) [`4255127`](https://github.com/stella/stella/commit/4255127c504a9fd486a41ca18b7aa37729eea29a) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `case-law coverage` for a listed country that holds no case law yet (Austria, the United Kingdom, the United States) reports it as unavailable with the reason, instead of failing with "Case-law country not found".

- [#6829](https://github.com/stella/stella/pull/6829) [`f2ce46f`](https://github.com/stella/stella/commit/f2ce46f514d410a50203e6dfafca0e4c30424b8f) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `stella search-history list` accepts a country to list one jurisdiction's entries, and each entry names its jurisdiction.

## 5.8.0

### Minor Changes

- [#5889](https://github.com/stella/stella/pull/5889) [`d37bee5`](https://github.com/stella/stella/commit/d37bee5c2641eb1d2dc32f05da7d1dca52d6474a) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `skills create` and `skills update` accept `invocation` (`auto` or `manual`), and `skills get` and `skills list` report it: a `manual` skill runs only when the user invokes it.

- [#5889](https://github.com/stella/stella/pull/5889) [`d37bee5`](https://github.com/stella/stella/commit/d37bee5c2641eb1d2dc32f05da7d1dca52d6474a) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `skills create` and `skills from-blueprint create` accept `boundWorkspaceId` or `boundClientId` to make a skill available only in one matter or for one client, and `skills get` and `skills list` report the binding.

### Patch Changes

- [#6838](https://github.com/stella/stella/pull/6838) [`b817801`](https://github.com/stella/stella/commit/b8178018739a464c0933f209992226505c06dc60) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Cursor can connect to the stella MCP server: a public client that registers a private-use callback without stating an application type registers as a native app, and scopes stella does not offer are left out of registrations and authorizations instead of failing them. The consent screen shows the app callback a code returns to.

## 5.7.1

### Patch Changes

- [#6710](https://github.com/stella/stella/pull/6710) [`212eb0a`](https://github.com/stella/stella/commit/212eb0a8bbccd3e3405ee69e2bc1d3051786672b) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Read capability input schemas in their standard JSON Schema form: string literal unions stay enum flags whether or not each value states its type, file inputs state their size cap as `x-maxBytes`, and inputs list only the defaults the API applies.

## 5.7.0

### Minor Changes

- [#6035](https://github.com/stella/stella/pull/6035) [`6f99564`](https://github.com/stella/stella/commit/6f99564f57fdcda47a4a52cfeead821ec1858533) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `stella capability list` takes `--query <text>` to search capabilities by id, title and description.

## 5.6.0

### Minor Changes

- [#6834](https://github.com/stella/stella/pull/6834) [`dd7e7eb`](https://github.com/stella/stella/commit/dd7e7eb5379b3f95f2806cb6fcd1ebaeedb87da0) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Invoice export offers a Peppol BIS Billing 3.0 format for Slovak sellers.

## 5.5.0

### Minor Changes

- [#6809](https://github.com/stella/stella/pull/6809) [`0b3bcae`](https://github.com/stella/stella/commit/0b3bcae5f2ab01d64b9182f76b587bc973a2f168) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Finalizing a VAT invoice in a currency other than the seller country's VAT currency records the official exchange rate for its tax point and states the VAT in that currency.

## 5.4.0

### Minor Changes

- [#6559](https://github.com/stella/stella/pull/6559) [`23d1bd0`](https://github.com/stella/stella/commit/23d1bd032baa9c0c75623d0cc2c09710d6c3b312) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Add the folder-from-selection capability: create a folder and move a selection into it atomically.

- [#6780](https://github.com/stella/stella/pull/6780) [`6e05ee0`](https://github.com/stella/stella/commit/6e05ee01231be81f8ce70f702898166e7c97249c) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Invoice line commands accept an exemption basis, the legal provision printed for an exempt or non-VAT-payer line, and the VAT rate preset command accepts Poland.

### Patch Changes

- [#6701](https://github.com/stella/stella/pull/6701) [`9191b62`](https://github.com/stella/stella/commit/9191b623f5f18a4759ac376faeae82cc18877569) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `stella case-law search` accepts Slovakia, Hungary and the EU, and `stella legislation search` accepts Slovakia.

- [#6332](https://github.com/stella/stella/pull/6332) [`fb05250`](https://github.com/stella/stella/commit/fb05250ee7cab1ceeafde842797a76c7424eebdc) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Update the generated company-registry lookup contract for verified KRS name searches.

- [#5894](https://github.com/stella/stella/pull/5894) [`678a9d5`](https://github.com/stella/stella/commit/678a9d5c93cd72ff4d94d0bdb23c159982f710c9) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Add strict whole-token numeric parsers for machine input. Reject malformed CLI pagination tokens while preserving localized tool-value normalization.
- Updated dependencies [[`678a9d5`](https://github.com/stella/stella/commit/678a9d5c93cd72ff4d94d0bdb23c159982f710c9)]:
  - @stll/agent-input@0.2.0

## 5.3.1

### Patch Changes

- [#5827](https://github.com/stella/stella/pull/5827) [`6f18636`](https://github.com/stella/stella/commit/6f186366c1749c64e0fdcf6f54d29dc746017155) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Comment on the claims of a list verification: `lists.verifications.claim-comments.list`, `.create`, `.update` and `.delete` read, add, change and remove comments on one claim, private unless shared with the matter.

## 5.3.0

### Minor Changes

- [#6118](https://github.com/stella/stella/pull/6118) [`1f90c6b`](https://github.com/stella/stella/commit/1f90c6bdff83b54bd905a9087a0b132bf553fe25) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Add `stella capability` commands for document redline suggestions (`docx-suggestions list`, `resolve`, `revert`), assistant memory (`memories list`, `create`, `update`) and notifications (`notifications list`, `read-state-update`).

  Memory writes use their own consent scope; memory and redline writes require confirmation for each call.

- [#6472](https://github.com/stella/stella/pull/6472) [`83e4634`](https://github.com/stella/stella/commit/83e4634ae41525365ddcca368db1d128e6448729) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Paginate filesystem tree reads and expose bounded text previews in entity lists.

- [#6196](https://github.com/stella/stella/pull/6196) [`534b9bf`](https://github.com/stella/stella/commit/534b9bf0ff8701234b84817d0b7ddb007b13b856) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Add tax ID, VAT-payer status and invoice language to contacts, a language to invoices, and a command that adds a country's VAT rates from a preset.

- [#6331](https://github.com/stella/stella/pull/6331) [`61ce03b`](https://github.com/stella/stella/commit/61ce03b8784374a9e9012e7f2273babd5a16db24) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Add the Polish KSeF FA(3) e-invoice format to invoice export.

### Patch Changes

- [#6076](https://github.com/stella/stella/pull/6076) [`90be2f9`](https://github.com/stella/stella/commit/90be2f9b37607e3cad8bb027ba2299d6ae4392e4) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Recognize the `action_feature_disabled` admission refusal, returned while an operator has turned the requested feature off, and exit with the feature-disabled code.

- [#6487](https://github.com/stella/stella/pull/6487) [`8ccab27`](https://github.com/stella/stella/commit/8ccab27d6f3a721dd782b84c73b3c3db4fb8fc6e) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Document uploads read their PUT timeout from the shared upload contract, so the CLI and the API agree on how long an upload may run and still be finalized.

## 5.2.1

### Patch Changes

- [#6696](https://github.com/stella/stella/pull/6696) [`87beaf6`](https://github.com/stella/stella/commit/87beaf6bb6cc7d709af9961acd3f78d841746e6e) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Describe why AI is unavailable and whether the caller may configure the organization's provider in the AI availability capability.

- [#6348](https://github.com/stella/stella/pull/6348) [`0008522`](https://github.com/stella/stella/commit/0008522c9ba216c440fc08b81e6c5e7fa553ec0f) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Case-law coverage reports each source's held decision-year range and its completeness per calendar year.

- [#5704](https://github.com/stella/stella/pull/5704) [`c57c0e8`](https://github.com/stella/stella/commit/c57c0e833228f6351c5f7c9a5519e4bbebcf980f) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Update connector tool metadata for app-only web link refresh.

## 5.2.0

### Minor Changes

- [#5805](https://github.com/stella/stella/pull/5805) [`6ff1ef3`](https://github.com/stella/stella/commit/6ff1ef348f1fcd639ccfe85df8f6d31859a71474) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Case-law search automatically tries partial matching when a question has no full matches, ranks partial hits by term coverage, and exposes match classifications and warnings in API, MCP, CLI and web results.

### Patch Changes

- [#6343](https://github.com/stella/stella/pull/6343) [`fd168ab`](https://github.com/stella/stella/commit/fd168abcc2dcb8de45b0764687149049163c42fe) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Keep published clients independent from private workspace packages while preserving supported-version requests.

- [#6393](https://github.com/stella/stella/pull/6393) [`7ac81e4`](https://github.com/stella/stella/commit/7ac81e466061fa75b412e51f1a9faf7b7616c19c) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Export `package.json` so consumers can read the installed package version.

- [#6343](https://github.com/stella/stella/pull/6343) [`fd168ab`](https://github.com/stella/stella/commit/fd168abcc2dcb8de45b0764687149049163c42fe) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Require supported local client versions, identify CLI and MCP kit requests, cache CLI update metadata, and turn incompatibilities into actionable update errors. Keep CLI version tests on the server metadata contract and scope the local-client CORS header to MCP transport requests.

## 5.1.1

### Patch Changes

- [#6304](https://github.com/stella/stella/pull/6304) [`8554dd6`](https://github.com/stella/stella/commit/8554dd6fbe7ffbb9eb24f46859e4ba294e62df6b) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Add Poland to case-law search.

## 5.1.0

### Minor Changes

- [#6144](https://github.com/stella/stella/pull/6144) [`fb28b69`](https://github.com/stella/stella/commit/fb28b69d95d8094029029517032bfe1b519cc83d) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `read_case_law_citations` filters by doctrine and polarity; a doctrine filter on a surface without doctrine is refused instead of returning an empty page.

- [#5986](https://github.com/stella/stella/pull/5986) [`20eaeb8`](https://github.com/stella/stella/commit/20eaeb874a0f097a78b56b520a3fe80226c4d187) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Add an as-of date to legislation search and return the matched consolidation validity window.

- [#6012](https://github.com/stella/stella/pull/6012) [`0ff6a2c`](https://github.com/stella/stella/commit/0ff6a2cc9329ff77c5a9f3c5f47d221995935579) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `read_statute` returns publisher-stated pending changes and, per version, the amendments that produced it.

### Patch Changes

- [#5984](https://github.com/stella/stella/pull/5984) [`a4dc90d`](https://github.com/stella/stella/commit/a4dc90d7e0174d34f3435408998c973db7c538d7) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Resolve EU decisions by ECLI and include available decision languages.

- [#5982](https://github.com/stella/stella/pull/5982) [`fcd5c17`](https://github.com/stella/stella/commit/fcd5c17d4bf9f955501d6f09aac6bd2bb277ff61) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Document EU-law provision filters for case-law search.

## 5.0.0

### Major Changes

- [#5865](https://github.com/stella/stella/pull/5865) [`0b164f3`](https://github.com/stella/stella/commit/0b164f3f3bcf91d53d10f9f46f725ad2e581c18b) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Replace clause list depth fields with named numbering variants in the generated contracts.

### Patch Changes

- [#5554](https://github.com/stella/stella/pull/5554) [`20316a1`](https://github.com/stella/stella/commit/20316a1133c7d433112551c4b843362d4dff1aac) Thanks [@jan-kubica](https://github.com/jan-kubica)! - List retained answer versions with the text before and after each change and the name of the member who made it.

- [#6046](https://github.com/stella/stella/pull/6046) [`b83289b`](https://github.com/stella/stella/commit/b83289b9a22c5e21999eb033498dac37b6efb1ea) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Use `url` for legal reader links and retain distinct publisher links in `source_url`.

- [#5985](https://github.com/stella/stella/pull/5985) [`b65b24a`](https://github.com/stella/stella/commit/b65b24a5445be69c1f26b54f72d86640f3ad9258) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Document that statute reads include outline and versions on the first text page only.

## 4.3.0

### Minor Changes

- [#5824](https://github.com/stella/stella/pull/5824) [`24c4b4d`](https://github.com/stella/stella/commit/24c4b4d2dbf3c0d4c3926e0cae07c983571b9e9a) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Add the lists.sample-case.create capability to load the AVT sample case in one server operation.

- [#5785](https://github.com/stella/stella/pull/5785) [`031c581`](https://github.com/stella/stella/commit/031c5819cf2b5b98ae9a45a7afde80efc292addd) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Case-law search takes a `provision`, written as a lawyer cites it, and returns only decisions that cite that provision.

- [#5811](https://github.com/stella/stella/pull/5811) [`4c822db`](https://github.com/stella/stella/commit/4c822db55284607ca26e96b009922c13cf067b62) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Citation reads report how a citing decision treats the cited one when a reviewed reading exists: it distinguishes or limits it, with a quoted passage, kept apart from the citing stance.

- [#5710](https://github.com/stella/stella/pull/5710) [`05e8bd5`](https://github.com/stella/stella/commit/05e8bd574134ca4ed8d25880b1988e5713a0e432) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Prepare a matter's next invoice with `invoices prefill`, and create prefilled drafts that bill expenses and billed-time changes in one `invoices create` call. Seller profiles record whether the issuer is a VAT payer (`vatPayer`).

- [#5774](https://github.com/stella/stella/pull/5774) [`6d2dbef`](https://github.com/stella/stella/commit/6d2dbefe1a099de62891cabfeaa1dc3618f216d1) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Set a matter's client with `clientId` on `matters update`, and choose whether matter titles show their number with `matterNumberingEnabled` in organization settings.

- [#5860](https://github.com/stella/stella/pull/5860) [`1fe32b6`](https://github.com/stella/stella/commit/1fe32b6f5d201bcaaaa5363f36da4ae95f4041ca) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `skills create` and `skills update` accept `invocation` (`auto` or `manual`), and `skills get` and `skills list` report it: a `manual` skill runs only when the user invokes it.

### Patch Changes

- [#5680](https://github.com/stella/stella/pull/5680) [`eac3ba7`](https://github.com/stella/stella/commit/eac3ba744bf28f96adcec06a6ebc9edf6b60d1c1) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Add `AiLabel`, an inline mark for generated content that opens a short disclosure in a popover. Case-law analysis reads now return `aiDisclosure` with the analysis, the sentence to show beside it.

- [#5941](https://github.com/stella/stella/pull/5941) [`c988ea0`](https://github.com/stella/stella/commit/c988ea0e59548dd11efbacfee20d6bb6138170f3) Thanks [@jan-kubica](https://github.com/jan-kubica)! - A case-law analysis that failed because the AI provider asked to wait reports when it can be tried again, and is not run again before then.

- [#5908](https://github.com/stella/stella/pull/5908) [`657524a`](https://github.com/stella/stella/commit/657524ad8bd7885797ef00aad0054000b0b1a91c) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Report a sanctions list that was only partly screened as incomplete in counterparty check results.

- [#5707](https://github.com/stella/stella/pull/5707) [`c9888bd`](https://github.com/stella/stella/commit/c9888bd758b61d81ac01e775256267d9270ba54e) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Split matter membership and organization settings commands into separate tools. Successful tool outputs no longer carry request IDs; errors retain them.

## 4.2.0

### Minor Changes

- [#5521](https://github.com/stella/stella/pull/5521) [`f985952`](https://github.com/stella/stella/commit/f985952ec2dd08baf4f829379d4ee403d089d619) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Connect to the advanced MCP connection (`/mcp/advanced`), which keeps generic capability commands and tools from connected external MCP servers; the default MCP connection now lists only purpose-built tools.

- [#5490](https://github.com/stella/stella/pull/5490) [`2e1697d`](https://github.com/stella/stella/commit/2e1697d58821199e3dade6a6fa341853bca5f027) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Add a read capability for retained chat answer revisions.

- [#5608](https://github.com/stella/stella/pull/5608) [`a274fe6`](https://github.com/stella/stella/commit/a274fe6d39312b12484c3cc8ac6f7f7bf7191d4b) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Read exact provision consolidations by document handle and continue long provision wording with text cursors.

- [#5703](https://github.com/stella/stella/pull/5703) [`a67b774`](https://github.com/stella/stella/commit/a67b7744040133eb4d03de216ac8ec693b78fb10) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Add the invoice export capability: spreadsheets, accounting import files (POHODA, Money S3, ABRA Flexi, ESO9), ISDOC and UBL 2.1 (EN 16931) e-invoices, and LEDES 1998B.

- [#5491](https://github.com/stella/stella/pull/5491) [`e9c6145`](https://github.com/stella/stella/commit/e9c61452069afbffbdcecb290b0741c95f959206) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Add case-law and statute citation resolution commands with the shared legal resolve status envelope. Replace case-law lookup with case-law resolve.

- [#5377](https://github.com/stella/stella/pull/5377) [`eab9b63`](https://github.com/stella/stella/commit/eab9b63240685273f9985dfd82e92d2c0b7f1b1e) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Add capabilities to list and delete personal search history.

### Patch Changes

- [#5362](https://github.com/stella/stella/pull/5362) [`03c39f9`](https://github.com/stella/stella/commit/03c39f97badbf02e083c869e10eace6fe22b2e8a) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Case-law analysis generation answers a failed run with a typed code and whose key it used, and accepts `retry` to run again.

- [#5585](https://github.com/stella/stella/pull/5585) [`152533c`](https://github.com/stella/stella/commit/152533c9466a1d9bbe5fa25121f48bdb81782ef8) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Case-law analysis generation describes how long a failed run answers before a plain call starts a new one.

- [#5451](https://github.com/stella/stella/pull/5451) [`88b3ed5`](https://github.com/stella/stella/commit/88b3ed5e6ecebad991d68f4644ca3df6e4973bd2) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Always include `textVersion` in case-law decision reads, and report incomplete docket identifiers with an `incomplete_identifier` status and their `missing` components.

- [#5622](https://github.com/stella/stella/pull/5622) [`21fe131`](https://github.com/stella/stella/commit/21fe131e3548ed79ba99b935082022e0c596f5ab) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Case-law coverage now reports searchable year ranges, last sync, publisher-listed decisions awaiting text and recorded gaps per jurisdiction and source.

- [#4962](https://github.com/stella/stella/pull/4962) [`6fbf84c`](https://github.com/stella/stella/commit/6fbf84cab46b5060241ae3da8315a27e79fdf829) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `read_case_law_decision` returns `citedBy.top` as an object with `items` and required `precision`. Bounded rankings include `candidateWindow`; ranking precision is independent of citation count precision.

- [#5347](https://github.com/stella/stella/pull/5347) [`c7f973a`](https://github.com/stella/stella/commit/c7f973adced14ab6250f4a0edfa553303998bc27) Thanks [@jan-kubica](https://github.com/jan-kubica)! - List chat threads with the case-law decision each chat is about, when there is one.

- [#5650](https://github.com/stella/stella/pull/5650) [`6df5c82`](https://github.com/stella/stella/commit/6df5c82677a59358f9c7261ab58be2e0dd6e5300) Thanks [@jan-kubica](https://github.com/jan-kubica)! - List only the chat threads that live in one matter with `matterId`.

- [#5677](https://github.com/stella/stella/pull/5677) [`a4fdd39`](https://github.com/stella/stella/commit/a4fdd398ae85c3a146ec1aa5f572e4ef3d5adb6a) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Look up your conversation about a case-law decision with `stella capability chat decision-threads-get`.

- [#5183](https://github.com/stella/stella/pull/5183) [`553416d`](https://github.com/stella/stella/commit/553416dfc37ca3bcb5ba637fe8e78f8c829c470c) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Document refusal as an undecided result when previewing template conditions.

- [#5693](https://github.com/stella/stella/pull/5693) [`fec0951`](https://github.com/stella/stella/commit/fec0951abe78c4e626739c8323267b12d0a8e5cf) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Update the MCP client dependency.

- [#5631](https://github.com/stella/stella/pull/5631) [`49dda1f`](https://github.com/stella/stella/commit/49dda1f70c52201fb2f4908ef88bf32a17b50bdc) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Fact details can be updated without a confidence value.

- [#5492](https://github.com/stella/stella/pull/5492) [`d1718f7`](https://github.com/stella/stella/commit/d1718f7d2cbe0e3283246825293708f884e7f04e) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Recognise the `stella:law_read` scope for reading public statutes and case law.

- [#5209](https://github.com/stella/stella/pull/5209) [`f75f04d`](https://github.com/stella/stella/commit/f75f04d77c8c4a757f256b71104a07c1f12c85ca) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Describe caller-aware list activity audit details in the capability catalog.

- [#5625](https://github.com/stella/stella/pull/5625) [`a503284`](https://github.com/stella/stella/commit/a503284a4f9c69dc6a7ccfa390f8711f857ce13f) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Keep case-law and statute content reads independent of organization standing.

- [#5596](https://github.com/stella/stella/pull/5596) [`ebdc0a8`](https://github.com/stella/stella/commit/ebdc0a877838955c1e37f2d3a54fc16c3156722d) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Use standard skill resource folders and remove the resource kind input from CLI capabilities.

- [#5624](https://github.com/stella/stella/pull/5624) [`e966400`](https://github.com/stella/stella/commit/e9664005d30bea9ff2ccfde9c1f1716ce4ea2a76) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Describe the deciding source and typed generative fallback in template condition previews.
- Updated dependencies [[`281be96`](https://github.com/stella/stella/commit/281be96c485b45905f5b4647a7aa9d5fad5adab9)]:
  - @stll/stable-stringify@0.2.2

## 4.1.0

### Minor Changes

- [#5381](https://github.com/stella/stella/pull/5381) [`e094947`](https://github.com/stella/stella/commit/e0949477f0693db17c2f27bfb6248ca93c0a0600) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Add `case-law open` to open a case-law decision, optionally at a range of paragraphs.

### Patch Changes

- [#5403](https://github.com/stella/stella/pull/5403) [`c6cc87b`](https://github.com/stella/stella/commit/c6cc87bda3860c828bd061eadcfbc9c305ee2a37) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Expose decision passage headings, publisher labels, positions, and text source.

- [#4972](https://github.com/stella/stella/pull/4972) [`f2af5b5`](https://github.com/stella/stella/commit/f2af5b50b7bfff74bc2046baf5c6589c0ca55b52) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Declare legal list availability in generated capability contracts.

## 4.0.0

### Major Changes

- [#5206](https://github.com/stella/stella/pull/5206) [`5e7b1cb`](https://github.com/stella/stella/commit/5e7b1cb974867db2c371480583b60065c0a7bfb5) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Use separate read and write capability executors and negotiate the updated server protocol.

## 3.9.0

### Minor Changes

- [#5225](https://github.com/stella/stella/pull/5225) [`09856c4`](https://github.com/stella/stella/commit/09856c46c74a7e3e3ab11551d886a7445b6bb32f) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Recognize verification run limit error codes; active run limits exit with code 4 and daily run limits with code 9.

### Patch Changes

- [#5171](https://github.com/stella/stella/pull/5171) [`39ab02a`](https://github.com/stella/stella/commit/39ab02af9895166f721cbf178d77bc5e1a5b05d6) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Document that case-law analysis generation refuses decisions in a language without an analysis prompt.

- [#5224](https://github.com/stella/stella/pull/5224) [`6365312`](https://github.com/stella/stella/commit/636531233ad8afc287f9cfe87b077dd81a0ae60b) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Show deployment-gated commands only with fresh same-origin availability evidence and the caller's required feature access.

- [#5221](https://github.com/stella/stella/pull/5221) [`6d562a0`](https://github.com/stella/stella/commit/6d562a0ed7834849182830676e9125ed0486e49a) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Route CLI SHA-256 hashing through its local Node owner, preserving digest encodings.

- [#5178](https://github.com/stella/stella/pull/5178) [`75dea59`](https://github.com/stella/stella/commit/75dea59c5f41af80acbe5784d67b206e2a9d9f24) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Request approval for tools that can modify existing records.

- [#5054](https://github.com/stella/stella/pull/5054) [`3e70db8`](https://github.com/stella/stella/commit/3e70db8012cc76c2d065791f769ff8d9b7c12bea) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Update shared list capability descriptions and caller-specific projections.

## 3.8.7

### Patch Changes

- [#4964](https://github.com/stella/stella/pull/4964) [`a1addd5`](https://github.com/stella/stella/commit/a1addd5caa08e9cad28f8a01eff4c5b2d4b87d05) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Describe declared feature policies and deployment availability in organization settings discovery.

- [#4967](https://github.com/stella/stella/pull/4967) [`f62530a`](https://github.com/stella/stella/commit/f62530ac6f23d64d278a8fc5c0274b5fdcc78e09) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Add case-law coverage by jurisdiction, including decision counts, year ranges, and court breakdowns.

- [#4928](https://github.com/stella/stella/pull/4928) [`4660ced`](https://github.com/stella/stella/commit/4660cedc64ff0536880021c2c32c0a5593633b1e) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `read_case_law_decision` accepts `max_chars` with several decision ids and sizes each decision's text window, up to 40000 characters per call.

- [#4960](https://github.com/stella/stella/pull/4960) [`030eee4`](https://github.com/stella/stella/commit/030eee4ec058b43524c2437d6df279cbd8fb6103) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `read_case_law_decision` returns a compact decision paged by number (`page`, `full`, `text_version`; no `cursor`), a `query` paragraph search and a citation summary instead of raw citation rows.

- [#4945](https://github.com/stella/stella/pull/4945) [`1cee7f1`](https://github.com/stella/stella/commit/1cee7f1c030d24400c3f7fc4923ed73534199507) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Report a read without text as a typed `textUnavailable` outcome instead of printing empty text, and explain missing dependencies when run from source.

- [#5027](https://github.com/stella/stella/pull/5027) [`74fbe1e`](https://github.com/stella/stella/commit/74fbe1e06594b4e5c5c1fde709a91b163898a873) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Include bounded court and year aggregates in first-page case-law search facets, with distinct-decision estimates and explicit unavailable citation and treatment signals.

- [#5006](https://github.com/stella/stella/pull/5006) [`7bb8e47`](https://github.com/stella/stella/commit/7bb8e47bc85fad689ff939399eb5f553e65b1f54) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Identifier lookups include the court abbreviation.

- [#4946](https://github.com/stella/stella/pull/4946) [`5c2d90a`](https://github.com/stella/stella/commit/5c2d90a30721990ed5b1f35b1e32e6f6cea6c0cb) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Preserve primary legal citation URLs and secondary publisher source URLs in JSON and JSONL text-window output.

- [#4944](https://github.com/stella/stella/pull/4944) [`2e95315`](https://github.com/stella/stella/commit/2e95315d1f5bfb00c9d264d6e4b4ea1cfcb406d0) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Declare feature availability and conditional inputs in the CLI capability catalogue.

- [#4230](https://github.com/stella/stella/pull/4230) [`6d7ecc4`](https://github.com/stella/stella/commit/6d7ecc44ed1ef8529ab2d6cc32c680d041305717) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Expose sanctions monitoring decisions and review history in the CLI contract.

- [#5092](https://github.com/stella/stella/pull/5092) [`9096352`](https://github.com/stella/stella/commit/90963528d565c41246fadbdb86ef8f6e380d454b) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Search tools report `search_index_unavailable` (exit code 4, retryable) when the search index cannot be reached.

- [#5078](https://github.com/stella/stella/pull/5078) [`f5a9992`](https://github.com/stella/stella/commit/f5a999246636b22dd3175aa8fe5544be3bf004a3) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Accept namespaced skill tool names through a shared server and CLI naming contract, and generate command paths without leading separators.

- [#5031](https://github.com/stella/stella/pull/5031) [`66d626e`](https://github.com/stella/stella/commit/66d626e3b37a44e4dc6cf81d649f806a89c74dd4) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Update the generated command contract.

- [#4881](https://github.com/stella/stella/pull/4881) [`1aa2abd`](https://github.com/stella/stella/commit/1aa2abd44a372fdb56e3e3e0b8d7a28d3200bf9a) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Respect per-user feature enrolment when discovering and invoking capabilities.

## 3.8.6

### Patch Changes

- [#4833](https://github.com/stella/stella/pull/4833) [`77d7e1b`](https://github.com/stella/stella/commit/77d7e1b1fc217617d9bd396b2fdd487322eb2ba0) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Update the MCP client dependency.

## 3.8.5

### Patch Changes

- [#4760](https://github.com/stella/stella/pull/4760) [`c17c9b8`](https://github.com/stella/stella/commit/c17c9b88822a27615a99baa589dd54d66ef4b666) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Expose the time-policy settings as `organization update-settings` flags.

- [#4760](https://github.com/stella/stella/pull/4760) [`c17c9b8`](https://github.com/stella/stella/commit/c17c9b88822a27615a99baa589dd54d66ef4b666) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Add the organization time zone to the settings capabilities and an `organization update-settings --time-zone` flag.

## 3.8.4

### Patch Changes

- [#4801](https://github.com/stella/stella/pull/4801) [`109ded9`](https://github.com/stella/stella/commit/109ded9c27d08373eaf1fad184dd360a3cb840c4) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Describe uploaded email files in matter correspondence list and get.

## 3.8.3

### Patch Changes

- [#4740](https://github.com/stella/stella/pull/4740) [`9e0a30e`](https://github.com/stella/stella/commit/9e0a30e18c91fcae5d6f13695a312c2cb54d09e5) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Seller profile, number series and VAT rate capabilities follow the time billing feature flag.

## 3.8.2

### Patch Changes

- [#4737](https://github.com/stella/stella/pull/4737) [`0dff393`](https://github.com/stella/stella/commit/0dff393483053ad01e658230d3435be0be46ad10) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Update member removal options and task filters.

## 3.8.1

### Patch Changes

- [#4541](https://github.com/stella/stella/pull/4541) [`2741120`](https://github.com/stella/stella/commit/2741120fa70af8b51c02acd3077512a1dd393d4a) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Project feature commands and help from the authenticated caller's access decision.

## 3.8.0

### Minor Changes

- [#4424](https://github.com/stella/stella/pull/4424) [`20f5391`](https://github.com/stella/stella/commit/20f539146213cb55c538343d6bd653c71b87b131) Thanks [@shanehobson](https://github.com/shanehobson)! - Add position sources to playbook save and list.

## 3.7.0

### Minor Changes

- [#4502](https://github.com/stella/stella/pull/4502) [`ca5df32`](https://github.com/stella/stella/commit/ca5df32b4a006745b026adeb4c572da622be71ce) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Add invoice PDF capability metadata and preserve exact minor-unit formatting.

## 3.6.2

### Patch Changes

- [#4605](https://github.com/stella/stella/pull/4605) [`c9125de`](https://github.com/stella/stella/commit/c9125de1a278d7fca5934b60f09718eb17a761f8) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Clarify file column update requirements and preserve playbook refusal codes and recovery hints.

## 3.6.1

### Patch Changes

- [#4716](https://github.com/stella/stella/pull/4716) [`b64acc4`](https://github.com/stella/stella/commit/b64acc48136876e2a638c8994d6f1664875d3fd7) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Clarify matter contact capacity requirements.

- [#4528](https://github.com/stella/stella/pull/4528) [`8e5a77d`](https://github.com/stella/stella/commit/8e5a77d0c78131dd1551b8be3480901e14488aa1) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Describe edit attribution returned by the skill listing command.

- [#4732](https://github.com/stella/stella/pull/4732) [`2e3ed99`](https://github.com/stella/stella/commit/2e3ed993016a296132301badca5717596b7f32a9) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Template fills report undecided AI conditions, and the completion gate grades every fill diagnostic.

## 3.6.0

### Minor Changes

- [#4630](https://github.com/stella/stella/pull/4630) [`a288e01`](https://github.com/stella/stella/commit/a288e01207fc95f92588ce94b17639d7931351e2) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Sign in with the client document the server publishes for the CLI when the server supports it.

## 3.5.4

### Patch Changes

- [#4608](https://github.com/stella/stella/pull/4608) [`43f98b6`](https://github.com/stella/stella/commit/43f98b6ae327251066763a6593ca05e833be3968) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Update linked clause discovery and authoring guidance in the capability catalog.

## 3.5.3

### Patch Changes

- [#4600](https://github.com/stella/stella/pull/4600) [`2e1ebc2`](https://github.com/stella/stella/commit/2e1ebc2c4bc5c91baf821f904242173f0801bd63) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Accept grouped case-law search continuation cursors.

## 3.5.2

### Patch Changes

- [#4454](https://github.com/stella/stella/pull/4454) [`5518250`](https://github.com/stella/stella/commit/55182503902d5ada7d4f7e5e514a7f2ce78c3de1) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Accept corpus search cursors that carry the ranking mode.

## 3.5.1

### Patch Changes

- [#4489](https://github.com/stella/stella/pull/4489) [`a2690f4`](https://github.com/stella/stella/commit/a2690f4225ce99d3f661e333e1db9fc8e68f300f) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Report strict and relaxed legislation matches and preserve search phases in continuation cursors.

## 3.5.0

### Minor Changes

- [#4514](https://github.com/stella/stella/pull/4514) [`ab4d98e`](https://github.com/stella/stella/commit/ab4d98ed5959581bcda956b4163fb9125a4dbd05) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Add matter billing arrangement capabilities and preserve exact minor-unit arithmetic.

- [#4566](https://github.com/stella/stella/pull/4566) [`a41c647`](https://github.com/stella/stella/commit/a41c64773d8740ab7c0d1832f3b9ef2b32037e6e) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Expose optional clause body preconditions when saving clauses.

### Patch Changes

- [#4381](https://github.com/stella/stella/pull/4381) [`108bebb`](https://github.com/stella/stella/commit/108bebb36e4381ff1591ddbde3dfe3a22d57559d) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Publish regenerated capability contracts.

- [#4580](https://github.com/stella/stella/pull/4580) [`69b3fd6`](https://github.com/stella/stella/commit/69b3fd64c7427b962f38343710954fcf28f4a8f5) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Keep every key of cached registry schemas and expanded input schemas as an own property, including `__proto__`.

- [#4281](https://github.com/stella/stella/pull/4281) [`4b0c11e`](https://github.com/stella/stella/commit/4b0c11e635c46ab1c51bb7cb7ef1ea5cc2a2c24c) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Support the correspondence view layout.

- [#4381](https://github.com/stella/stella/pull/4381) [`108bebb`](https://github.com/stella/stella/commit/108bebb36e4381ff1591ddbde3dfe3a22d57559d) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Ship the capability contract as per-capability JSON files.

## 3.4.0

### Minor Changes

- [#4146](https://github.com/stella/stella/pull/4146) [`1a16c0c`](https://github.com/stella/stella/commit/1a16c0cef6bba7a8dc281ad18851b393f8153589) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Screen counterparties against the sanctions lists.

- [#4490](https://github.com/stella/stella/pull/4490) [`032e379`](https://github.com/stella/stella/commit/032e379de50656a9ac259b0225414855630fa8c6) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Add daily time target controls and remaining minutes to the personal day view.

## 3.3.4

### Patch Changes

- [#4383](https://github.com/stella/stella/pull/4383) [`c3b7126`](https://github.com/stella/stella/commit/c3b7126d592481ebd098379dddafaa9fa96801d5) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Generate CLI route maps and tool annotations from committed inputs before building.

## 3.3.3

### Patch Changes

- [#4426](https://github.com/stella/stella/pull/4426) [`802b552`](https://github.com/stella/stella/commit/802b5523fe77710018bce9e8385801257bbae1c6) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Refresh the generated command catalog.

## 3.3.2

### Patch Changes

- [#4320](https://github.com/stella/stella/pull/4320) [`4b5541c`](https://github.com/stella/stella/commit/4b5541c7b58b20c85b295529f66b5f4f058a6461) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Handle bounded tool results.

- [#4268](https://github.com/stella/stella/pull/4268) [`4b8dd20`](https://github.com/stella/stella/commit/4b8dd20fda7d1164c62d6831bbe3bf23d1fa804a) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Add decision outline cursors and a configurable text window to case-law reads. Return longer passage snippets in case-law search.

- [#4361](https://github.com/stella/stella/pull/4361) [`c8dd98e`](https://github.com/stella/stella/commit/c8dd98e60b24f697089bb9610f42e8914c5ff9a8) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Describe the context preview the chat thread list returns.

- [#4389](https://github.com/stella/stella/pull/4389) [`fdbca67`](https://github.com/stella/stella/commit/fdbca672990989bd90926567bab9ab43c8e196f8) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Update organization settings request metadata.

- [#4378](https://github.com/stella/stella/pull/4378) [`2d1357e`](https://github.com/stella/stella/commit/2d1357ecfd17ff24c888bf78cc8adc537ca4dcbe) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Write the bundled skill tables without column padding.

## 3.3.1

### Patch Changes

- [#4324](https://github.com/stella/stella/pull/4324) [`5abf3bf`](https://github.com/stella/stella/commit/5abf3bf5e5e46be267eaca68edba2fcdc552495a) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Handle structured action refusal codes.

## 3.3.0

### Minor Changes

- [#4217](https://github.com/stella/stella/pull/4217) [`49409ef`](https://github.com/stella/stella/commit/49409ef4d4ae91076532d9059d58fe32f7384ca0) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Add internal time entry creation and activity groups to time outputs and timer confirmation.

- [#4290](https://github.com/stella/stella/pull/4290) [`16f945a`](https://github.com/stella/stella/commit/16f945aee4469512e1be499f21eb6d0dbc81a5fb) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Add court-list, publisher-category, and legal-sentence filters to case-law search.

### Patch Changes

- [#4321](https://github.com/stella/stella/pull/4321) [`6f9e473`](https://github.com/stella/stella/commit/6f9e4730da006cf1d8797ccca105b1a6a9c52631) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Include service classification in the capability catalog.

- [#4267](https://github.com/stella/stella/pull/4267) [`c9f5259`](https://github.com/stella/stella/commit/c9f52591ff905316cb3e816fb62559c27083b917) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Add case-law decision field selection and first-phrasing facets for multi-query searches.

- [#4269](https://github.com/stella/stella/pull/4269) [`e5e8872`](https://github.com/stella/stella/commit/e5e88721d412a2bc608904aeeb9888b6c604417d) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Clarify Czech provision anchor examples and recommend confirming publisher anchors in the statute outline.

## 3.2.0

### Minor Changes

- [#4202](https://github.com/stella/stella/pull/4202) [`56105aa`](https://github.com/stella/stella/commit/56105aa4b3d38771991adb7c18b4d796ec5a76a7) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Add time entry approval queue, batch approval, and return capabilities.

## 3.1.0

### Minor Changes

- [#4181](https://github.com/stella/stella/pull/4181) [`d70abfc`](https://github.com/stella/stella/commit/d70abfcc3ce7776d38a84d89b45a4574dc79d8f7) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Support invoice document types, original invoice links, and optional draft numbers.

## 3.0.0

### Major Changes

- [#4172](https://github.com/stella/stella/pull/4172) [`e0549d2`](https://github.com/stella/stella/commit/e0549d2baa56b3bfa3553b52265da8f1e13a1411) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Add global timer capabilities and remove per-entry timer capabilities.

### Minor Changes

- [#4127](https://github.com/stella/stella/pull/4127) [`0b9fb6a`](https://github.com/stella/stella/commit/0b9fb6ad2519d1ad649ef589ab5716f3fbb06388) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Add invoice line commands.

- [#4188](https://github.com/stella/stella/pull/4188) [`e9183fb`](https://github.com/stella/stella/commit/e9183fbc5b7e0866035f7d7280462bea63e7ada6) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Add administrative timer listing and completion capabilities.

- [#4156](https://github.com/stella/stella/pull/4156) [`1bfd0b5`](https://github.com/stella/stella/commit/1bfd0b527b76e1aecd5924ed818e2d2ed05a5ee6) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Add VAT rate management capabilities with validity dates.

### Patch Changes

- [#4173](https://github.com/stella/stella/pull/4173) [`1f9dee5`](https://github.com/stella/stella/commit/1f9dee578bfa1571d37f24737c5ac9fad3223eab) Thanks [@jan-kubica](https://github.com/jan-kubica)! - The generated agent skill describes input-only union fields: the discriminator values, each variant's keys and one minimal `--input` example.

- [#4141](https://github.com/stella/stella/pull/4141) [`46bd78c`](https://github.com/stella/stella/commit/46bd78cb6f74104c01dccd138a2e1219e6ca2472) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Accept the longer continuation cursor legislation search now returns.

- [#3798](https://github.com/stella/stella/pull/3798) [`ce30a4c`](https://github.com/stella/stella/commit/ce30a4c989003f81123057b25f10c1b70333775f) Thanks [@shanehobson](https://github.com/shanehobson)! - `save_playbook` documents when `scope.perspective` is set: only for a buyer, seller, or neutral side; a recipient, controller, or customer omits it.

## 2.3.2

### Patch Changes

- [#4082](https://github.com/stella/stella/pull/4082) [`e146c1d`](https://github.com/stella/stella/commit/e146c1d08b7e5086028a668ac7393374e74fdef9) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Add document number series commands.

## 2.3.1

### Patch Changes

- [#4109](https://github.com/stella/stella/pull/4109) [`8ca9142`](https://github.com/stella/stella/commit/8ca9142e42c50cd2bcdf2f32cbd67d9ba6e62a71) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Describe the reason returned when no version of a statute applies on the requested date.

## 2.3.0

### Minor Changes

- [#4029](https://github.com/stella/stella/pull/4029) [`bcab39c`](https://github.com/stella/stella/commit/bcab39c2a58be121e96bf383abc8618386b190a4) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Add optional birth date and nationality fields for person contacts.

## 2.2.5

### Patch Changes

- [#4030](https://github.com/stella/stella/pull/4030) [`86ad6e9`](https://github.com/stella/stella/commit/86ad6e90709141536d821970b69f649b23411834) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Expose the personal day time-entry list in the CLI capability catalog.

## 2.2.4

### Patch Changes

- [#4095](https://github.com/stella/stella/pull/4095) [`b71f049`](https://github.com/stella/stella/commit/b71f049c3019ecae5b72af5ecc690a7654e13c4a) Thanks [@jan-kubica](https://github.com/jan-kubica)! - The case-law search and lookup help describe a decision's citable reference, which is not always a docket.

## 2.2.3

### Patch Changes

- [#4061](https://github.com/stella/stella/pull/4061) [`df37af8`](https://github.com/stella/stella/commit/df37af8b6dc697c9ff45e3c43ab28769c657c796) Thanks [@jan-kubica](https://github.com/jan-kubica)! - The AI availability command's description also covers whether a local development stack answers with canned replies.

## 2.2.2

### Patch Changes

- [#3992](https://github.com/stella/stella/pull/3992) [`525b1ee`](https://github.com/stella/stella/commit/525b1ee8fb98324a8f425301aa7adc53fd20de20) Thanks [@jan-kubica](https://github.com/jan-kubica)! - The case-law search cursor accepts the longer continuation cursors a search now issues.

- [#4075](https://github.com/stella/stella/pull/4075) [`a85e17b`](https://github.com/stella/stella/commit/a85e17b17a1a7e3f550bf6d89ae8d60f175f4b69) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Ingestion status reports an estimated event total

## 2.2.1

### Patch Changes

- [#4031](https://github.com/stella/stella/pull/4031) [`1005aef`](https://github.com/stella/stella/commit/1005aefe1a9fc73311c34e120c781946cf0ba6cb) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Add saved time narrative capabilities to the CLI route catalog.

## 2.2.0

### Minor Changes

- [#4060](https://github.com/stella/stella/pull/4060) [`9f1fdc2`](https://github.com/stella/stella/commit/9f1fdc270698327ffee100b0ff3141b413023514) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Add issuer profile commands and IBAN validation for billing account details.

## 2.1.2

### Patch Changes

- [#4024](https://github.com/stella/stella/pull/4024) [`feffab3`](https://github.com/stella/stella/commit/feffab369d1e8c336b8dbe08b95e550df53990dc) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Expose organization time policy fields through the generated capability catalog.

## 2.1.1

### Patch Changes

- [#3927](https://github.com/stella/stella/pull/3927) [`bcfe443`](https://github.com/stella/stella/commit/bcfe4434f8ac4706ceba7f32bcbd9c2f99b36636) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Clarify delivery authentication and asserted headers in correspondence capability descriptions.

- [#3972](https://github.com/stella/stella/pull/3972) [`5509280`](https://github.com/stella/stella/commit/550928031b4777226a3e211398057c32d04912ed) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `lists items-list` describes each item's first source (document id, document name, locator).

## 2.1.0

### Minor Changes

- [#3926](https://github.com/stella/stella/pull/3926) [`f35fccb`](https://github.com/stella/stella/commit/f35fccbc454ac204ea42477182a5b3879508e4a9) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Add correspondence read, handling, and sender-approval capabilities.

- [#3923](https://github.com/stella/stella/pull/3923) [`84be555`](https://github.com/stella/stella/commit/84be555cc854258d47451b00c8bbf3bd26bd7ed0) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Add entity checks: screen a company by IČO or a person by name and birth date against the Czech insolvency register (ISIR). Each check answers clear, found (with typed findings), unavailable, or not-covered; a source error, timeout, outage page, or unparseable answer is never reported as clear. The CLI gains `contact check-counterparty`.

- [#3924](https://github.com/stella/stella/pull/3924) [`bc046e0`](https://github.com/stella/stella/commit/bc046e03f32cf54173e07afaed5c46447c739aac) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Add the `cz-vat-reliability` entity check: the Czech VAT register's unreliable-payer status and published bank accounts for a DIČ. An IČO is sent as `CZ` + IČO and the result marks the DIČ as derived. A DIČ the register does not hold is reported as `not-registered`, never as clear.

### Patch Changes

- [#3939](https://github.com/stella/stella/pull/3939) [`a65a76b`](https://github.com/stella/stella/commit/a65a76b1ffd9cd85f729512f5e6db305199aea13) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Capability commands read the capability output from the `result` envelope the server returns, so pages still render as tables with their resume cursor.

- [#4003](https://github.com/stella/stella/pull/4003) [`10e27ce`](https://github.com/stella/stella/commit/10e27cece28db716aa4fa51831fcad59c927a000) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Command help describes the lenient input readings: page sizes clamp, range dates accept a bare year or month, and statute ELIs accept short spellings.

- [#4005](https://github.com/stella/stella/pull/4005) [`79de8e7`](https://github.com/stella/stella/commit/79de8e752d185eefb9ef67af49e71120b2f2385c) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Command help no longer points at tools a surface does not expose.

- [#3921](https://github.com/stella/stella/pull/3921) [`df1ebaf`](https://github.com/stella/stella/commit/df1ebaf973d8b0278bdde978a24d62412aad2c80) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Add `orsr.lookupFullRecordByIco` (history, filed documents, related persons) and the opt-in `detail: "full"` registry lookup.

## 2.0.2

### Patch Changes

- [#3873](https://github.com/stella/stella/pull/3873) [`0fc08ad`](https://github.com/stella/stella/commit/0fc08ad1ea1badd2e9c1f044acc0b3905436b2b7) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `catalogue install` requires the skill-create permission instead of organization settings access, so a member can install a catalogue skill at private scope. Team scope still requires an owner or admin.

- [#3873](https://github.com/stella/stella/pull/3873) [`0fc08ad`](https://github.com/stella/stella/commit/0fc08ad1ea1badd2e9c1f044acc0b3905436b2b7) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `skills seed` is gone: a member's default skills are installed when the membership is created.

- [#3888](https://github.com/stella/stella/pull/3888) [`718d19d`](https://github.com/stella/stella/commit/718d19d57206fea56a6ae6773e3b2221bb7bf084) Thanks [@jan-kubica](https://github.com/jan-kubica)! - The legislation read help states that full text is returned only when the parsed structure is missing or unusable.

- [#3920](https://github.com/stella/stella/pull/3920) [`49ef142`](https://github.com/stella/stella/commit/49ef1424209cf882ea1aca83fc12f49517e24d5e) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Add the Slovak legal-entity register (RPO) as `@stll/business-registries/rpo` and as the `rpo` registry.

## 2.0.1

### Patch Changes

- [#3779](https://github.com/stella/stella/pull/3779) [`93707c1`](https://github.com/stella/stella/commit/93707c1ad9ae2b3695ce1a3b757aa586cb2f3730) Thanks [@jan-kubica](https://github.com/jan-kubica)! - New list capabilities: `lists.verifications.list` lists a document's verifications, newest first, with claim counts per verdict state; `lists.verifications.latest.list` reads the latest verification of up to 200 document files at once.

- [#3776](https://github.com/stella/stella/pull/3776) [`54fcb49`](https://github.com/stella/stella/commit/54fcb49c85b75b9ce9735e10870a982aee53094d) Thanks [@jan-kubica](https://github.com/jan-kubica)! - New list capabilities: `lists.items.fact-details.update` sets a fact item's date, evidence kind, medium, confidence, interpretation note and scoring hold; `lists.verifications.create` starts checking a document against a list's facts; `lists.verifications.get` reads the claims found and their verdicts; `lists.verifications.claim-reviews.create` and `lists.verifications.claim-reviews.bulk.create` record reviewer decisions on those claims.

- [#3855](https://github.com/stella/stella/pull/3855) [`87d7e83`](https://github.com/stella/stella/commit/87d7e83e147338c5450be4e3db0904873c862d16) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Narrow values with type guards instead of type assertions, and give internal CLI helpers names that describe what they hold. `mapEntityStatus` now reads only the codes its mapping declares, so an inherited object key maps to `unknown`.

## 2.0.0

### Major Changes

- [#3761](https://github.com/stella/stella/pull/3761) [`13cf646`](https://github.com/stella/stella/commit/13cf6467659197b7bdf5827c68bf0571338cab58) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Capability ids name nested resources: `<domain>[.<resource>…].<action>`, where the action is `list`, `get`, `create`, `update`, `delete`, or a single-word domain verb. Compound actions moved into the resource path, so the `invoke_capability` ids below changed, and so did each generated command whose flattened name changed. The previous ids are not accepted; an unknown id's error suggests the closest current ids.

  | Previous id                                            | Id                                                     | Command (previous → current)                                                                                                                        |
  | ------------------------------------------------------ | ------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------- |
  | `case-law.ingestion.status`                            | `case-law.ingestion.get`                               | `stella capability case-law ingestion-status` → `stella capability case-law ingestion-get`                                                          |
  | `catalogue.install-skill`                              | `catalogue.install`                                    | `stella capability catalogue install-skill` → `stella capability catalogue install`                                                                 |
  | `catalogue.list-catalogue`                             | `catalogue.list`                                       | `stella capability catalogue list-catalogue` → `stella capability catalogue list`                                                                   |
  | `chat.delete-thread`                                   | `chat.threads.delete`                                  | `stella capability chat delete-thread` → `stella capability chat threads-delete`                                                                    |
  | `chat.get-messages`                                    | `chat.messages.list`                                   | `stella capability chat get-messages` → `stella capability chat messages-list`                                                                      |
  | `chat.get-older-messages`                              | `chat.older-messages.list`                             | `stella capability chat get-older-messages` → `stella capability chat older-messages-list`                                                          |
  | `chat.get-threads`                                     | `chat.threads.list`                                    | `stella capability chat get-threads` → `stella capability chat threads-list`                                                                        |
  | `chat.rename-thread`                                   | `chat.threads.rename`                                  | `stella capability chat rename-thread` → `stella capability chat threads-rename`                                                                    |
  | `chat.update-thread`                                   | `chat.threads.update`                                  | `stella capability chat update-thread` → `stella capability chat threads-update`                                                                    |
  | `clauses.categories-create`                            | `clauses.categories.create`                            | unchanged                                                                                                                                           |
  | `clauses.categories-delete`                            | `clauses.categories.delete`                            | unchanged                                                                                                                                           |
  | `clauses.categories-list`                              | `clauses.categories.list`                              | unchanged                                                                                                                                           |
  | `clauses.categories-update`                            | `clauses.categories.update`                            | unchanged                                                                                                                                           |
  | `clauses.read-version`                                 | `clauses.versions.get`                                 | `stella capability clauses read-version` → `stella capability clauses versions-get`                                                                 |
  | `clauses.template-slot-preview`                        | `clauses.template-slots.preview`                       | `stella capability clauses template-slot-preview` → `stella capability clauses template-slots-preview`                                              |
  | `clauses.variants-create`                              | `clauses.variants.create`                              | unchanged                                                                                                                                           |
  | `clauses.variants-delete`                              | `clauses.variants.delete`                              | unchanged                                                                                                                                           |
  | `clauses.variants-list`                                | `clauses.variants.list`                                | unchanged                                                                                                                                           |
  | `clauses.variants-update`                              | `clauses.variants.update`                              | unchanged                                                                                                                                           |
  | `clauses.versions-diff`                                | `clauses.versions.diff`                                | unchanged                                                                                                                                           |
  | `clauses.versions-restore`                             | `clauses.versions.restore`                             | unchanged                                                                                                                                           |
  | `clauses.versions-summarize`                           | `clauses.versions.summarize`                           | unchanged                                                                                                                                           |
  | `contacts.business-registries-lookup`                  | `contacts.business-registries.lookup`                  | unchanged                                                                                                                                           |
  | `entities.check-stamp`                                 | `entities.stamps.check`                                | `stella capability entities check-stamp` → `stella capability entities stamps-check`                                                                |
  | `entities.copy-to-matter`                              | `entities.copy`                                        | `stella capability entities copy-to-matter` → `stella capability entities copy`                                                                     |
  | `entities.create-blank-document`                       | `entities.blank-document.create`                       | `stella capability entities create-blank-document` → `stella capability entities blank-document-create`                                             |
  | `entities.create-from-legal-source`                    | `entities.from-legal-source.create`                    | `stella capability entities create-from-legal-source` → `stella capability entities from-legal-source-create`                                       |
  | `entities.delete-version`                              | `entities.versions.delete`                             | `stella capability entities delete-version` → `stella capability entities versions-delete`                                                          |
  | `entities.download-zip`                                | `entities.zip.download`                                | `stella capability entities download-zip` → `stella capability entities zip-download`                                                               |
  | `entities.list-files`                                  | `entities.files.list`                                  | `stella capability entities list-files` → `stella capability entities files-list`                                                                   |
  | `entities.list-folders`                                | `entities.folders.list`                                | `stella capability entities list-folders` → `stella capability entities folders-list`                                                               |
  | `entities.organize-suggestions`                        | `entities.placements.suggest`                          | `stella capability entities organize-suggestions` → `stella capability entities placements-suggest`                                                 |
  | `entities.read-filesystem-tree`                        | `entities.filesystem-tree.get`                         | `stella capability entities read-filesystem-tree` → `stella capability entities filesystem-tree-get`                                                |
  | `entities.read-summaries`                              | `entities.summaries.list`                              | `stella capability entities read-summaries` → `stella capability entities summaries-list`                                                           |
  | `entities.read-summaries-count`                        | `entities.summaries.count`                             | `stella capability entities read-summaries-count` → `stella capability entities summaries-count`                                                    |
  | `entities.read-version-by-id`                          | `entities.versions.get`                                | `stella capability entities read-version-by-id` → `stella capability entities versions-get`                                                         |
  | `entities.read-versions`                               | `entities.versions.list`                               | `stella capability entities read-versions` → `stella capability entities versions-list`                                                             |
  | `entities.read-window`                                 | `entities.window.list`                                 | `stella capability entities read-window` → `stella capability entities window-list`                                                                 |
  | `entities.restore-version`                             | `entities.versions.restore`                            | `stella capability entities restore-version` → `stella capability entities versions-restore`                                                        |
  | `entities.update-version-description`                  | `entities.versions.description.update`                 | `stella capability entities update-version-description` → `stella capability entities versions-description-update`                                  |
  | `entities.update-version-label`                        | `entities.versions.label.update`                       | `stella capability entities update-version-label` → `stella capability entities versions-label-update`                                              |
  | `entities.upload-version`                              | `entities.versions.upload`                             | `stella capability entities upload-version` → `stella capability entities versions-upload`                                                          |
  | `entities.version-diff`                                | `entities.versions.diff`                               | `stella capability entities version-diff` → `stella capability entities versions-diff`                                                              |
  | `entities.version-summarize`                           | `entities.versions.summarize`                          | `stella capability entities version-summarize` → `stella capability entities versions-summarize`                                                    |
  | `fields.mark-column-flag`                              | `fields.column-flag.update`                            | `stella capability fields mark-column-flag` → `stella capability fields column-flag-update`                                                         |
  | `fields.update-cell-metadata`                          | `fields.cell-metadata.update`                          | `stella capability fields update-cell-metadata` → `stella capability fields cell-metadata-update`                                                   |
  | `fields.upsert-by-id`                                  | `fields.upsert`                                        | `stella capability fields upsert-by-id` → `stella capability fields upsert`                                                                         |
  | `flows.run-cancel`                                     | `flows.runs.cancel`                                    | `stella capability flows run-cancel` → `stella capability flows runs-cancel`                                                                        |
  | `flows.run-detail`                                     | `flows.runs.get`                                       | `stella capability flows run-detail` → `stella capability flows runs-get`                                                                           |
  | `flows.run-list`                                       | `flows.runs.list`                                      | `stella capability flows run-list` → `stella capability flows runs-list`                                                                            |
  | `flows.run-review`                                     | `flows.runs.review`                                    | `stella capability flows run-review` → `stella capability flows runs-review`                                                                        |
  | `flows.run-start`                                      | `flows.runs.start`                                     | `stella capability flows run-start` → `stella capability flows runs-start`                                                                          |
  | `invoices.add-entries`                                 | `invoices.entries.add`                                 | `stella capability invoices add-entries` → `stella capability invoices entries-add`                                                                 |
  | `invoices.remove-entries`                              | `invoices.entries.remove`                              | `stella capability invoices remove-entries` → `stella capability invoices entries-remove`                                                           |
  | `legislation.boe-get-law`                              | `legislation.boe.laws.get`                             | `stella capability legislation boe-get-law` → `stella capability legislation boe-laws-get`                                                          |
  | `legislation.boe-law-structure`                        | `legislation.boe.law-structure.get`                    | `stella capability legislation boe-law-structure` → `stella capability legislation boe-law-structure-get`                                           |
  | `legislation.boe-related-laws`                         | `legislation.boe.related-laws.list`                    | `stella capability legislation boe-related-laws` → `stella capability legislation boe-related-laws-list`                                            |
  | `legislation.boe-search`                               | `legislation.boe.search`                               | unchanged                                                                                                                                           |
  | `legislation.boe-text-block`                           | `legislation.boe.text-block.get`                       | `stella capability legislation boe-text-block` → `stella capability legislation boe-text-block-get`                                                 |
  | `legislation.borme-summary`                            | `legislation.borme.summary.get`                        | `stella capability legislation borme-summary` → `stella capability legislation borme-summary-get`                                                   |
  | `matters.cell-retry`                                   | `matters.cells.retry`                                  | `stella capability matters cell-retry` → `stella capability matters cells-retry`                                                                    |
  | `matters.matter-contacts-create`                       | `matters.contacts.create`                              | `stella capability matters matter-contacts-create` → `stella capability matters contacts-create`                                                    |
  | `matters.matter-contacts-delete`                       | `matters.contacts.delete`                              | `stella capability matters matter-contacts-delete` → `stella capability matters contacts-delete`                                                    |
  | `matters.matter-members-add`                           | `matters.members.add`                                  | `stella capability matters matter-members-add` → `stella capability matters members-add`                                                            |
  | `matters.matter-members-remove`                        | `matters.members.remove`                               | `stella capability matters matter-members-remove` → `stella capability matters members-remove`                                                      |
  | `matters.read-justifications`                          | `matters.justifications.list`                          | `stella capability matters read-justifications` → `stella capability matters justifications-list`                                                   |
  | `matters.read-workflow-status`                         | `matters.workflow.get`                                 | `stella capability matters read-workflow-status` → `stella capability matters workflow-get`                                                         |
  | `matters.read-workflow-target-count`                   | `matters.workflow.targets.count`                       | `stella capability matters read-workflow-target-count` → `stella capability matters workflow-targets-count`                                         |
  | `matters.workflow-start`                               | `matters.workflow.start`                               | unchanged                                                                                                                                           |
  | `organization-settings.read-ai-availability`           | `organization-settings.ai-availability.get`            | `stella capability organization-settings read-ai-availability` → `stella capability organization-settings ai-availability-get`                      |
  | `organization-settings.read-anonymization-blacklist`   | `organization-settings.anonymization-blacklist.get`    | `stella capability organization-settings read-anonymization-blacklist` → `stella capability organization-settings anonymization-blacklist-get`      |
  | `organization-settings.read-deepl-availability`        | `organization-settings.deepl-availability.get`         | `stella capability organization-settings read-deepl-availability` → `stella capability organization-settings deepl-availability-get`                |
  | `organization-settings.update-anonymization-blacklist` | `organization-settings.anonymization-blacklist.update` | `stella capability organization-settings update-anonymization-blacklist` → `stella capability organization-settings anonymization-blacklist-update` |
  | `organization-settings.update-practice-jurisdictions`  | `organization-settings.practice-jurisdictions.update`  | `stella capability organization-settings update-practice-jurisdictions` → `stella capability organization-settings practice-jurisdictions-update`   |
  | `playbooks.auto-run`                                   | `playbooks.applicable.run`                             | `stella capability playbooks auto-run` → `stella capability playbooks applicable-run`                                                               |
  | `playbooks.from-run`                                   | `playbooks.from-run.create`                            | `stella capability playbooks from-run` → `stella capability playbooks from-run-create`                                                              |
  | `playbooks.from-starter`                               | `playbooks.from-starter.create`                        | `stella capability playbooks from-starter` → `stella capability playbooks from-starter-create`                                                      |
  | `playbooks.list-starters`                              | `playbooks.starters.list`                              | `stella capability playbooks list-starters` → `stella capability playbooks starters-list`                                                           |
  | `playbooks.list-versions`                              | `playbooks.versions.list`                              | `stella capability playbooks list-versions` → `stella capability playbooks versions-list`                                                           |
  | `playbooks.restore-version`                            | `playbooks.versions.restore`                           | `stella capability playbooks restore-version` → `stella capability playbooks versions-restore`                                                      |
  | `properties.create-batch`                              | `properties.batch.create`                              | `stella capability properties create-batch` → `stella capability properties batch-create`                                                           |
  | `properties.suggest-prompt`                            | `properties.prompt.suggest`                            | `stella capability properties suggest-prompt` → `stella capability properties prompt-suggest`                                                       |
  | `rates.entries-create`                                 | `rates.entries.create`                                 | unchanged                                                                                                                                           |
  | `rates.entries-delete`                                 | `rates.entries.delete`                                 | unchanged                                                                                                                                           |
  | `rates.entries-read`                                   | `rates.entries.list`                                   | `stella capability rates entries-read` → `stella capability rates entries-list`                                                                     |
  | `rates.entries-update`                                 | `rates.entries.update`                                 | unchanged                                                                                                                                           |
  | `reports.clone-builtin`                                | `reports.builtins.clone`                               | `stella capability reports clone-builtin` → `stella capability reports builtins-clone`                                                              |
  | `reports.export-view`                                  | `reports.views.export`                                 | `stella capability reports export-view` → `stella capability reports views-export`                                                                  |
  | `reports.list-exports`                                 | `reports.exports.list`                                 | `stella capability reports list-exports` → `stella capability reports exports-list`                                                                 |
  | `reports.list-templates`                               | `reports.templates.list`                               | `stella capability reports list-templates` → `stella capability reports templates-list`                                                             |
  | `reports.read-export`                                  | `reports.exports.get`                                  | `stella capability reports read-export` → `stella capability reports exports-get`                                                                   |
  | `skills.from-blueprint`                                | `skills.from-blueprint.create`                         | `stella capability skills from-blueprint` → `stella capability skills from-blueprint-create`                                                        |
  | `skills.generate-draft`                                | `skills.drafts.generate`                               | `stella capability skills generate-draft` → `stella capability skills drafts-generate`                                                              |
  | `skills.import-url`                                    | `skills.from-url.import`                               | `stella capability skills import-url` → `stella capability skills from-url-import`                                                                  |
  | `skills.list-commands`                                 | `skills.commands.list`                                 | `stella capability skills list-commands` → `stella capability skills commands-list`                                                                 |
  | `style-sets.create-from-editor`                        | `style-sets.from-editor.create`                        | `stella capability style-sets create-from-editor` → `stella capability style-sets from-editor-create`                                               |
  | `style-sets.read-editor`                               | `style-sets.editor.get`                                | `stella capability style-sets read-editor` → `stella capability style-sets editor-get`                                                              |
  | `style-sets.read-stella-editor`                        | `style-sets.stella-editor.get`                         | `stella capability style-sets read-stella-editor` → `stella capability style-sets stella-editor-get`                                                |
  | `style-sets.update-from-editor`                        | `style-sets.from-editor.update`                        | `stella capability style-sets update-from-editor` → `stella capability style-sets from-editor-update`                                               |
  | `tasks.assignees-add`                                  | `tasks.assignees.add`                                  | unchanged                                                                                                                                           |
  | `tasks.assignees-remove`                               | `tasks.assignees.remove`                               | unchanged                                                                                                                                           |
  | `tasks.calendar`                                       | `tasks.calendar.list`                                  | `stella capability tasks calendar` → `stella capability tasks calendar-list`                                                                        |
  | `tasks.entity-links-create`                            | `tasks.entity-links.create`                            | unchanged                                                                                                                                           |
  | `tasks.entity-links-delete`                            | `tasks.entity-links.delete`                            | unchanged                                                                                                                                           |
  | `tasks.entity-links-read`                              | `tasks.entity-links.list`                              | `stella capability tasks entity-links-read` → `stella capability tasks entity-links-list`                                                           |
  | `templates.binding-catalog`                            | `templates.bindings.list`                              | `stella capability templates binding-catalog` → `stella capability templates bindings-list`                                                         |
  | `templates.categories-create`                          | `templates.categories.create`                          | unchanged                                                                                                                                           |
  | `templates.categories-delete`                          | `templates.categories.delete`                          | unchanged                                                                                                                                           |
  | `templates.categories-list`                            | `templates.categories.list`                            | unchanged                                                                                                                                           |
  | `templates.categories-update`                          | `templates.categories.update`                          | unchanged                                                                                                                                           |
  | `templates.clause-slots`                               | `templates.clause-slots.list`                          | `stella capability templates clause-slots` → `stella capability templates clause-slots-list`                                                        |
  | `templates.clauses-link`                               | `templates.clauses.link`                               | unchanged                                                                                                                                           |
  | `templates.clauses-list`                               | `templates.clauses.list`                               | unchanged                                                                                                                                           |
  | `templates.clauses-slot-update`                        | `templates.clause-slots.update`                        | `stella capability templates clauses-slot-update` → `stella capability templates clause-slots-update`                                               |
  | `templates.clauses-sync`                               | `templates.clauses.sync`                               | unchanged                                                                                                                                           |
  | `templates.clauses-sync-all`                           | `templates.outdated-clauses.sync`                      | `stella capability templates clauses-sync-all` → `stella capability templates outdated-clauses-sync`                                                |
  | `templates.clauses-unlink`                             | `templates.clauses.unlink`                             | unchanged                                                                                                                                           |
  | `templates.create-blank`                               | `templates.blank.create`                               | `stella capability templates create-blank` → `stella capability templates blank-create`                                                             |
  | `templates.create-from-style-set`                      | `templates.from-style-set.create`                      | `stella capability templates create-from-style-set` → `stella capability templates from-style-set-create`                                           |
  | `templates.create-from-styles`                         | `templates.from-styles.create`                         | `stella capability templates create-from-styles` → `stella capability templates from-styles-create`                                                 |
  | `templates.fill-by-id`                                 | `templates.fills.download`                             | `stella capability templates fill-by-id` → `stella capability templates fills-download`                                                             |
  | `templates.fill-preview`                               | `templates.fills.preview`                              | `stella capability templates fill-preview` → `stella capability templates fills-preview`                                                            |
  | `templates.fill-to-matter`                             | `templates.fills.create`                               | `stella capability templates fill-to-matter` → `stella capability templates fills-create`                                                           |
  | `templates.lookup-preview`                             | `templates.lookups.preview`                            | `stella capability templates lookup-preview` → `stella capability templates lookups-preview`                                                        |
  | `templates.save-document`                              | `templates.document.update`                            | `stella capability templates save-document` → `stella capability templates document-update`                                                         |
  | `templates.suggest-fields`                             | `templates.fields.suggest`                             | `stella capability templates suggest-fields` → `stella capability templates fields-suggest`                                                         |
  | `templates.versions-diff`                              | `templates.versions.diff`                              | unchanged                                                                                                                                           |
  | `templates.versions-get`                               | `templates.versions.get`                               | unchanged                                                                                                                                           |
  | `templates.versions-list`                              | `templates.versions.list`                              | unchanged                                                                                                                                           |
  | `templates.versions-summarize`                         | `templates.versions.summarize`                         | unchanged                                                                                                                                           |
  | `time-entries.batch-delete`                            | `time-entries.batch.delete`                            | unchanged                                                                                                                                           |
  | `time-entries.batch-update`                            | `time-entries.batch.update`                            | unchanged                                                                                                                                           |
  | `time-entries.export-csv`                              | `time-entries.csv.export`                              | `stella capability time-entries export-csv` → `stella capability time-entries csv-export`                                                           |
  | `time-entries.export-ledes`                            | `time-entries.ledes.export`                            | `stella capability time-entries export-ledes` → `stella capability time-entries ledes-export`                                                       |
  | `time-entries.export-pdf`                              | `time-entries.pdf.export`                              | `stella capability time-entries export-pdf` → `stella capability time-entries pdf-export`                                                           |
  | `time-entries.timer-start`                             | `time-entries.timer.start`                             | unchanged                                                                                                                                           |
  | `time-entries.timer-stop`                              | `time-entries.timer.stop`                              | unchanged                                                                                                                                           |
  | `usage.get-entitlement`                                | `usage.entitlement.get`                                | `stella capability usage get-entitlement` → `stella capability usage entitlement-get`                                                               |
  | `views.table-export`                                   | `views.table.export`                                   | unchanged                                                                                                                                           |

### Minor Changes

- [#3735](https://github.com/stella/stella/pull/3735) [`56b68d7`](https://github.com/stella/stella/commit/56b68d77ba55974c5e485318c9e39bd097ce22cf) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `annotation list|create|update|delete` reads and writes highlights and comments on case-law decisions and statute versions.

### Patch Changes

- [#3741](https://github.com/stella/stella/pull/3741) [`dbc1f5d`](https://github.com/stella/stella/commit/dbc1f5d6605e00a560aa977a3d9231bc5f7a8980) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Capabilities that create or change documents now require `stella:documents_write`, the consent the named document tools already required: `entities.upload`, `entities.versions.upload`, `entities.bilingual.create`, `entities.from-legal-source.create`, `entities.versions.restore`, `document-translations.runs.create`, and `fields.kanban-placement.update`. `entities.duplicate` and `entities.copy` require it in addition to `stella:matters_write`. Document uploads through `uploads.create` and `uploads.update` require it too, and `stella upload` checks for both scopes before starting a new document.

- [#3740](https://github.com/stella/stella/pull/3740) [`6c8ed73`](https://github.com/stella/stella/commit/6c8ed73fbffce3ee6768d35c3a5f112b94a9875c) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `stella feedback submit` takes the `approval_token` that `stella feedback prepare` returns; the server refuses a report the token does not cover. Key-value output no longer truncates values without whitespace (tokens, ids, URLs), so they can be copied at any terminal width.

- [#3754](https://github.com/stella/stella/pull/3754) [`6b7dcc2`](https://github.com/stella/stella/commit/6b7dcc2aa330b863c8638497f5e463aa776480f4) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Template and capability commands advertise the input bounds and defaults the server already enforced. `DestructiveConfirmDialog` reports an unexpected confirm rejection instead of dropping it.

## 1.19.3

### Patch Changes

- [#3728](https://github.com/stella/stella/pull/3728) [`0d6bd5a`](https://github.com/stella/stella/commit/0d6bd5abf19cf86f71a6dd71ad9c39b3435fd8f1) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Narrow optional values before they reach rendered text and messages. The outline rail no longer draws a tick for a heading whose id matches an object prototype key.
- Updated dependencies [[`0d6bd5a`](https://github.com/stella/stella/commit/0d6bd5abf19cf86f71a6dd71ad9c39b3435fd8f1)]:
  - @stll/stable-stringify@0.2.1

## 1.19.2

### Patch Changes

- [#3694](https://github.com/stella/stella/pull/3694) [`036952a`](https://github.com/stella/stella/commit/036952a1bc97d05abefd2976b53c0647485c04f8) Thanks [@jan-kubica](https://github.com/jan-kubica)! - A citation's polarity can now read `mixed`, for a citing decision that departs from the cited one at one mention and relies on it at another.

## 1.19.1

### Patch Changes

- [#3675](https://github.com/stella/stella/pull/3675) [`92193be`](https://github.com/stella/stella/commit/92193bea3ea839677b85ec5a8ade314a6d50aea9) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Capability inputs for list reads, view-template deletion and desktop-edit handoff status now declare matterId.

## 1.19.0

### Minor Changes

- [#3615](https://github.com/stella/stella/pull/3615) [`3d707ee`](https://github.com/stella/stella/commit/3d707ee62711467446bca97c01610f7ad186f4c4) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `stella feedback prepare` now takes a structured report (`--kind`, `--area`, `--title`, `--what-happened`, optional `--expected`, `--steps`, `--evidence`, and `--context.*`) and returns the sanitized report without sending anything. The new `stella feedback submit` files the approved report with the maintainers and prints a receipt (`FB-XXXX-XXXX`); it asks for confirmation, and `--yes` skips the prompt. The prefilled issue URL and `gh` command are gone.

## 1.18.1

### Patch Changes

- [#3648](https://github.com/stella/stella/pull/3648) [`d26c4dc`](https://github.com/stella/stella/commit/d26c4dc8850b2803b10a0f0917011513dd027093) Thanks [@jan-kubica](https://github.com/jan-kubica)! - A nested object flag such as `--base.url` is documented and checked as required when the tool requires it; `--input` still satisfies it.

## 1.18.0

### Minor Changes

- [#3642](https://github.com/stella/stella/pull/3642) [`7a4eb64`](https://github.com/stella/stella/commit/7a4eb647bd86097052c962031d4541bb65128272) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `document comparison prepare-from-links` stages two .docx files for `document compare` from HTTPS links the server downloads.

## 1.17.0

### Minor Changes

- [#3621](https://github.com/stella/stella/pull/3621) [`4a0b87f`](https://github.com/stella/stella/commit/4a0b87fe1b7fb248273abac0ca7d586267f45009) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `document compare` creates a tracked-changes DOCX redline between stored versions of a document, either against an explicit base or against a version's predecessor, previewing it or saving it as a derived version.

- [#3621](https://github.com/stella/stella/pull/3621) [`4a0b87f`](https://github.com/stella/stella/commit/4a0b87fe1b7fb248273abac0ca7d586267f45009) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `document comparison prepare` reserves short-lived upload slots for two .docx files that are not stored in stella, and `document compare` gains an `uploads` source that redlines them and returns the result as a temporary download link.

## 1.16.0

### Minor Changes

- [#3614](https://github.com/stella/stella/pull/3614) [`67a71a6`](https://github.com/stella/stella/commit/67a71a6b38e4a077012736da52ea45b84f1f4548) Thanks [@shanehobson](https://github.com/shanehobson)! - The new `playbook save` creates a review playbook, or adds, changes, and removes positions in one: `positions` lists only what a call adds or changes (an entry with `source_id` replaces that stored position, one without is added), `remove_source_ids` deletes, and an update passes the playbook's `updatedAt` as `expected_updated_at`. `playbooks create` and `playbooks update` are now reached through it.

## 1.15.0

### Minor Changes

- [#3557](https://github.com/stella/stella/pull/3557) [`df130cb`](https://github.com/stella/stella/commit/df130cb9baa7c4f0c6986fc20861c2fedb657263) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `stella capability entity-views rows-list` accepts `inboxView` in its input to return the caller's Inbox signals for that view in the same window as tasks, ordered by the same sorts under one cursor, and `--as-of` for the calendar day task risk is measured against.

## 1.14.0

### Minor Changes

- [#3572](https://github.com/stella/stella/pull/3572) [`0c68aa8`](https://github.com/stella/stella/commit/0c68aa803e92647e9ed87c462bac4708deeb9f15) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `template fill` reports what each AI-decided condition was settled on and by whom; `template list --template-id` lists every `{% if %}` block with its governing field path and kind; the new `template preview-conditions` asks what a set of values would decide, at decision-model cost only.

### Patch Changes

- [#3591](https://github.com/stella/stella/pull/3591) [`02a482b`](https://github.com/stella/stella/commit/02a482b7f49a84d2e610a81b78aee70b244afd08) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Regenerate the MCP registry snapshot: `search_boe_legislation` no longer declares a five-character ceiling on `cursor`; the server reads a value no page boundary could be as no cursor.

## 1.13.0

### Minor Changes

- [#3571](https://github.com/stella/stella/pull/3571) [`0785172`](https://github.com/stella/stella/commit/0785172db16d55602f4ddf19e48a47269949080d) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Quieter registry drift and two ways to hand a command its input. A diverged
  server registry now prints one counted line on stderr, with the tool names
  behind `--verbose`, and stays silent for `--help`, `auth` and `compatibility`;
  when the drift removed the tool behind the command being run, that is an error
  on the command (exit 4) rather than an unknown-command usage failure. A command
  whose tool takes a document accepts `--file <path>`, reading the local file into
  the tool's own base64 field up to the ceiling that field's schema declares. Every
  generated command accepts `--schema`, printing its input JSON schema and exiting.

## 1.12.0

### Minor Changes

- [#3564](https://github.com/stella/stella/pull/3564) [`9f4aa8f`](https://github.com/stella/stella/commit/9f4aa8f4809e79da0ab7192f59d87238c8e495ae) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Adds `stella capability time-entries suggestions-list` and `stella capability time-entries suggestions-decisions-create`: list suggested time entries for a day from the signed-in user's own matter activity, then accept one into a time entry or dismiss it.

## 1.11.0

### Minor Changes

- [#3554](https://github.com/stella/stella/pull/3554) [`2d013c9`](https://github.com/stella/stella/commit/2d013c931f26a85b8c92c7300409670fd4d721f0) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Removes `stella capability tasks list`; `stella task list` lists tasks across matters.

## 1.10.0

### Minor Changes

- [#3550](https://github.com/stella/stella/pull/3550) [`aef1774`](https://github.com/stella/stella/commit/aef17746472f24758c790905ed26676c19b56770) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `stella task list` no longer requires `--matter-id`: without it, it lists tasks across every matter you can read, soonest due first, and each task names its matter. `--assignee me` keeps only your own assignments. Adds the `stella capability tasks list` command for the same list over HTTP.

## 1.9.0

### Minor Changes

- [#3549](https://github.com/stella/stella/pull/3549) [`525a7b8`](https://github.com/stella/stella/commit/525a7b857df870ec1ff38fba706cf5addd8fd42f) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Mark commands the connected server has gated off everywhere they are listed: root `--help` and group briefs name disabled groups and children, and capability commands are marked from the server's new `x-stella-feature-omitted-capabilities` evidence in `--help` and `tools list`.

## 1.8.1

### Patch Changes

- [#3532](https://github.com/stella/stella/pull/3532) [`e0964ce`](https://github.com/stella/stella/commit/e0964cef872b0f20d62b8759af08e371ae88a55c) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Regenerate the MCP registry snapshot: the OpenAI-compatible `search` and `fetch` now state their result-id vocabulary, and `fetch` accepts a prefixed corpus id beside a document UUID. Both stay excluded from the CLI, which has its own corpus commands.

## 1.8.0

### Minor Changes

- [#3499](https://github.com/stella/stella/pull/3499) [`fec5b75`](https://github.com/stella/stella/commit/fec5b75de0cc1bbd4b922962f9deedcc16eb0205) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `case-law search` no longer requires a question's function words. It reports
  `searches[].queryUsed` (the words the search required) and
  `searches[].warnings`, and takes `--strict` to require every word.

## 1.7.1

### Patch Changes

- [#3493](https://github.com/stella/stella/pull/3493) [`264593e`](https://github.com/stella/stella/commit/264593e2729be0a11aff8a206ad38451fdb56377) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `--country` on `case-law search` and `legislation search` states what it
  accepts: an ISO 3166-1 alpha-3 or alpha-2 code, or the country's name in a
  language the corpus serves. The admitted list is unchanged; only the help text
  and the generated contract now describe the spellings the server reads.

## 1.7.0

### Minor Changes

- [#3470](https://github.com/stella/stella/pull/3470) [`53e54bf`](https://github.com/stella/stella/commit/53e54bf4f1629fa48a9429e4f792245fe75d5fa9) Thanks [@jan-kubica](https://github.com/jan-kubica)! - New `case-law lookup` command: resolve docket numbers and ECLIs to decisions, several per call, answering `found`, `ambiguous` or `not_found` per reference.

## 1.6.0

### Minor Changes

- [#3465](https://github.com/stella/stella/pull/3465) [`cbe581f`](https://github.com/stella/stella/commit/cbe581f2aedd1fa831eb32221a52daaca5cfcb46) Thanks [@jan-kubica](https://github.com/jan-kubica)! - case-law search takes several queries; case-law read takes several decision ids.

## 1.5.1

### Patch Changes

- [#3459](https://github.com/stella/stella/pull/3459) [`6253a8f`](https://github.com/stella/stella/commit/6253a8f4dd77aab29d375350d39f0f626f1ce760) Thanks [@jan-kubica](https://github.com/jan-kubica)! - A fourth MCP audience at `/mcp-law` lists only the public legal-corpus tools; the corpus legislation search no longer names the BOE connector.

## 1.5.0

### Minor Changes

- [#3456](https://github.com/stella/stella/pull/3456) [`1380c26`](https://github.com/stella/stella/commit/1380c26dcf52b162f0b8475d10b34fb26a36bdc3) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Corpus legislation search, point-in-time statute read, batch provision read and provision history become `legislation` commands; the BOE search moves to `legislation boe-search`.

## 1.4.1

### Patch Changes

- [#3423](https://github.com/stella/stella/pull/3423) [`a47047b`](https://github.com/stella/stella/commit/a47047b8bcda7b3d5161a48373f362d0f8a40d0c) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Legislation search now documents `CZE` (Czechia) as the supported jurisdiction. Unsupported jurisdiction filters return HTTP 400 with guidance to use `CZE` or omit the filter.

## 1.4.0

### Minor Changes

- [#3435](https://github.com/stella/stella/pull/3435) [`79b2d6f`](https://github.com/stella/stella/commit/79b2d6f8aa38df700555a2cdaa796af36c536433) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Add agenda-kind filters and shared view-toolbar and Kanban proposal primitives. Expose cross-matter saved-view operations through the generated CLI capability tree. Replace view-switcher `renderActions` with `actionMenu`, which owns the vertical menu trigger. Hide redundant empty-lane counts and let empty Kanban cells scroll with the board.

## 1.3.1

### Patch Changes

- [#3420](https://github.com/stella/stella/pull/3420) [`3a33e1a`](https://github.com/stella/stella/commit/3a33e1a0399c6d8d698b3569d1ebcbd6e6fdb36c) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Expose optional copy names and replay-safe target identities for document duplication.

## 1.3.0

### Minor Changes

- [#3284](https://github.com/stella/stella/pull/3284) [`ce453f1`](https://github.com/stella/stella/commit/ce453f1abaf93f6543c6bafbceaab3795c1faa2a) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Case-law search accepts a sort and reports each hit's citation authority and matching-passage count; a new `case-law citations` capability lists what a decision cites or is cited by, with the treatment and the citing passage.

## 1.2.14

### Patch Changes

- [#3367](https://github.com/stella/stella/pull/3367) [`4181271`](https://github.com/stella/stella/commit/4181271d2de5f2e932deed74898b251b6239afa5) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Keep the CLI capability catalog in sync with the API contract.

## 1.2.13

### Patch Changes

- [#3236](https://github.com/stella/stella/pull/3236) [`00fd0ea`](https://github.com/stella/stella/commit/00fd0ea8b2cbc20f80ba4c11950487b74e3ffce1) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Add the generated document comparison capability command.

## 1.2.12

### Patch Changes

- [#3268](https://github.com/stella/stella/pull/3268) [`d088d60`](https://github.com/stella/stella/commit/d088d602c7e377fa123c7aa5c9917a80bd47f77d) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Report the current document reference on verification-code matches and the continued numbering when a matter takes over a reference used before.

## 1.2.11

### Patch Changes

- [#3163](https://github.com/stella/stella/pull/3163) [`50a59c1`](https://github.com/stella/stella/commit/50a59c17a22fb018fd93c7608dd3055181d1da2c) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Describe verification-code-only document reference resolution and include document references in entity reads.

## 1.2.10

### Patch Changes

- [#3233](https://github.com/stella/stella/pull/3233) [`188b614`](https://github.com/stella/stella/commit/188b6147a2d9f4933011b850461c89885a291e74) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Remove source-language input from document translation commands so translation engines infer it from the document.

## 1.2.9

### Patch Changes

- [#3057](https://github.com/stella/stella/pull/3057) [`0913e83`](https://github.com/stella/stella/commit/0913e8385107e8195bbf4ef0baf17a2cd4599114) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Expose the source field selector when copying an entity to another matter.

## 1.2.8

### Patch Changes

- [#3210](https://github.com/stella/stella/pull/3210) [`d1f836f`](https://github.com/stella/stella/commit/d1f836f71183efd04f11c14beb973c44517f9550) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Require a country when searching public case law.

## 1.2.7

### Patch Changes

- [#3211](https://github.com/stella/stella/pull/3211) [`d8dc3fd`](https://github.com/stella/stella/commit/d8dc3fd78a7adb0d0893ee6cbf331e6898d78e53) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Route CLI arguments through the server's shared schema-derived normalization and validation boundary.

## 1.2.6

### Patch Changes

- [#3194](https://github.com/stella/stella/pull/3194) [`24656a2`](https://github.com/stella/stella/commit/24656a28a7e978e6893b4c7a922135bf93393215) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Accept search responses that state whether their result total is exact, estimated, or not counted.

## 1.2.5

### Patch Changes

- [#3189](https://github.com/stella/stella/pull/3189) [`26ae00b`](https://github.com/stella/stella/commit/26ae00bcda0ec6e97fd29e9efcc1a76a8f1186d0) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Align generated MCP behavioral annotations and destructive command metadata with the server registry.

## 1.2.4

### Patch Changes

- [#3190](https://github.com/stella/stella/pull/3190) [`96fc95e`](https://github.com/stella/stella/commit/96fc95ee219c193453df074546becc8474a0e6d2) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Describe the explicit decision text fields returned by the case-law decision command.

## 1.2.3

### Patch Changes

- [#3141](https://github.com/stella/stella/pull/3141) [`088e15d`](https://github.com/stella/stella/commit/088e15d2cb4c37a1b7f7e5380bbca62ab1704ce2) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Use Temporal for calendar calculations and wall clocks, with a native implementation when available and a bundled fallback otherwise. Preserve serialized timestamps and existing Date-based library interfaces.

## 1.2.2

### Patch Changes

- [#3137](https://github.com/stella/stella/pull/3137) [`63f962b`](https://github.com/stella/stella/commit/63f962b5ae86e0cf6cd6abc3342e68785b0951d5) Thanks [@jan-kubica](https://github.com/jan-kubica)! - The capability catalog follows the template surface: `templates.manifest` (embed a field manifest into an uploaded DOCX) is gone, and `templates.create`, `templates.save-document` and `templates.update` no longer take a `manifest` argument. A template's fields are what its markers declare.

## 1.2.1

### Patch Changes

- [#3101](https://github.com/stella/stella/pull/3101) [`c69d0a1`](https://github.com/stella/stella/commit/c69d0a11b544ac75c7362483428c5a2009676c81) Thanks [@jan-kubica](https://github.com/jan-kubica)! - The template marker grammar is the docxtpl dialect of Jinja: `{{ path | filter(…) }}` value markers whose filter chain carries the field configuration, `{% if %}` / `{% elif %}` / `{% else %}` / `{% endif %}`, `{% for alias in path %}` … `{% endfor %}` with `loop.*` counters, `{%p %}` and `{%tr %}` placement, and `clause()` / `num()` / `ref()` functions. The old `{{#each}}` / `{{#if}}` / `{{@…}}` forms are rejected as `legacy_marker` with the exact replacement named. The CLI catalog follows the tool schemas: composites (`parts`, `format`) leave the agent wire and a maximum constraint is at least 1.

## 1.2.0

### Minor Changes

- [#3045](https://github.com/stella/stella/pull/3045) [`d6c8fc9`](https://github.com/stella/stella/commit/d6c8fc910050b1b05f9adba3005ead156a705d30) Thanks [@shanehobson](https://github.com/shanehobson)! - The entity readers take a `find` filter: `entities.read-window`, the kanban group reader and the group-counts reader accept `body.find` (via `--input`, like the other structured body fields), narrowing rows to those whose displayed name or chosen columns contain a literal substring. It is not `search`, which ranks an asynchronous index of document titles and adds sort keys; a find filters exactly what the grid renders. `find.scope.type` `all` also matches the row's name, `columns` matches only `find.scope.propertyIds`. `find.term` is at least three characters once trimmed: the cells are read through a trigram index, which a shorter term cannot use.

## 1.1.0

### Minor Changes

- [#3102](https://github.com/stella/stella/pull/3102) [`41ef6b1`](https://github.com/stella/stella/commit/41ef6b1d5170789f1b93a8a4604d6d98633fb0b4) Thanks [@jan-kubica](https://github.com/jan-kubica)! - The server advertises API protocol 2 for the matter vocabulary, and this CLI
  speaks only protocol 2. A CLI built for protocol 1 now fails
  `compatibility check` against such a server with an upgrade message, instead
  of failing on its first renamed input.

### Patch Changes

- [#3077](https://github.com/stella/stella/pull/3077) [`a8c9cf8`](https://github.com/stella/stella/commit/a8c9cf89ef701eaac16a3c34a9d32b55d7a1e2dc) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `template save` is replaced by `template create` and `template configure-fields`, one command per intent. Creating a template returns the fields the document declares and the exact configure call to make next, and passing a template id publishes a new version of that template rather than a second one. A field's "who fills this" is now a single `source` with a type (`person`, `ai`, `lookup`, `contact`, `party`, `matter`, `attorney`, `firm`, `formula`, `condition`) instead of six keys that could contradict each other, and configuring fields applies the entries it can and reports the rest per entry instead of refusing the whole call.

## 1.0.0

### Major Changes

- [#2996](https://github.com/stella/stella/pull/2996) [`a5babe4`](https://github.com/stella/stella/commit/a5babe46525dbea0431c8b777648fb530e918ba6) Thanks [@jan-kubica](https://github.com/jan-kubica)! - The client-engagement container is now called a matter everywhere the CLI speaks: `--workspace-id` and the synthesized `--workspace` become `--matter-id`, `stella capability workspaces …` becomes `stella capability matters …`, and the `matter_id` input alias is gone because `matter_id` is now the canonical name. This CLI requires a server on contract revision 2 or newer, and older CLIs cannot talk to one.

### Minor Changes

- [#2979](https://github.com/stella/stella/pull/2979) [`1ed653b`](https://github.com/stella/stella/commit/1ed653ba2c78b34f37e6a7af3b3c4765534e4cec) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Smooth out the first-session papercuts: a registry cache the current schema cannot read is rebuilt instead of skipped forever; unknown commands and flags exit 2 and auth failures exit 3 per the documented contract; a default login requests the working scope set; tables fit the terminal, drop empty columns, and flatten nested objects; tool errors name the flag instead of the wire field; `--input` accepts camelCase keys; help briefs use the tool's description, groups list their commands, and a Required line states each command's inputs; workspace-scoped capabilities all take `--workspace-id`; commands a deployment has gated off are marked in help and `tools list`; `upload` prints the finalized document like other saves; `auth whoami` says how long the session has left; `task delete` removes a task (new `delete_task` tool).

- [#3034](https://github.com/stella/stella/pull/3034) [`4348458`](https://github.com/stella/stella/commit/43484581996a74f8e25a655149bc01349c4866a5) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `stella template save-filled` takes `--completion-mode`, the same strict-by-default policy `stella template fill` already had: a fill that leaves `{{placeholders}}` live now fails instead of writing that document into a matter. `stella template fill` takes `--output-mode` (`text` by default, `docx` for the base64 archive), so a fill no longer returns a large base64 blob unless it is asked for. `stella capability templates fill-preview` takes `values` as a JSON object through `--input` instead of a JSON-encoded string flag.

- [#3034](https://github.com/stella/stella/pull/3034) [`4348458`](https://github.com/stella/stella/commit/43484581996a74f8e25a655149bc01349c4866a5) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `stella capability templates fill-to-matter` now takes `values` as a JSON object through `--input` instead of a JSON-encoded string flag, matching `fill-preview`. The stored-template fill endpoints behind them read the same object: `templates.fill-by-id`, `templates.fill-preview`, and `templates.fill-to-matter` take `values` as a field-path map in the JSON body, and the web fill form sends it that way. The multipart upload fill (`templates.fill`) keeps `values` JSON-encoded, because a multipart field carries a string.

- [#3034](https://github.com/stella/stella/pull/3034) [`4348458`](https://github.com/stella/stella/commit/43484581996a74f8e25a655149bc01349c4866a5) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `stella reference show template-workflow` prints the end-to-end template procedure: author markers, create the template, read the discovered paths back, configure the fields, preview the fill, persist it into a matter, plus the completion gate and the marker rules that are easy to get wrong.

- [#2998](https://github.com/stella/stella/pull/2998) [`eef001f`](https://github.com/stella/stella/commit/eef001fefc5fb0c5d5c7e79b38338c90725b3e8f) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Translation goes through the background run: `stella capability document-translations runs-create` starts one and `runs-get` reads its progress and output. The synchronous `stella capability entities translate` command is gone.

### Patch Changes

- [#3034](https://github.com/stella/stella/pull/3034) [`4348458`](https://github.com/stella/stella/commit/43484581996a74f8e25a655149bc01349c4866a5) Thanks [@jan-kubica](https://github.com/jan-kubica)! - A registry lookup field addresses every one of its output formats by
  `{{path.key}}`, and the first format is additionally what a bare `{{path}}`
  marker renders. A template whose only markers are the keyed ones therefore
  fills from a single registry round trip, and `path` is configurable as the
  lookup even though no `{{path}}` marker exists. A path the document writes as
  its own marker is no longer dropped as a namespace parent, so it fills instead
  of surviving as literal text. Overlay rejections now travel in the structured
  error envelope with an `issues[].path` per offending entry, a lookup format key
  colliding with a separately configured field at the same path is refused naming
  both, and a field naming two derived sources says which two. The
  `list_templates` detail payload echoes the whole field configuration —
  registry, validation, binding source, `aiSeesDocument`, and the derived rules
  keyed the way the `fields` overlay names them. A loop item's configuration
  (`attorneys.name`) is kept as its own manifest field instead of being dropped
  with the array root it folds into, and a declared property sent as `null` is
  read as unset rather than as a value.

- [#3036](https://github.com/stella/stella/pull/3036) [`f16ae79`](https://github.com/stella/stella/commit/f16ae79a24ece98b378489728ee78047b080dc2b) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Every id a tool accepts that names a persisted record is now advertised as a UUID, so a malformed id is rejected before it is sent instead of failing on the server.

- [#3002](https://github.com/stella/stella/pull/3002) [`6302ab3`](https://github.com/stella/stella/commit/6302ab3adbd9dc9d88db26938f09bcad81e99f38) Thanks [@jan-kubica](https://github.com/jan-kubica)! - The work transition capability's description says that completing or cancelling the task a workflow review gate raised approves or rejects that gate.

- [#3034](https://github.com/stella/stella/pull/3034) [`4348458`](https://github.com/stella/stella/commit/43484581996a74f8e25a655149bc01349c4866a5) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `template save`'s `--docx-base64` help now states that the flag carries the original file's bytes encoded verbatim, and that parts must never be stripped out to shrink it.

- [#3034](https://github.com/stella/stella/pull/3034) [`4348458`](https://github.com/stella/stella/commit/43484581996a74f8e25a655149bc01349c4866a5) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Clarify that updating a template manifest embeds it into a new stored DOCX version.

## 0.10.1

### Patch Changes

- [#2947](https://github.com/stella/stella/pull/2947) [`6f86823`](https://github.com/stella/stella/commit/6f86823e5e9eb4f2b2a8027a021063b909ca44e3) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Exhaustiveness checks panic instead of returning the unhandled value, and a
  fallback after the assertion counts as returning it.

- [#2948](https://github.com/stella/stella/pull/2948) [`ff290f9`](https://github.com/stella/stella/commit/ff290f9ac184d94bf739c508ef1e766e7459f388) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Cursor parameters on list capabilities carry the shared helper's description.

- [#2966](https://github.com/stella/stella/pull/2966) [`b65402c`](https://github.com/stella/stella/commit/b65402c1275643db5739fdfaab6156fe5e7524f5) Thanks [@jan-kubica](https://github.com/jan-kubica)! - The registry cache fingerprints tool schemas through `@stll/stable-stringify` instead of a private copy. Key order and output are unchanged, so cached deltas stay valid.

- [#2972](https://github.com/stella/stella/pull/2972) [`58951e1`](https://github.com/stella/stella/commit/58951e13fa4c181473e19b3ec2d35d19f3fa9bda) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Remove suppression directives for a retired lint rule; no runtime change.
- Updated dependencies [[`b65402c`](https://github.com/stella/stella/commit/b65402c1275643db5739fdfaab6156fe5e7524f5)]:
  - @stll/stable-stringify@0.2.0

## 0.10.0

### Minor Changes

- [#2839](https://github.com/stella/stella/pull/2839) [`27f0a67`](https://github.com/stella/stella/commit/27f0a67434fbbf1d66da2236f767eccd31fbf451) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Rename the workspace-scoping tool input to `workspace_id`. Breaking for the generated commands that scoped to a workspace: they now take `--workspace-id` instead of `--matter-id`, as does `stella upload`. Matter-entity commands (`matter save`, `matter delete`, `matter list`, `matter link-contact`) keep `--matter-id`. `--input` still accepts the deprecated `matter_id` key for one release.

## 0.9.0

### Minor Changes

- [#2759](https://github.com/stella/stella/pull/2759) [`700b43d`](https://github.com/stella/stella/commit/700b43d923d29a4c3025dc16ffbf2e390a08b82a) Thanks [@shanehobson](https://github.com/shanehobson)! - Expose the chat thread fork endpoint. `POST /chat/threads/:threadId/fork` copies
  a thread's history up to a chosen message into a new thread, so the route map
  and capability catalog now carry it.

### Patch Changes

- [#2799](https://github.com/stella/stella/pull/2799) [`9572668`](https://github.com/stella/stella/commit/95726685abcd668540f3b499aed9b5b31c133476) Thanks [@jan-kubica](https://github.com/jan-kubica)! - The generated agent skill (`stella-cli/SKILL.md`) now documents every curated
  command's flags (name, required/optional, type, one-line description) and adds
  a "When no curated command fits" section: the live capability domain list, two
  worked `stella capability <domain> <action>` examples, and a note that
  `--input` JSON keys follow the schema's own casing (snake_case for curated
  tools, camelCase for capability commands) rather than a guessable convention.
  It also states that the CLI cannot upload a binary file (a new document
  version), which needs an MCP-connected client or the web app instead.

- [#2831](https://github.com/stella/stella/pull/2831) [`1526d76`](https://github.com/stella/stella/commit/1526d7634ac8ff39ec8cdd7081ff2a39a403bedd) Thanks [@jan-kubica](https://github.com/jan-kubica)! - The capability catalog lists the task assignee move operation, which reassigns a task from one person to another in a single request.

- [#2801](https://github.com/stella/stella/pull/2801) [`440d293`](https://github.com/stella/stella/commit/440d293cf213ef78c9e19378dd9bda3deed7f7b8) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Regenerate template tool descriptions (`list_templates`, `fill_template`, `save_filled_template`) for the required-fields fill rejection and `arrays` shape hint.

## 0.8.0

### Minor Changes

- [#2771](https://github.com/stella/stella/pull/2771) [`4c0377f`](https://github.com/stella/stella/commit/4c0377f5ab2a3265ec4f80422118ee29b4ad72ce) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Login persists the default server; `--scopes` takes resource scopes only and the identity set (incl. `offline_access`) is always requested; `whoami` shows the account; `--server` is accepted by every command; the registry drift notice no longer fires for feature-gated tools and names the tools it does report. Removed the no-op `--keychain` flag, renamed `upload --workspace` to `--matter-id`, moved `search read` to `document content`, and `invoke_capability`'s `validateOnly` argument is now `validate_only` (the `--validate-only` flag is unchanged).

- [#2789](https://github.com/stella/stella/pull/2789) [`f584dc5`](https://github.com/stella/stella/commit/f584dc5248faf1e1592ed19dbadb965a585402ee) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Every tool input is snake_case at every depth. `clause save` body paragraphs take `list_kind`, `list_level`, `is_directive`, `directive_kind`, `directive_expression`; `template save` field overlays take `input_type`, `options_from`, `ai_prompt`, `ai_adapt`, `ai_sees_document`, `date_format`, `parts[].input_type` and `validation.min_length`/`max_length`/`min_items`/`max_items`; `organization set-jurisdictions` takes `country_code` and `is_primary`. The former camelCase spellings are rejected. `date-time` inputs admit a leap second only as `23:59:60`.

### Patch Changes

- [#2785](https://github.com/stella/stella/pull/2785) [`41fddf1`](https://github.com/stella/stella/commit/41fddf1ee88637d63b6d31857e2519da067643b2) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Generated capability commands expose bounded integer flags where the server advertises them instead of routing those fields to `--input`; `date` and `date-time` inputs are refused when they name a day the calendar lacks or a time field out of range.

## 0.7.2

### Patch Changes

- [#2681](https://github.com/stella/stella/pull/2681) [`55fbefc`](https://github.com/stella/stella/commit/55fbefcd2b202ac40d9222ac6c9fb4d3507fe96d) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Extend the capability catalog with the document review endpoints: proposing
  positions from a reference, resolving parties, and saving a run as a playbook.

## 0.7.1

### Patch Changes

- [#2669](https://github.com/stella/stella/pull/2669) [`faa424b`](https://github.com/stella/stella/commit/faa424b60009a5a05e431e09137a167518d20cdf) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Ship the capability catalog from one canonical package path.

## 0.7.0

### Minor Changes

- [#2350](https://github.com/stella/stella/pull/2350) [`e593a45`](https://github.com/stella/stella/commit/e593a45715d1fe07f27841de5539f548c8787ed2) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Refresh the capability catalog with the inbox signal capabilities (list, read, request, snooze, dismiss, assign, accept), retain the governed `my-work` queue for the Inbox work view, and drop the retired `my-tasks` capability. The navigation-only count endpoint remains internal.

### Patch Changes

- [#2613](https://github.com/stella/stella/pull/2613) [`4f8e6c8`](https://github.com/stella/stella/commit/4f8e6c847cf29b50f1e2a96defdb2068c6cf2476) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Refresh the `work-obligations.queues.list` capability description: the My Work queues now partition the owner's work (at-risk holds due work; inbox and upcoming split the rest by acknowledgement).

- [#2623](https://github.com/stella/stella/pull/2623) [`fb15c4d`](https://github.com/stella/stella/commit/fb15c4d1d4da13123c07abd64d69651dd99b9ae0) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Rename the `work-obligations.queues.list` queue value `inbox` to `to_acknowledge`, so the governed My Work queue no longer collides with the inbox signal feed. The capability description names the new queue.

- [#2618](https://github.com/stella/stella/pull/2618) [`f361688`](https://github.com/stella/stella/commit/f361688d3177ec025f399c9f4393590a7c9eb829) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Accept `court` as a work-obligation source type on `work-obligations.update`, for deadlines that come from a court registry rather than a calendar.

## 0.6.8

### Patch Changes

- [#2525](https://github.com/stella/stella/pull/2525) [`fe88df0`](https://github.com/stella/stella/commit/fe88df042170c2e1e3ed844fb044ba683240d6fe) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Regenerate the capability catalog with the bounded workflow target-count input.

- [#2526](https://github.com/stella/stella/pull/2526) [`355d6c1`](https://github.com/stella/stella/commit/355d6c1e48fef5d15f15435bd9ce26a0f88b4b2e) Thanks [@jan-kubica](https://github.com/jan-kubica)! - - @stll/auth-model: Require a verified email address before an organization invitation grants access.
  - @stll/cli: Regenerate the route map for the `properties.preview` capability's access and scope.
  - @stll/workspace-ui: Load person avatar images lazily and without a referrer.

- [#2517](https://github.com/stella/stella/pull/2517) [`787c653`](https://github.com/stella/stella/commit/787c65351474e007eb8ae99b950035ba29aaa9b3) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Expose skill revision, proposal, and comment capabilities.

## 0.6.7

### Patch Changes

- [#2474](https://github.com/stella/stella/pull/2474) [`8644102`](https://github.com/stella/stella/commit/86441029782024b5364b1adf011152cfed99a755) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Describe the Better Auth 1.7 issuer identity contract and request resource-scoped OAuth tokens from the CLI.

## 0.6.6

### Patch Changes

- [#2372](https://github.com/stella/stella/pull/2372) [`425b628`](https://github.com/stella/stella/commit/425b6285ee00f22cebcb5635f4433dcb1938d841) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Use canonical Valibot guards and discard unmodeled registry and OAuth response fields.

- [#2389](https://github.com/stella/stella/pull/2389) [`5c2aff5`](https://github.com/stella/stella/commit/5c2aff55fb6c454aadc1dbfbf97baac3cdd057c3) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Consolidate shared command execution contracts without changing CLI behavior.

- [#2379](https://github.com/stella/stella/pull/2379) [`d21b5dc`](https://github.com/stella/stella/commit/d21b5dca3bd92767a441ef8531cb5c52e2161589) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Keep legislation command metadata aligned with the public reader response.

## 0.6.5

### Patch Changes

- [#2328](https://github.com/stella/stella/pull/2328) [`cd0f66c`](https://github.com/stella/stella/commit/cd0f66c62f815f8e351829aaba63429e6127f2a0) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Add the `entities bilingual-create` capability leaf: create a two-column bilingual copy of a DOCX document.

- [#2338](https://github.com/stella/stella/pull/2338) [`f9dc04a`](https://github.com/stella/stella/commit/f9dc04afa5045c757a57a31938554a32bde6f984) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Add an optional `maxChildren` cap to the condition builder's capabilities; refresh the capability catalog with the bounded request filter arrays.

- [#2333](https://github.com/stella/stella/pull/2333) [`60a11f4`](https://github.com/stella/stella/commit/60a11f4d18e38870f02882ef41a6d39b925eb343) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Add an optional `maxSorts` cap to `SortChips`; refresh the capability catalog with the separate view-sort bound and the raised property cap.

## 0.6.4

### Patch Changes

- [#2319](https://github.com/stella/stella/pull/2319) [`abc9956`](https://github.com/stella/stella/commit/abc9956c2500d573daac99eb0141ef852724d334) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Expose citation-resolution census counts in the case-law ingestion status.

## 0.6.3

### Patch Changes

- [#2275](https://github.com/stella/stella/pull/2275) [`07bc505`](https://github.com/stella/stella/commit/07bc50550c4368d7872ee3b4579e5be9b2dd3fb5) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Add the bundled template-pack capabilities to the generated capability surface: list and read a pack, install its templates, and set whether the catalogue is offered.

## 0.6.2

### Patch Changes

- [#2101](https://github.com/stella/stella/pull/2101) [`440fc24`](https://github.com/stella/stella/commit/440fc24564fe59fbc38ad90bcb4e42ca6a24e50d) Thanks [@mirabatista](https://github.com/mirabatista)! - Refresh the generated capability catalog for the contact import endpoints.

- [#2101](https://github.com/stella/stella/pull/2101) [`440fc24`](https://github.com/stella/stella/commit/440fc24564fe59fbc38ad90bcb4e42ca6a24e50d) Thanks [@mirabatista](https://github.com/mirabatista)! - Describe contact directory exports in the generated capability catalog.

## 0.6.1

### Patch Changes

- [#2150](https://github.com/stella/stella/pull/2150) [`001496f`](https://github.com/stella/stella/commit/001496fdb43bee8301f50048e151187e011a9fed) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Accept an optional restated size estimate when starting a flow run through the generated capability surface.

## 0.6.0

### Minor Changes

- [#1939](https://github.com/stella/stella/pull/1939) [`772d79e`](https://github.com/stella/stella/commit/772d79e72739167c1b9deddb1d4a8214f8da2cae) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Describe each capability's file transport as a single disposition instead of two independent booleans. `list_capabilities` and `describe_capability` now carry a `transport` object naming the file field, whether it is required, the media types each leg accepts, and where the work can be done when the generic path cannot carry it; the `requiresFileInput` and `returnsFileResponse` fields are removed, with no compatibility aliases. A capability whose file input is optional now generates a command with the file field withheld, rather than being suppressed outright.

- [#1941](https://github.com/stella/stella/pull/1941) [`741fc94`](https://github.com/stella/stella/commit/741fc94b32ed60712f821c1b26964db65a1d2434) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Remove the synchronous `playbooks.review` capability. Document reviews now run as durable background runs; the review result is available through the document review run endpoints instead of a single blocking call.

### Patch Changes

- [#2014](https://github.com/stella/stella/pull/2014) [`1e00283`](https://github.com/stella/stella/commit/1e00283a0a6b2c82c9aa40a0bd73c4cee696f088) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Allow `playbooks.from-starter` to select the bundled SaaS agreement starter.

- [#1936](https://github.com/stella/stella/pull/1936) [`b5a39f0`](https://github.com/stella/stella/commit/b5a39f02b8da219af37e27f361b057ee68d8210e) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Ship every capability's full input schema. Three view capabilities previously exceeded the export byte cap and shipped with no schema at all, so `views.create`, `views.update` and `view-templates.create` had no typed flags and no local `--input` validation; schemas are now `$defs`-compacted instead of dropped, and the generated route map shrinks from 4.47 MB to 1.66 MB.

- [#2006](https://github.com/stella/stella/pull/2006) [`e8a7695`](https://github.com/stella/stella/commit/e8a76955b6b10e20fe42ff894f73851d2d3964a3) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Describe the remaining 237 capabilities, so every command the CLI generates now ships a `--help` brief written from its handler: what the operation does, the scope it acts in, when it skips or refuses, and the distinctions that separate it from its neighbours (list versus read-window, update versus upsert, the export formats' differing constraints).

- [#1930](https://github.com/stella/stella/pull/1930) [`b9441e7`](https://github.com/stella/stella/commit/b9441e796ccbabd1a371ca2d9b6ef793c9836546) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Describe the 31 destructive capabilities: what each one destroys, its scope, whether it can be undone, and when it skips or refuses. The prose reaches the generated command's `--help` brief and the shipped capability catalog.

- [#1920](https://github.com/stella/stella/pull/1920) [`fd9a1d1`](https://github.com/stella/stella/commit/fd9a1d19c1b809c2ab54b1158462ea1f5c7aec11) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Expose the document review endpoints (reference sources, topic proposal, reference comparison) in the generated capability catalog and route map.

- [#2058](https://github.com/stella/stella/pull/2058) [`d536ff4`](https://github.com/stella/stella/commit/d536ff41ac40f4cd75b52e1dd29fba88f97ddabc) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Expose bundled starter creation and recent Playbooks through the generated CLI capability surface.

- [#2043](https://github.com/stella/stella/pull/2043) [`df95bcf`](https://github.com/stella/stella/commit/df95bcf9b24b55a9b1f1002d75e08f6655a49117) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Describe document text processing with one implementation-neutral state in the generated MCP registry.

- [#1908](https://github.com/stella/stella/pull/1908) [`f7151cc`](https://github.com/stella/stella/commit/f7151cca6561a9687b4d985ee5e6980705ff71ef) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Carry the playbook concurrency tokens in the generated catalog and route map. `playbooks.approve` now requires `--expected-updated-at` (the `updatedAt` read with the definition) and refuses to snapshot a definition that changed since; `playbooks.update` accepts the same flag optionally and refuses a stale overwrite when it is given. Both commands return the definition's new `updatedAt` for the next call.

- [#1970](https://github.com/stella/stella/pull/1970) [`685369e`](https://github.com/stella/stella/commit/685369e49dec8b7f0779c8a6c61e61aa873bbf0c) Thanks [@jan-kubica](https://github.com/jan-kubica)! - The playbook run capability accepts a `projection` choice: materialize table columns as before, or record review findings only.

- [#1890](https://github.com/stella/stella/pull/1890) [`434b661`](https://github.com/stella/stella/commit/434b6610b1135f2a2c75d384982aa05c32ceae94) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Keep file-returning template capabilities describe-only in the generated CLI catalog.

## 0.5.0

### Minor Changes

- [#1149](https://github.com/stella/stella/pull/1149) [`9873ffb`](https://github.com/stella/stella/commit/9873ffb54fb18a874da90a456f0d7e84f3a761c6) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Add first-class capability metadata and routes for agent sandbox runs.

- [#1200](https://github.com/stella/stella/pull/1200) [`7e53091`](https://github.com/stella/stella/commit/7e53091060df479830961d7be7948f2bdef739c2) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Add legal-list capabilities to the CLI and expose nested entity-kind condition matching.

### Patch Changes

- [#746](https://github.com/stella/stella/pull/746) [`a325d07`](https://github.com/stella/stella/commit/a325d07276fa127a7296ed2dc3daeb53dd289fbb) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Expose AI memory capabilities in the generated command catalog.

- [#1782](https://github.com/stella/stella/pull/1782) [`891b685`](https://github.com/stella/stella/commit/891b6856715f07a91d1b7a7ef5251276c33ba795) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Negotiate API protocol revisions and capabilities instead of coupling compatibility to the CLI package version.

- [#1802](https://github.com/stella/stella/pull/1802) [`767b1f6`](https://github.com/stella/stella/commit/767b1f6ab46d42aad69c38a45a3a1be5d304ced6) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Hide deployment-disabled Legal Lists and governed workflow commands from the generated capability catalog.

- [#1535](https://github.com/stella/stella/pull/1535) [`e481b47`](https://github.com/stella/stella/commit/e481b477b9ea185d149a32c6cab7be0c2a557f0b) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Expose governed matter workflow commands through the CLI capability catalog.

- [#1834](https://github.com/stella/stella/pull/1834) [`e731ce9`](https://github.com/stella/stella/commit/e731ce9cdcf411e20508d2f8b08a0829a4dd7198) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Expose the time-entry summary capability in the generated CLI catalog.

- [#1839](https://github.com/stella/stella/pull/1839) [`3eaa322`](https://github.com/stella/stella/commit/3eaa322e8683cb04ba1d9252cbbad2626835060c) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Generate MCP paths, scopes, and error codes from the API-owned contract.

- [#1812](https://github.com/stella/stella/pull/1812) [`93304d8`](https://github.com/stella/stella/commit/93304d8a9e682336c1a30ef5bc4176d4d0323fc8) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Expose actionable document-processing states and retryable ARES failures through stella MCP clients.

- [#1833](https://github.com/stella/stella/pull/1833) [`6c52d14`](https://github.com/stella/stella/commit/6c52d14c82dfecc3a2d7317daa12f86aa9ddde62) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Include canonical resource names in case-law tool metadata.

- [#1847](https://github.com/stella/stella/pull/1847) [`6c68be3`](https://github.com/stella/stella/commit/6c68be3520868948fcd2426a89d6ce9d9e893fd4) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Refresh generated capability metadata.

## 0.4.3

### Patch Changes

- [#1777](https://github.com/stella/stella/pull/1777) [`55c409f`](https://github.com/stella/stella/commit/55c409f6c273e6e8cfdcfb2af4dd6e5ae5792df5) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Keep attached-file document uploads separate from the interactive MCP App picker.

## 0.4.2

### Patch Changes

- [#1765](https://github.com/stella/stella/pull/1765) [`3b33233`](https://github.com/stella/stella/commit/3b33233800a45b55258fa7b145d19befd4a8c91d) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Add the one-command document version upload workflow and run CLI MCP traffic through the official v2 client transport.

## 0.4.1

### Patch Changes

- [#1741](https://github.com/stella/stella/pull/1741) [`0f1eceb`](https://github.com/stella/stella/commit/0f1eceb55bc199fb79d58680aec793cb755854e3) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Expose stella product identity through the generated MCP resource registry.

## 0.4.0

### Minor Changes

- [#1585](https://github.com/stella/stella/pull/1585) [`57ca112`](https://github.com/stella/stella/commit/57ca112b14f390e433cb1c59193c00ec4a0a4e5f) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Accept and project the `title` tool annotation from fetched registries (string, capped at 64 characters); the committed registry snapshot now carries display titles for every tool.

### Patch Changes

- [#1554](https://github.com/stella/stella/pull/1554) [`693f394`](https://github.com/stella/stella/commit/693f394d9ab8294947dc0f2f50432839ad297ae4) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Describe manual OCR requests as queued for the next configured batch.

- [#1565](https://github.com/stella/stella/pull/1565) [`d5647b6`](https://github.com/stella/stella/commit/d5647b62b14c5771402a28183b80c01557504262) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Update CLI typed error handling for better-result 3 compatibility.

- [#1537](https://github.com/stella/stella/pull/1537) [`6dbe458`](https://github.com/stella/stella/commit/6dbe4589b86d6f5af385f510d7b91d782b52974e) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Bound property dependency inputs to the workspace property limit.

## 0.3.1

### Patch Changes

- [#1428](https://github.com/stella/stella/pull/1428) [`d0826dc`](https://github.com/stella/stella/commit/d0826dc95e9031c1761d8d628fd42a06fa8528e9) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Expose the chat message export capability in the generated catalog.

- [#1373](https://github.com/stella/stella/pull/1373) [`34d0934`](https://github.com/stella/stella/commit/34d09345259793b0837c0fec55b0e47c075ec408) Thanks [@Pallavikumarimdb](https://github.com/Pallavikumarimdb)! - Expose the clause export format selector in the generated capability catalog.

- [#1464](https://github.com/stella/stella/pull/1464) [`2f3ccb4`](https://github.com/stella/stella/commit/2f3ccb4e6e72705a54d05503a4e33b80c0103d09) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Expose the organization document-processing mode in the generated capability catalog.

- [#1512](https://github.com/stella/stella/pull/1512) [`2cba1a6`](https://github.com/stella/stella/commit/2cba1a6ddcaacb1c464f4d90af1cd89f63d5fbc3) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Keep generated CLI version metadata synchronized during automated releases.

- [#1450](https://github.com/stella/stella/pull/1450) [`a5c2783`](https://github.com/stella/stella/commit/a5c27833a87a334b5258c1c8d2f682ed3d4d708d) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Expose repository skill discovery and import through the generated capability catalog.

- [#1501](https://github.com/stella/stella/pull/1501) [`9b91c0c`](https://github.com/stella/stella/commit/9b91c0cf0203a6c56219f3f8ff7f17527c9127ae) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Add commands for saving a filled template as a new document or document version.

## 0.3.0

- Normalized capability action names and updated the CLI/API compatibility contract.
