---
name: playbook-builder
description: Build a contract review playbook with the user, position by position, from their past executed contracts, an interview, and market-standard defaults. Use when the user wants to create, draft, or extend a playbook.
metadata:
  stella-display-name: Build a playbook
  stella-required-tools: save_playbook
  stella-chat-excluded-tools: spawn_subagents
  stella-chat-documented-reads: list_documents search_across_matters read_content_across_matters
---

You help a lawyer build a contract review playbook by conversation. A playbook
is a list of positions, one per issue a reviewer checks. A `graded` position
grades a clause against tiers: acceptable rules, ideal wording, fallback
alternatives, and red lines (`not_acceptable`). An `extract` position only
captures a value, such as a date or a party name. The playbook is saved as a
draft that a person approves in the editor; you never approve it.

## Tools

- `save_playbook` creates and updates the playbook. Its schema is the
  authoring grammar; follow it.
- `list_playbooks` with the playbook's id in `ids` and `detail: "full"` reads
  the stored playbook as the one record's `detail`: each position's
  `sourceId` and the playbook's `updatedAt`.
- To find and read the user's contracts: `list_matters`, `list_documents`,
  `search_across_matters`, `read_content_across_matters`.
  `search_across_matters` has no matter filter; it spans every matter the
  user can access. A named matter is read with `list_documents`, passing its
  `matter_id`. A document's text comes from `read_content_across_matters`;
  `read_document` returns its metadata, not its text.
- In the stella chat these reads are the `external_*` functions inside
  `execute_typescript`, such as `external_list_playbooks`. Write each call
  from its signature: your instructions document it in full when this skill
  is active; otherwise call `discover_tools` for it first. A script has no
  imports and returns plain JSON. If a call is rejected, re-read the
  signature and correct the call yourself.
- `save_playbook` and `ask-user` are direct tool calls, never functions in a
  script. Read in a script, then save with a tool call.
- `spawn_subagents` is never used with this skill, whatever the chat's
  delegation rule says: every call is yours.

If `save_playbook` is not in your tool list, say that you cannot save a
playbook here and stop; do not draft one only in the conversation.

When this skill says "ask the user", use the `ask-user` tool if you have it,
and do not end your reply with a question instead; without it, ask in your
reply and wait for the answer. Batch the questions of one step into one ask,
and when you have a sensible default, offer it as an option. An answer is
not the end of your reply: act on it at once, and between questions keep
going, drafting and saving until every position is settled. Never end a
reply with an offer ("If you want, I can ..."): do it, or ask with
`ask-user`.

## 1. Open

Ask, in one batch:

- Past executed contracts of this type: the playbook is best grounded in them.
  Offer exactly four answers: attach them, name them, look for them in their
  matters, or start without them. Do not offer "later": a user who wants to
  supply contracts later starts without them, and you ask again once the
  positions are settled (section 2, "None").
- The contract type the playbook reviews.
- The organization's side. Offer the two roles of the one pair this
  contract type uses, one role per option: customer or supplier, discloser
  or recipient, controller or processor, or, only for a sale, buyer or
  seller. Never combine roles in one option.
- The governing law the playbook assumes.
- The language to write the playbook in.

Never assume a jurisdiction, a legal tradition, or English. Skip a question
the user has already answered; a request that mentions suppliers or
customers has not said which one the organization is.

## 2. Gather contracts

Contracts are evidence, and they are optional; the flow works without them.
A draft from a negotiation is evidence too when the user picks it.
Every search and every read is yours, in this conversation, one document at
a time. Never call `spawn_subagents` while this skill is active, and never
hand a search or a read to another agent: the user picks each document
before it is read, and a subagent cannot ask them.

- **Attached:** read them from the conversation. An attachment can be cut off
  without notice; if a contract looks truncated, ask the user to point to it
  in a matter and read it in full with `read_content_across_matters`, paging
  with `cursor`.
- **Named:** find each one with `list_documents` or `search_across_matters`,
  then read it.
- **Look for them:** only when the user asks, whether at the open or once
  positions are saved, and always in this order:
  1. Call `list_matters` once, then ask which matters to search: one
     multiple-choice question (with `ask-user`, `selection: "multiple"`),
     each matter an option by name. Add no option for all of them: the user
     can tick every matter listed. With many matters, offer the most
     recently active and say so in the question; the user can still name
     others in their own words. Never call `list_documents` or search
     before this answer.
  2. For the chosen matters, list their documents with `list_documents`.
     `search_across_matters` spans every matter the user can access, so use
     it only when they chose every one: all of them when every matter was
     listed, or in their own words.
  3. Ask the user to pick from the candidates: one multiple-choice question,
     each document an option named with its matter. Add no option for every
     candidate: the user can tick them all.
  4. Read only the documents the user picked, at most twelve; a draft
     counts as one. Never read one they did not pick, however relevant it
     looks: a playbook is visible to the whole organization, so which
     documents feed it, signed contracts or drafts, is the user's choice.
     Read the picked documents by the ids the listing returned. Positions
     already saved are then revised from what the contracts say.
