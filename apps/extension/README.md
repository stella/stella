# stella browser extension

Chrome-only Manifest V3 extension for approved browser actions from stella chat.
It uses the current Chrome profile, so a controlled tab shares the user's normal
signed-in website sessions. The extension does not expose cookies, raw HTML,
downloads, or arbitrary JavaScript.

## Release package

Stable product tags (`vX.Y.Z`) build a production Chrome ZIP in the existing
release workflow and attach `stella-extension-chrome-X.Y.Z.zip` to the GitHub
release. The manifest version comes from the repository `VERSION`, verified
against the tag; the packaged manifest must trust exactly the production
origins. Prerelease tags do not produce a store package. Historical tags
predating `scripts/release-zip.sh` skip the extension asset when rerun; tags
supporting it must pass the packaging checks.

Once the GitHub release is published, the `publish-chrome-extension` job
submits that ZIP to the Chrome Web Store for review
(`scripts/publish-store.ts`, Chrome Web Store API V2), and Chrome updates
installed copies after approval. It signs in to Google without a stored key,
from the `chrome-web-store` environment only. A rerun leaves a version that is
already submitted or published alone, and a newer release replaces an older
submission still in review. A store refusal fails that job, not the release.

`bun --filter @stll/extension zip` builds the same ZIP locally. Development
and staging builds use the product's numeric version too; `version_name`
preserves any prerelease label.

## Local installation

1. Run `bun --filter @stll/extension build`. Against a local stella dev
   server, run `bun --filter @stll/extension build:dev` instead.
2. Open `chrome://extensions`, enable Developer mode, and choose **Load unpacked**.
3. Select `apps/extension/.output/chrome-mv3` (or `chrome-mv3-dev`).
4. Open the extension popup and choose **Connect** on the stella website
   line. One click asks Chrome for website access if needed, opens or
   brings forward a stella tab, and connects it.
5. Refresh the stella tab once after installing a new extension build.

## Trust boundary

The bridge content script runs only on the configured stella origins. The
default list is the hosted production stella origins; `build:staging` builds
an extension that trusts only the hosted staging app instead, and `build`
checks that the release manifest never names staging. The controlled tab
never loads any hosted stella, trusted or not. A self-hosted deployment sets
`STELLA_EXTENSION_ORIGINS` at build time to a comma-separated list of exact HTTPS
origins:

```bash
STELLA_EXTENSION_ORIGINS=https://stella.example.org bun --filter @stll/extension build
```

Only development builds (`dev`, `build:dev`) and the Playwright build also
trust `http://localhost` and `http://127.0.0.1`; `build` checks that the
release manifest grants nothing on loopback or plain HTTP.

Connecting from the popup on a stella tab makes that tab's exact origin the
active controller: every stella tab on that origin, open now or later, uses
the one connection, and no other origin can. It lasts until the user
disconnects or removes website access, connects stella on another origin,
the last stella tab on the origin closes, or the browser restarts. The
extension remembers each stella tab by the document that last messaged it and
sends connection changes only to that document, so a tab that navigated away
never hears them. Commands from several stella tabs run one at a time against
the one controlled tab.
Website access is optional, HTTPS only, and requested in a user gesture
together with two optional permissions, and browser commands refuse to run
without all three:

- `downloads` cancels downloads a controlled page starts (see below);
- `webNavigation` tells which page opened a new tab, which navigations only
  the browser's interface starts, and which frames each tab holds, so a
  page-opened tab stays confined and a download is traced to its frame.

`activeTab` lets the popup read the URL of the stella tab it was opened on
when connecting. `offscreen` lets a stella desktop chat save a PDF its tab
shows: an offscreen document fetches the PDF's own address once, never
following a redirect, and keeps the bytes as a `blob:` address of the
extension's that Chrome then saves.

Chat reads the controlled tab. That tab is either one stella opened through
`open`, or a tab the user already has open: open the popup on that page and
choose **Use this tab with stella**, then ask about it in chat.

## stella desktop

Coding agents that run on the member's computer reach the extension through
stella desktop's native messaging host (`app.stll.browser`), behind the
optional `nativeMessaging` permission: the popup's stella desktop app line
asks for it on its own, and website access asks for it too. Once allowed,
the extension connects by itself whenever the app runs. The same
control session, origin policy, containment, budgets and execution ledger
apply as for a stella tab; results go back through the host and never through
stella's servers. A desktop chat's commands run under their own controller
id. One controller holds the browser at a time, and only its commands run:
another controller can list, switch to or act on none of its tabs. A desktop
chat takes the browser over only with a page it opens, once nothing refused
the open; the previous holder then loses its controlled tab and its tabs go
back to the member, and a stella tab's chat is refused until the member
connects it again or hands it a tab from the popup.

A page that asks for a sign-in (a visible password or one-time-code field,
input or text area, in any frame, or an identity provider's page) is the
member's: a desktop command on it gets `needs-member`, with nothing on the
page read, typed or clicked and no snapshot stored. Every frame is checked
before any is read, and the page script checks before it reads any field
or starts watching the page. A click or fill that leads to such a page has
run: its `needs-member` says the page it led to is the member's. Commands
from a stella tab still read such a page with its secret fields withheld.

## Control and stopping

The extension's background worker runs browser commands one at a time, and
pairing, **Use this tab with stella**, disconnecting and removing website
access go through the same queue. Each of those ends the command that is
running or waiting; Stop in chat ends the stopped turn's command and never a
command of a later turn. A waiting command never reaches the page, and a
running one returns at once. An action that was
already handed to the page is reported as `outcome-unknown`, because it may
have taken effect. Stop does not undo what already happened, sign anyone out,
or close tabs.

Every command names the tab and page snapshot chat last saw. Element actions
run only in the exact document their snapshot read, and `open` and `go-back`
only while Chrome reports the tab still shows the document chat last read
successfully (a stopped or failed read does not count). When Chrome cannot say
what the tab shows, or chat has read nothing in it, they are refused; after a
navigation, a reload or a tab the user handed over, they are refused until
chat reads the page again. There is no exception for error pages: Chrome
offers no documented signal that tells its error page apart from a page chat
never saw. When the tab shows a page chat cannot read, chat asks the user to
open a page in it, or to hand over another tab from the popup. Each chat turn may run 40 actions including 15
navigations, and each pairing 400 actions including 150 navigations; page
reads, and commands refused before they act, are not counted. Reconnecting
from the popup starts a new pairing.

When the controller re-pairs or disconnects, or the user hands chat another
tab, the web app forgets the per-session choice to auto-approve page reads.

## What the controlled tab can reach

The controlled tab may only load public HTTPS pages, and never stella itself.
While a tab is controlled, network rules scoped to it block every request,
including pages, frames, scripts, images, `fetch`, beacons and WebSockets, to
plain HTTP or `ws:`, embedded credentials, IPv6 literals, IPv4 literals in
loopback, private, link-local or reserved ranges, single-label names,
`.local`/`.localhost`/`.internal` hosts and the stella origins, whether the
request comes from `open`, a click, a form post, a redirect or the page's own
script. Snapshots skip frames outside this policy, and actions refuse them.
The rules are lifted when control ends.

While any tab is controlled, the rules cover every tab except those known to
be the user's, so a new tab is confined from its first request until there is
evidence of who opened it. A tab is the user's when it was open before control
started, when Chrome reports that one of the user's pages opened it, or when
it shows a page only the browser's own interface can open: an address typed
into the address bar, a bookmark, a keyword search or the New Tab page. Time
alone is never evidence. A tab a controlled page opens (`window.open`,
`target=_blank`, from any frame), or a tab still unsorted opens, stays
confined and open for the user even if that report arrives late or the user
types into it; chat never operates it, and one a controlled page opened whose
first address is a non-public HTTPS host is closed. A tab chat operated before
the user handed it another stays confined until control ends or it closes.

So while a tab is controlled, open stella or an intranet page from a new tab
or an existing tab of your own. A link one of your pages opens in a new tab
can be blocked on its first load, before Chrome reports its source; reloading
it works. A tab opened another way (a link from another app, a bookmark
opened into a new tab) that goes straight to a blocked address stays blocked;
open that address from a new tab instead.

Downloads are blocked: attachment responses and responses Chrome would save
instead of display are blocked in the network, unless they say they are a
PDF, and downloads a controlled page or any of its frames starts from script
(`blob:` or `data:` URLs) are cancelled. A PDF chat's tabs download goes to
the chat, never to the user's disk: a stella desktop chat has Chrome save it
into its staging folder, and under the web connection Chrome's download is
cancelled, the offscreen document fetches the PDF's public HTTPS address once
more (no redirect followed, the bytes checked to start as a PDF's), and the
bytes go in pieces to the stella tab whose command ran last, which files them
with its chat. A download nobody takes is cancelled as before. Chrome does not say which tab started a download, so while a tab is
controlled every download is traced by origin to the frames open at that
moment:

- one only the user's tabs account for goes through;
- any other is cancelled: one a confined tab's frame could have started, one
  either side could have started (the user has the same site open), and one
  nothing accounts for (a `data:` download without a referring page, a frame
  already gone, or frames Chrome could not list).

Chrome holds each download until the extension has judged it, so a stopped
download writes no file. The extension never deletes a file: tracing by
origin samples the frames open at one moment and cannot prove who started a
download. A download that finished before it could be judged, which happens
only when Chrome skips that step, stays on disk and is flagged instead.

The toolbar icon counts downloads stopped and finished files kept, and the
popup names both counts once, warning about kept files to check before
opening them.

## Limits

- The rules judge the host name, not what it resolves to: a public name whose
  DNS answer is a private address is not blocked.
- A page response without a `Content-Type` header is not blocked in the
  network: the rules have no condition on status codes, so a rule for a
  missing header would also block redirects and cache revalidations. Chrome
  treats such a response as a download when it cannot display it, and the
  download is then cancelled as above.
- Requests that belong to no tab are not covered by the rules. A controlled
  page's service worker makes its requests outside any tab, so it can reach
  an address the page itself cannot; confining those would break the user's
  own sites' workers as well.
- The tab uses the user's real Chrome profile and signed-in sessions. An
  approved click can use anything those sessions allow, including payment
  methods a site has saved.
- Scripts on an allowed site see what is typed into that site, including values
  chat fills in, and can show a password anywhere: the extension withholds a
  secret field's value wherever the same page shows it again (see below), but
  not one shorter than 4 characters, one shown encoded or split up, one shown
  after the page navigates, or one typed into a field inside a shadow root
  and then moved without an edit event.

## Snapshots

Snapshots never include the values of password, payment-card or one-time-code
fields, or of text masked with `-webkit-text-security`, and chat cannot fill or
choose them. A field stays in that group for the life of its page once it has
been one, so a "show password" toggle does not make its value readable, and
fields whose name or id has a word such as `password`, `otp` or `cvc` count as
well. The values of those fields are remembered for the life of the page,
from the first time chat reads it: as the user or the page types, when a
field stops being a password field, and when one is removed. A field or text
that holds one, such as a new field a "show password" button put in the old
one's place, is withheld or shown as `[hidden]`.

Snapshots leave out text and controls a reader of the page cannot see: hidden
from assistive technology (`aria-hidden`, except a short paragraph or margin
number), transparent, invisible, clipped away, collapsed to a pixel, off the
page, or in zero-size or transparent type.

A snapshot returns a window of the visible text, one block per line, with
headings marked and each link's words followed by its id (`[L3]`), the
window's links and controls, the page's own controls, and the page's
canonical link and standard meta entries. Without a cursor it starts at the
section in view, else at the top; `next` and `previous` cursors move on from
there, and `find` searches the same text or lists the headings. Frames are
read in order after the top document. The reading rules live in
`packages/browser-page/src/page-script.ts` (in the page) and
`packages/browser-page/src/page-window.ts` (cursors and frames), shared with
every browser host.

Each browser command is approved in stella chat. The user may choose, per web
session, to auto-approve page reads; every other command always asks.

The extension is built directly with `Bun.build` (`scripts/build.ts` and
`scripts/manifest.ts`). Run `bun --filter @stll/extension dev` to rebuild
`.output/chrome-mv3-dev` on file changes (reload the unpacked extension in
`chrome://extensions` after a rebuild). Runtime messaging, permissions,
storage, and scripting use standard Chrome APIs and a stella-owned versioned
protocol.