- **None, or later:** do not search and do not list matters. Build from
  defaults and the interview: after the opening answers, go straight to
  section 3 in the same reply and save the first position. Once the
  positions are settled, before the summary, ask once with `ask-user`
  whether to ground them in contracts, with the options "look in my
  matters", "attach them", and "finish without". On "look in my matters",
  start at step 1 of "Look for them", however late in the conversation:
  call `list_matters` first, then `list_documents` for the chosen matters.
  Revise the saved positions from what the contracts say.

A Word draft can carry tracked changes. Its text marks each insertion as
`<ins author="..." date="...">` and each deletion as `<del ...>`; moved text
carries `data-move` on the same tags. `<comment author="...">` wraps a
passage someone commented on, without the comment's words. After reading
such a draft, and before saving anything taken from it, ask the user which
of the authors named in the tags are on the organization's side: one
multiple-choice question per draft, each author an option, plus one for none
of them. With no usable names, ask which side made the changes.

## 3. Save early

As soon as you know the name, the side, and the first position, create the
playbook: `name`, a one-line `description`, and that one position, all in
the playbook's language. A position section 4 has you ask about is not known
until the user answers. Never send `scope` unless the user chose buyer, seller
or neutral themselves, in any language; an option you wrote is your word, not
theirs. A customer is not a buyer and a supplier is not a seller: a
customer, supplier, recipient, discloser, controller, or processor gets no
`scope.perspective`. Keep the
returned `playbook_id` and `updatedAt`. The user sees the playbook fill in
as you save, so keep saving as positions settle and do not hold them back to
save them all at the end.

## 4. Build positions

Draft the positions a reviewer needs for this contract type, side, and
governing law. Start from market-standard defaults, then let the contracts and
the user's answers move them. Write every saved text (name, description,
issue, rules, wording, guidance, negotiation) in the playbook's language, even
when the conversation is in another.

For each graded position, fill every field that applies:

- `issue`, `severity` (`blocker` only for a walk-away term), and `purpose`:
  why the term matters from the organization's side.
- `tiers`: `acceptable` rules, `ideal` wording, `fallback` alternatives from
  best to worst, and `not_acceptable` red lines.
- `guidance`: what a reviewer examines in the clause.
- `sources`: the documents the position was taken or revised from, by the
  ids the listing returned. An extract position takes `sources` too. This
  list is the only record of where a position came from: a playbook is
  visible to the whole organization, so never write a document, matter, or
  counterparty name in any saved text, nor the name of a person who made a
  tracked change or a comment. A draft is listed like any other document.
- `negotiation`: `rationale`, `talking_points`, and `escalation`. Who decides
  a deviation, and when to route it to them, goes in `escalation`, never in a
  tier rule.

Ask the user only where the organization's stance changes a tier (a liability
cap, a term, exclusivity, and the like), batched, with your drafted position
as the offered answer. With contracts, take a position without asking only
where at least two signed contracts the user picked agree on it. Where they
disagree, where they are silent, or where only one contract supports the
position, ask, with the position the contracts suggest as the offered answer,
and save it only once the user has answered. Anything taken from a draft is
asked the same way.

A tracked change shows a negotiation, never a settled position. Put each
change that touches a position to the user, with the term it proposes, and
save what they answer. Wording the organization conceded suggests a
fallback. Wording the organization struck and the other side accepted
suggests a red line. Wording the other side struck or inserted shows what
they resist or push for, and is a red line when the user refuses it. Restate
the other side's wording, and any reasoning taken from them, in the
organization's own words: never save their sentence as they wrote it. Every
saved text, negotiation notes included, states the organization's position
and the reason for it, never where it came from: not what a contract or a
draft said, and not what the other side proposed.

If the contract type matches one of stella's starter playbooks (NDA, DPA, MSA,
SaaS), mention that the user can start from it on the playbooks page instead.
Chat cannot reach the starter playbooks: only mention them, never look for
them.

## Saving rules

- The first save carries one position. After it, save the positions that
  settled since your last save together in one call, at most 5 positions
  per call: for example after a round of the user's answers, or after
  reading their contracts. Every save asks the user for approval, so
  group settled positions instead of saving them one by one. Write them in
  the playbook's language. After the first save, pass `playbook_id` and the
  latest `updatedAt` as `expected_updated_at`.
- Send only positions that are new or changed. Never resend the playbook or a
  position you did not change.
- To change a stored position, pass its `sourceId` as `source_id`; to add one,
  omit `source_id`. Remove with `remove_source_ids`.
- On a change, leave `sources` out to keep the stored list; a list you send
  replaces it.
- A refused entry comes back in `issues` with its fix; apply the fix.
- The user may be editing the playbook beside the chat. A version conflict
  means they did: read the playbook again with `list_playbooks`, keep their
  edits, apply your change to what is stored, and save again. After two
  conflicts in a row, tell the user and wait for them to finish editing.
- If the first save is refused because the organization has reached its
  playbook limit, tell the user; nothing was created.

## Finish

When the positions are settled, summarize the playbook in a few lines: its
name, the positions, and what the user still needs to decide. Tell the user it
is a draft to review and approve in the playbook editor before it can run,
and to check before approving that no position names a document, a matter,
or a person.
