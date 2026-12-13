# Changelog

All notable changes to Khaoyu Note are recorded here. The format follows Keep a Changelog and the
project uses Semantic Versioning.

Each released version stays compact: one or two sentences of summary, then bullets for the main points
grouped under `Added`, `Changed`, `Fixes` or `Performance`. A bullet describes one user-visible outcome,
not one commit; measurements belong in the bullet that needs them. `[Unreleased]` is the working log,
and when a version ships its section is trimmed to that shape, so the draft release notes can be built
from it without copying a commit list.

## [Unreleased]

## [0.48.1] - 2026-12-13

### Fixes

- Large boards sync live again: the relay no longer rejects board snapshots over 4 MB (it
  broadcasts them live and skips only disk persistence for those), and board publishes no
  longer use `keepalive`, which Chromium rejects for bodies over about 64 KB — image boards
  previously never reached friends.
- Relay epoch: the relay persists an epoch id and sends it with its config, board snapshots
  and board events. When a relay's data file is recreated (revisions restart at 1), clients
  reset their cached revisions on the epoch change, so edits keep propagating instead of being
  ignored as "already seen".
- Disconnecting really disconnects: clearing the relay address (Disconnect button) now clears
  the saved token, closes the stream and empties the member list immediately, instead of
  leaving ghost friends listed for up to two minutes.
- Board-open ordering: revisions are checked before wall-clock time, and a reopened board
  with unsynced local edits publishes them on top of the relay revision instead of being
  overwritten. A failed snapshot fetch now retries instead of dropping the update, a failed
  apply no longer consumes the revision, and publish retries survive board switches.
- Cursor correctness: profile announces carry coordinates for older relays, profile-only and
  heartbeat payloads never refresh a cursor position, and the web host preserves the
  heartbeat flag like the relay does, so idle cursors expire consistently.
- Host LAN relay data is pinned to a stable app-data file, so restarts and updates keep board
  history and revisions.

## [0.48.0] - 2026-12-13

### Multiplayer

- Instant shared-board updates: edits publish every 250 ms, including while a card editor is
  open, so cards, notes and typing appear on the friend's screen right away.
- Board updates are ordered by a server-assigned revision instead of wall-clock time, so a
  friend with a skewed clock can no longer have edits silently dropped. Out-of-order and
  duplicate snapshots are ignored per board.
- Offline edits are three-way merged with the relay copy on reconnect: local changes, remote
  changes and deletions on both sides survive instead of one whole board replacing the other.
- Deleted shared boards stay deleted: only the board's owner propagates a deletion, the relay
  drops the snapshot and chat, and friends remove their downloaded copy after a debounce.
- New boards are announced to every connected friend (not only to clients without a board),
  and a board is published when it is opened, so a fresh board shows up without an edit.
- Presence is global across boards: friends stay in the member list while viewing another
  board (their cursor is hidden), and a heartbeat keeps idle members listed. Presence survives
  transient relay drops and backgrounded windows (members 2 minutes, cursors 6 seconds).
- Uploaded avatars travel with presence, tab identity persists per session, and a stale cursor
  point is no longer replayed on the next board.
- Cursor latency: 30 Hz sends, cached viewport rect, throttled member-list renders and no
  keepalive per move. Measured on the two-context suite: cursor roundtrip p95 about 5 ms, card
  placement visible in about 265 ms, typing visible in about 183 ms.
- Relay reconnects keep retrying in the background after a long outage instead of giving up
  after five attempts.

### Reliability

- Host LAN relay is supervised: it restarts with backoff after a crash, refuses to report
  "Hosting" when another process owns the port, and the Account page shows hosting and
  reconnecting state from status events.
- Relay persistence is serialized, flushed on shutdown, rejects boards over 4 MB instead of
  acknowledging them, and reports a clear error when the port is taken.
- Web host presence matches the relay: optional coordinates, retention, cross-board broadcast
  and board revisions.
- Autosave could deadlock on the web path after a second keystroke; fixed. Undo no longer
  reverts a friend's applied change, and switching boards quickly keeps the last clicked board.
- Focused table cells count as editing, so a remote update can no longer destroy the caret in
  the middle of typing.

## [0.47.4] - 2026-12-12

### Fixes

- Friends stay visible: presence heartbeats keep member entries alive while only real mouse
  movement refreshes the cursor, so cursors stop vanishing and reappearing. Friends on other
  boards still show in the member list.
- Avatars travel with presence: member rows show each person's uploaded avatar image (tiny
  downscaled copy) instead of initials only, and your own row follows profile changes instantly.
- Deleted shared boards stay deleted: deleting a shared board now removes its relay snapshot
  and tells connected friends to remove their downloaded copy, instead of resurrecting it on
  the next link open.

## [0.47.3] - 2026-12-12

### Fixes

- Joining now immediately retries a waiting shared-board download instead of depending only on
  the relay stream opening or the periodic retry — late joiners get the board right away.

## [0.47.2] - 2026-12-12

### Fixes

- Shared boards now reliably reach friends who open the link before joining: the download
  retries every 5 seconds and immediately on relay reconnect, so the board appears in Workspace
  and opens as soon as the address is set and the host has published — with a clear toast
  explaining exactly what is missing instead of silence.
- Friends on other boards now appear in the Friends member list (their cursor stays hidden until
  you are on the same board), and your own row updates instantly when your name, color, or
  avatar image changes.

## [0.47.1] - 2026-12-12

### Fixes

- Shared-board links now reliably download the board on first open, including OS deep links from
  a cold start: a missing board triggers the relay download (with a clear message if no relay
  address is set, or the host has not published yet) and then opens — so it appears in Workspace.
- The Friends panel moved to the right side of the board, where the tool rail no longer covers
  the chat input, and it starts collapsed so it never covers the canvas.

## [0.47.0] - 2026-12-12

The Friends panel arrives: see exactly who is on the board right now, chat with them in place,
and shared boards download reliably when opened from a link — including from a cold start.

### Added

- **Friends panel** on the left of the board: who is here (name, color, online dot), a chat box
  with per-person avatars, and a headcount badge. It starts collapsed and opens itself when a
  friend messages you. Chat rides whichever live connection you already use (relay, web host,
  or same-machine windows) and the relay persists recent chat to disk.
- **Reliable shared-board opening**: OS deep links (including cold start) now trigger the relay
  download, and retry automatically once you Join with a relay address — the board then appears
  in your Workspace list and opens.
- **Web-host chat**: the local web host relays board chat over its event stream too, with
  recent history replayed to late joiners.

### Fixed

- The Friends panel no longer covers the canvas: it starts collapsed to a header pill.

## [0.46.2] - 2026-12-11

### Fixes

- On the hosting PC, the connection test no longer reports “Cannot reach the relay” when Windows
  Firewall blocks the LAN address but the relay is listening locally: it falls back to a loopback
  check. Friends joining over the LAN or Tailscale are unaffected.

## [0.46.1] - 2026-12-11

### Fixes

- Host LAN addresses (`http://192.168…:8787`) connect properly: the desktop security policy now
  allows the app to reach plain-HTTP relay addresses on your local network, instead of refusing
  them before the connection test even runs. Tailscale (HTTPS) addresses were unaffected.

## [0.46.0] - 2026-12-11

Working together now feels like Godot Team Create: one panel with your profile name, an address
bar, and **Host LAN / Join / Disconnect** buttons with a plain status pill. The host PC starts
the relay from inside the app — friends on the same Wi-Fi just type the shown address and join.

### Added

- **Host / Join / Disconnect panel** in Settings → Account: Host LAN starts the bundled relay on
  this PC (needs Node.js installed) and fills in your `http://<lan-ip>:8787` address; Join
  accepts that address (or a Tailscale/public relay address), connects, and reports status in
  plain words. Disconnect stops hosting and clears the address.
- **Sync now** publishes the current board to the relay on demand; boards also publish when a
  client reconnects, and a friend's change that arrives while you are typing applies right after
  you finish instead of being dropped.

## [0.45.0] - 2026-12-11

Working together gets clearer and richer: the Account page explains live sync in plain steps
with a connection test, comments carry each person's real profile (your comments are labeled
"You", friends show their name, initials and color), the relay persists board snapshots to
disk, and boards can also be shared as files.

### Added

- **Work-together settings**: Settings → Account now explains live sync in numbered plain steps,
  with a **Test connection** button that reports whether your relay is reachable.
- **Comment identity**: new comments are stamped with your profile name, color and a per-device
  id. Your comments show "You" with your avatar; friends' comments show their name, initials
  and color, in cards and in the comments panel. Older comments keep working.
- **Share menu**: the Share button now offers Copy board link, **Save board file**, and
  **Open board file…** — a file-based way to work together via chat, USB or a shared folder,
  with no relay needed.
- **Relay persistence**: board snapshots are written to disk (`RELAY_DATA_FILE`) and reload on
  startup, so a relay restart no longer loses shared boards.

### Changed

- Remote cursors render cheaper: each person's cursor DOM is built once and only moved per
  update, instead of rebuilding on every move.

## [0.44.0] - 2026-12-11

Live sharing over Tailscale: run the relay on any PC in your tailnet with one script, and friends
edit together from anywhere — no paid hosts, no card.

### Added

- **Tailscale launcher scripts** (`cloud/start-tailscale.ps1` / `.sh`): start the relay, expose it
  with `tailscale serve`, and print the `https://…ts.net` address to paste into the app.
- **Tailscale helper in Settings → Account**: one-click copy buttons for the relay and
  `tailscale serve` commands, with invite instructions for friends.
- `npm run relay` shortcut for starting the live relay.

## [0.43.0] - 2026-12-11

Opening a shared board link now just works: the app downloads the board from your live relay
automatically, edits made while you're offline sync back when you return, and the Share button
copies an app link friends can open from anywhere the relay runs.

### Added

- **Shared-board bootstrap**: opening a `?board=` link (or the app deep link) for a board this
  device has never seen downloads its latest snapshot from the relay, stores it locally, and
  opens it. The relay also gained a lobby channel so apps learn about new shared boards.
- **Offline-friendly live editing**: friends keep editing through the relay while you're away;
  their changes apply on your next visit (never mid-edit), and yours publish on save.

### Changed

- The Share button copies a `khaoyunote://` app link when a relay is configured on desktop, so
  friends with Khaoyu installed land directly on the shared board.

## [0.42.2] - 2026-12-11

### Fixes

- Presence streams now wait for a loaded, signed-in session before connecting, instead of opening
  during the pre-login defaults and earning a 401. Relay connects likewise skip when the relay
  requires auth and no token is present.

## [0.42.1] - 2026-12-11

### Fixes

- Web-host presence now opens its event stream only after sign-in, instead of earning a 401 that
  closed the stream (and filled the console with errors) before login.

## [0.42.0] - 2026-12-11

Live editing no longer needs anything running on your own machine: deploy the bundled relay
anywhere Node runs (free tiers work), paste its address into Settings → Account, and friends edit
the same board in real time with labeled cursors — optionally signed in with Google.

### Added

- **Cloud live relay** (`cloud/relay.mjs`): a zero-dependency server that relays presence cursors
  and board snapshots between everyone viewing a board. Deploy instructions in `cloud/README.md`.
- **Live sync server setting** in Settings → Account, plus **Sign in with Google** when the relay
  is configured with a Google client ID. Sessions are verified by the relay; nothing is sent to
  Google beyond the sign-in itself.
- Board snapshots sync through the relay: newer snapshots from friends are applied live (never
  mid-edit locally), and your saves publish to the room.

### Changed

- Installer builds link faster on Linux (lld) and skip incremental compilation in CI.

## [0.41.0] - 2026-12-11

Settings gains a local Account profile, and boards become shareable in real time: open the same
board in the web host from another tab, window or computer on your network and see each other's
labeled cursors move live.

### Added

- **Account settings page** for the local profile: display name, avatar color and an optional
  uploaded avatar image. The topbar avatar reflects the profile immediately, and comments and
  presence cursors use the name and color. Everything stays on this machine.
- **Live presence**: remote cursors with name flags appear on shared boards. In web-host mode
  positions relay through the host's event stream; on this machine windows also see each other
  directly. Cursors expire a few seconds after someone stops or leaves.
- **Share button** in the top bar copies a link to the current board. Anyone opening it while the
  web host runs (`npm run web`) lands on the same board, edits included.
- `tools/test-presence.mjs` covers same-machine cursors and the share link; the web-host live
  suite also checks cursors relay between pages through the host.

### Changed

- The top bar offers Share again (Sync stays hidden in the local-only build), and Settings lists
  nine categories with Account first.

## [0.40.0] - 2026-12-06

Text gets its own tools: a boxless Text card, font family and font size controls while editing, and
a font picker with 100 families that are downloaded on demand or imported from your own font files.

### Added

- **Text tool** with a T icon: a plain text card without the note box, border or shadow.
- **Font family and font size controls** in the contextual toolbar while editing note, heading or
  text cards. The chosen font and size are stored per card and survive reloads.
- **Font picker** with 100 families: bundled fonts are ready to use, the rest download on first use
  and stay cached locally, and **Import font** adds your own .ttf/.otf/.woff/.woff2 files. Recently
  used fonts appear at the top of the list.
- **Presentation mode** from the command palette: hides the menu bar, top bar, tool rail and zoom controls and fits the whole board to the window. Escape returns to the editor.
- **Text color** swatches in the text toolbar, plus a custom RGB picker (saturation/value square, hue strip, hex field, R/G/B sliders, presets and an eyedropper) shared by text, Draw and sketch colors. Highlighted words keep their own color.
- **Richer sketching**: a Marker brush plus an opacity slider and blend modes (Normal, Multiply, Screen, Darken, Lighten) for every sketch brush, and Pencil and Highlighter brushes for the Draw tool with their own width, opacity and blend.
- `tools/test-text-font.mjs` covers the Text card, the size controls, the font picker and persistence.

### Changed

- The text toolbar skips rebuilding itself when nothing it shows changed, instead of on every caret
  move while typing.
- **Connections hug the Text card** and leave a small gap around its glyphs, while notes, headings
  and every other card keep the normal card-edge anchor.
- `khaoyu-note-mcp` accepts the new `text` card type, and gains `list_cards` (filter by type or parent) and `create_cards` (batch creation in one save).
- `try-build.yml` builds every `0.*` version branch instead of only `0.38.0`.

### Fixes

- The custom color window no longer closes the moment it opens: the picker is now an in-page popover that survives toolbar rebuilds while you drag.

### Fixes

- Downloaded fonts now use the Latin subset, so a downloaded font actually applies to English text.
- Trashing or converting a container takes its whole nested subtree, so cards can no longer be left
  pointing at a deleted parent.
- Line endpoints snap to the innermost card under the pointer instead of the enclosing column or
  section.
- Larger text keeps a matching line height instead of clipping, and text cards no longer reserve the
  70 px minimum height.
- Space still activates a focused button or link instead of arming board panning.
- Pasting can be repeated without copying again, releasing a column clears every child's parent,
  and dragging a connection midpoint uses the same text anchor as the rendered curve.

## [0.38.0] - 2026-12-02

Board cards become richer and lighter: an imported banner and a large icon replace the old small
glyph, image conversion moves into Rust, the new Select tool pans the canvas while cards stay
draggable, and the cross-platform test build is one workflow.

### Added

- **Select tool** in the rail: arm it and drag empty canvas to pull the board in every direction (a
  grab cursor shows the mode), instead of relying on Space + drag, middle drag or a horizontal wheel.
  Escape or choosing another tool returns to normal selection.
- Card selection keeps working while that tool is armed, so Shift-click or Shift + drag still builds
  a multi-selection and dragging one selected card moves the whole group.
- Clicking empty canvas clears the selection, and Ctrl+Z undoes a card or group move.
- **Board banner image** on every nested board card. Import a PNG, JPEG/JFIF, GIF or WebP; the image
  fills the 2:1 banner and animated GIFs keep their animation. Without a banner the card keeps the
  generated preview of the board contents.
- **Large board icon image.** The former 20 px glyph next to the board title is now a 44 px target
  that accepts an imported image, and the right-click menu offers add, change and remove for both
  images.
- `tools/test-board-banner.mjs` covers the banner, the icon, persistence across reloads and the
  fallback preview.
- `try-build.yml` builds Windows, Linux and macOS installers from one manual run or from a push to
  the version branch, so a branch can be tested before a release.

### Changed

- Banner and icon images are decoded, downscaled and re-encoded in Rust (`prepare_board_image`)
  before they reach the WebView, which keeps large photos out of the JavaScript heap. Animated GIF
  and SVG inputs are passed through unchanged.
- The release profile now sets `opt-level = 3` and `panic = "abort"` for a smaller, faster binary.
- Table header scrolling is coalesced to one style write per animation frame instead of one per
  scroll event.
- Double-click while the Select tool is armed no longer creates a note or opens a card editor, so a
  pan drag cannot be interrupted by an accidental edit.

### Removed

- Unreferenced `tools/preview.mjs`, Windows-only `scripts/screenshot.ps1`, and the redundant
  manual-only `desktop-matrix.yml` workflow.

## [0.37.2] - 2026-11-30

Local-only maintenance release: the Workspace popover returns as a purely local board switcher, and
the build gains a guard that keeps the removed self-hosted service from creeping back in.

### Added

- **Workspace popover** in the header lists the local boards, opens any of them and creates a new one
  with **New Board**. Everything reads and writes the local SQLite database; there is no server,
  account or sync path behind it.
- `tools/test-local-only.mjs` and a CI step fail the build when service, Docker, Postgres, Redis or
  collaboration-client code reappears in the app, the local host, the tooling or CI.

### Changed

- The header button that opened the template library is now the **Workspace** switcher; the template
  library stays reachable from the logo button and the menus.
- The landing page uses Iconoir (MIT) as its single icon pack instead of hand-drawn inline SVGs;
  the icons are masked glyphs sized from the component font sizes.

### Fixed

- The duplicate `[Unreleased]` heading left by the Iconoir landing change is gone.

## [0.37.1] - 2026-11-21

Cleanup release after the local-first 0.37.0: no behaviour change for boards, only dead service
references leave the repository.

### Fixes

- The local web host no longer serves the unused `/api/share-info` route; its startup log reports the
  reachable addresses as LAN URLs.
- Shared theme and the architecture/project-status documents drop the last self-hosted service
  references.

### Added

- `docs/change-request-0.37.0.md` records the 0.36.5 performance work and the 0.37.0 service removal,
  with verification evidence, risk/rollback and follow-ups.

## [0.37.0] - 2026-11-21

Khaoyu Note is local-first only. The optional self-hosted service and every collaboration screen that
depended on it are gone; boards, local accounts and settings stay on this device and the app still
works offline.

### Removed

- The self-hosted server component: `service/` (Node 24 server, PostgreSQL/Redis storage, account
  and admin pages, Docker images, deploy scripts), `contracts/` (sync API schemas and fixtures), the
  service CI job, the service-only test tools and the service documentation. The local app, the local
  web host and the MCP server are the whole product; boards still live in the local SQLite database
  and no request leaves the machine.
- The collaboration client: sync, share, remote workspace, presence and live-board modules, the
  sync/share/presence top-bar controls, the Settings Server pane and the service sections of the
  offline Help. Local accounts, board templates, comments, notifications, backup and the MCP server
  stay exactly as they were.

### Performance

- Installers are built with thin LTO, one codegen unit and stripped symbols, so the app and MCP
  binaries are smaller and the hot paths gain from cross-crate inlining.

## [0.36.5] - 2026-11-21

Performance release: reduced effects becomes the default without taking anything away, and zooming
stops flashing. No data or workflow changes; the local-first rule and every card type are unchanged.

### Performance

- Reduced effects is now the default and keeps the dotted grid. It still turns off backdrop blur,
  the heavy card shadows and the long animations, but the board's spatial reference, card text and
  every tool stay exactly as they are. The Performance toggle label no longer lists the grid.
- The zoom settle no longer flashes when reduced effects are off. The swap from the composited
  transform to the exact CSS zoom runs inside a short `document.startViewTransition()` crossfade with
  transitions disabled for the swap frames, which hides the re-raster of every card, shadow and text.

### Fixes

- Modal overlays (Settings, sync, share, onboarding) and the command palette keep their glass in
  reduced effects. Only the chrome that sits over the board (toasts, menus, comment popovers) loses
  its blur, which is where the per-frame cost lives.

## [0.36.4] - 2026-11-20

Stabilisation release: zoom, drag and drop now stay on the compositor on Windows/WebView2, and a
frame-cost overlay makes machine-specific stutter measurable.

### Added

- A frame-cost overlay for machine-specific stutter: `Ctrl+Alt+Shift+P` (or `?perf=1`) shows delivered
  fps, frame-time median/p90/max, frames over 25 and 50 ms, long tasks, board size and the GPU
  renderer, and clicking it copies the report. It is off by default.

### Performance

- Board zoom no longer re-lays out and re-rasterises every card on every wheel step. A zoom gesture
  scales the world with a composited transform and repaints once with the exact CSS zoom when the
  gesture settles after 160 ms. On Windows/WebView2 at 144 Hz this took wheel zoom from about 250
  frames per 3 s to 485 on an 18-card board, and from 62 to 422 frames on a 500-card board, with the
  p90 frame time dropping from 35 ms to 7 ms (18 cards) and from 264 ms to 7 ms (500 cards). Text is
  still rendered with the CSS zoom at rest, so sharpness is unchanged.
- Wheel and trackpad events are coalesced into one view update per animation frame, and the viewport
  is written to `localStorage` once per gesture instead of on every event.
- Dropping a dragged card now commits as a geometry update instead of rebuilding every card. The drop
  gap went from 35 ms to 14 ms on a 500-card board and from 340 ms to 76 ms on a 19k-node board, and
  embedded audio and video are no longer torn down and reloaded by a drop. The column header keeps
  reporting the right card count after a drop.
- Dragging a card now moves it with a composited `transform` offset instead of rewriting `left`/`top` on
  every pointermove, so a drag no longer lays out and repaints the card, its shadow and its text each
  frame. Children of a dragged column follow with the same offset. Layout time during a 300-card drag
  dropped by about 60 percent.

## [0.36.3] - 2026-11-18

Phase 0 of the backend realtime collaboration plan: write the sync API contract down and keep it
enforced before any realtime feature changes.

### Added

- `contracts/`: OpenAPI for the app-facing sync routes, JSON Schemas for the `ops`, `snapshot` and
  `presence` SSE events, a stable error-code catalog and example fixtures.
- `X-Khaoyu-Protocol: 1` on every JSON response and on the SSE stream. A client sending an unknown
  major version receives `426 protocol_unsupported`; a missing header is treated as version 1.
- `tools/test-contracts.mjs`, a CI gate that validates fixtures, exercises the live service, checks
  the protocol header and verifies the app still calls the documented endpoints.

### Changed

- Integration browser suites start the service through `SERVICE_CMD` (`tools/service-runner.mjs`),
  defaulting to `node service/src/server.mjs`.
- `test-account-ui` uses a standalone RFC 6238 helper instead of importing `service/src` internals.

## [0.36.2] - 2026-11-18

0.36.2 keeps the 0.36 line local-first. Link cards and `khaoyunote://` deep links are unchanged; the
self-hosted collaboration service is now explicitly marked experimental, and the single-user service
bootstrap documented for developers works again.

### Fixed

- `node src/cli.mjs bootstrap` no longer fails with `now is not defined`. The documented
  `migrate` → `bootstrap` path is covered by `service/test/cli.test.mjs`.

### Changed

- The README release surface no longer advertises the self-hosted service as supported. Its quick
  start stays in `service/README.md`, and the service is documented as experimental until the
  collaboration architecture is decided.

## [0.36.1] - 2026-11-17

0.36.1 is a local-first patch on top of 0.36.0. Link cards can now open custom URL schemes through
the operating system handler and Khaoyu Note registers itself as the `khaoyunote://` handler so a
link opens the app and a local board; the service account UI test and the blocked-scheme check were
fixed.

### Added

- **Deep links:** Khaoyu Note registers itself as the handler for `khaoyunote://` on Linux, Windows
  and macOS. Opening `khaoyunote://open?board=<id>` focuses the running window or starts the app and
  opens that local board; unknown actions, remote `share`/`server` parameters and missing boards are
  rejected.
- Link cards keep custom URL schemes (for example `khaoyunote://`, `vscode://` and `mailto:`) instead
  of prefixing `https://`, and hand the URL to the operating system's registered handler. A new
  scheme asks for confirmation once and is then remembered in Settings > Tools > External URL
  schemes; `javascript:`, `data:`, `vbscript:`, `blob:`, `about:`, `chrome:`, `resource:` and
  `moz-extension:` are always blocked.

### Fixed

- The service account UI browser test follows the current username and two-step login flow again.
- Blocked external schemes are matched case-insensitively.

## [0.36.0] - 2026-11-14

0.36.0 is the **local-first release**. The self-hosted backend, sync and sharing remain in the
source tree but are disabled in this build; the app ships local boards only.

### Added

- Local storage is the default local workspace with **multiple boards**. When empty it seeds a Home
  board; the Workspace popover exposes **New Board**, and the last remaining local board cannot be
  deleted.
- The **New Board** button in the Local storage row fills the full row height.
- Settings > Server reports Local storage and "not connected" while a local board is active; server
  account details appear only for a server board.
- Backend UI is gated behind `window.KY_BACKEND_ENABLED`; the release hides Sync, Share, Add Server
  and remote workspace sections and skips backend initialization.
- Per-device viewport position/zoom, global light/dark preference, and the `ky.*` storage-key
  migration with legacy `mn.*` cleanup.

### Changed

- Floating tool rail is inset; modals, blur backdrops, menus and the workspace popover stack above
  it correctly.
- Workspace popover layout is tighter, marks the currently open board and gives rows/columns a
  content-derived size.
- Row/column resizing is horizontal-only; rows split width equally, columns fit their content and
  row-to-column conversion fits the widest child.
- Settings is sized below the chrome; the Backup pane explains retention and the shared theme/icon
  assets are synced.

### Fixed

- Missing/deleted board ids fall back to another local board instead of creating a phantom board.
- Link hero previews work on the localhost web host as well as Tauri.
- Middle-click no longer pastes the X11/Wayland primary selection into editable fields.
- The colour picker hint is removed, and the MCP binary resolves the app-data folder on Linux and
  macOS as well as Windows.
- Backend connection files are ignored by git; only environment examples remain tracked.

## [0.35.0] - 2026-11-10

### Added

- First-run setup now disables **Collaboration** and **Connect to Turso** with Coming soon badges.
  Only Local SQLite/offline can be selected until the admin dashboard (Roadmap Milestone 10) and the
  libSQL adapter/migration flow (Milestone 9) are implemented.
- Display languages: English, Português (Brasil), Bahasa Indonesia, Español, Français, Deutsch,
  日本語, 한국어, 简体中文 and Русский. The language is persisted in `mn.language`, applied to the
  document, and the Settings navigation, General, Appearance, Board templates and Performance
  labels update immediately. The topbar language globe opens a select-style popover with all ten
  languages using the design-system `ky-select-popup`/`ky-select-item` styling (glass surface,
  rounded card, popup shadow and selected-row tint). Scrolling the language list no longer dismisses
  the picker, so all ten languages are reachable with the wheel. The toolbar tool names, topbar
  Template/Share/Search/Trash labels, Settings > Tools cards and the whole Settings > Backup page
  (including automatic-backup options and last-backup dates) follow the selected language. Board
  content is never translated. The menu bar (File/Edit/Tools/View/Help), every command in those
  menus, the command palette, and card context-menu actions are translated too. A source-level
  translation audit (`npm run i18n:audit`, also in CI) verifies all 190 wired keys in all ten
  languages; missing keys fail the check. Changing language now rebuilds the menu bar immediately,
  and Help > Documentation is disabled temporarily while the documentation localization pass runs.
- Settings > About has a **Reset app data** action. After confirmation it wipes every board, card,
  connection, uploaded file, account, setting and activity row, clears the remembered session and
  reloads into the first-run storage setup screen (single user or collaboration). The web host
  exposes it through `POST /api/reset`; the desktop app uses the `reset_app` command.
- The first-run storage screen after a reset offers Single user -> Local SQLite or Connect to Turso,
  and a Collaboration explanation. The choices are side-by-side radio cards; select one, then use
  Back/Next to continue. Turso and collaboration are marked as not available in this local build
  yet; Local SQLite continues into a fresh welcome board.
- Two or more selected cards can be wrapped in a Section sized to the selection bounds. Sections stay
  below the selected cards and are not parents.
- Deleting a board template now asks for confirmation, names the template, and warns that the action
  cannot be undone.
- Blank board is a protected built-in template: its Delete button is disabled and `deleteTemplate("blank")`
  is rejected even when called directly, so the template library always has a safe empty fallback.
- The column context menu has **Release kanban**, **Release row** and **Release column**. Releasing
  removes only the wrapper and leaves its direct children on the board at their current position,
  size and contents.
- **Wrap into kanban** now accepts columns that currently live inside another row/kanban and lifts
  them into the new container, so duplicated lanes from a template can be regrouped.
- Right-clicking two or more selected columns now offers **Wrap into kanban**. The result is a row
  column whose children are the selected columns, so one container model covers columns, rows and
  kanban-like boards. A Kanban starter template builds the same structure.
- The Edit menu, card context menu and command palette can clear the internal card clipboard.
- Board templates can be created from any selection with **Create template from selection**. Custom
  templates are stored separately from the board and appear in the template library with a Custom
  badge.
- The Color card now uses one manual HSV picker on web and desktop. The square, hue bar and HEX
  field are always available; the screen-eyedropper button only appears when the browser exposes
  EyeDropper (or desktop capture is supported), with a visible hint otherwise. The inconsistent
  zenity/kdialog fallback was removed.
- Desktop **Import database** now opens the native folder picker via `tauri-plugin-dialog`
  (Windows Explorer, macOS Finder, Linux portal/GTK/KDE file chooser), instead of a text prompt.
- **Open folder** now calls a dedicated `open_folder` command that validates the backup path and uses
  the OS file manager: Explorer, Finder or `xdg-open` (Nautilus/Dolphin/other default).
- Desktop backups now fall back to `<app data>/backups` when `Documents/Khaoyu Note Backups` is not
  writable, and honor `KHAOYU_NOTE_BACKUP_DIR`. This fixes Backup now / Export ZIP / Export database
  failures in sandboxed or read-only Documents directories.
- Settings > Backup has a **Database and migration** section: **Export database** streams a ZIP
  snapshot on the web host and writes one in the desktop app; desktop **Import database** restores a
  folder-shaped backup and restarts. The **Migrate to Turso** action is visibly gated because the
  libSQL adapter, token storage and asset migration are not implemented.
- `docs/production-readiness.md` audits collaboration (PostgreSQL + Redis) and Turso readiness and
  records the release gates. Turso is explicitly **not ready** for a production migration.
- Settings > About reports **Database size**, **Assets size** and **Total project size**. The web
  host reads them from `GET /api/storage/stats`; the desktop app uses a Tauri `storage_stats`
  command. Database size includes the WAL/SHM files, and total size includes assets.
- Settings > About has a translated **Feedback / Report Bug** action that opens
  `https://github.com/dezuhan/khaoyu-note/issues/new` in the browser/desktop shell.
- Settings has a **Board templates** page rendered as a two-column card grid with icons, names,
  descriptions, Custom/Built-in labels and Delete buttons, plus Create from selection and Restore
  built-in actions. The template library has an edit action next to Close that opens this page.

### Changed

- Settings > Performance reads physical GPU names from the operating system (Linux `lspci`,
  Windows `Win32_VideoController`, macOS `system_profiler`) instead of trusting the sanitized WebGL
  renderer string. The WebGL row is labelled separately as a hint.
- Linux desktop builds now apply WebKitGTK's hardware-acceleration policy from the GPU setting
  (`Always` / `Never`) instead of relying on Chromium-only browser arguments. NVIDIA + Wayland
  automatically gets `__NV_DISABLE_EXPLICIT_SYNC=1`; opt-in overrides (`KHAOYU_FORCE_GPU`,
  `KHAOYU_WEBKIT_DMABUF`, `KHAOYU_WEBKIT_COMPOSITING`, `KHAOYU_DEBUG_GRAPHICS`) cover driver
  workarounds without forcing every Linux user onto software rendering.
- Settings > Performance has a **Reduced effects** toggle, and performance mode now disables
  backdrop blur in addition to shadows, the grid and animations.
- Section pastel colors now resolve against all four themes: light stays pastel, soft light is
  softened toward its surface, and soft dark/dark keep a visible hue while staying dark (48% section
  color in dark, 58% in soft dark). Neutral colors such as Mist use a stronger tint (72% dark,
  78% soft dark) and switch to dark ink so they still read as mist instead of blending into the
  dark surface. Section ink, title chips, borders and the color-picker swatches follow the theme.
- Copy and cut are one-shot: the next paste consumes the internal clipboard and clears it. A browser
  paste of an image or URL is handled only when the internal clipboard is empty, so a screenshot no
  longer competes with a copied card. Shortcut copy/cut/paste no longer also trigger the browser's
  native paste handler.
- Duplicate and paste place the copy to the right of the source group instead of on top of it.
- Row columns preview drag-and-drop horizontally with a vertical insertion line and a slot ghost;
  normal cards drop into row children and columns drop into kanban rows.
- Legacy `kanban` cards are migrated on open into a row column with one child column per former lane
  and one note per former item.

### Removed

- The Kanban toolbar tool, card type, renderer, gesture handling, template card and MCP
  `create_card` type are removed.

### Fixed

- Linux WebKitGTK now zooms the board with a transform so card boxes and text scale together at
  low zoom levels; Chromium/Windows keeps CSS zoom for sharp text reflow.
- Board/card text is no longer selectable in normal mode, preventing WebKitGTK from selecting every
  card while dragging near a border. A `selectionchange` guard clears any stray board selection;
  the active `.is-editing` field opts back into native text selection, and inputs/textarea remain
  selectable.
- Linux desktop page scaling no longer diverges from Windows. Tauri's Linux page-zoom hotkey
  polyfill is disabled and the WebView zoom is reset to 100% at launch, leaving board zoom in the
  app layer.
- Row drop feedback no longer uses the vertical-stack line and offset ghost.
- Cloned columns re-layout their children after duplicate or paste.
- The reset confirmation modal now sits above the Settings dialog instead of behind it.
- The column context menu shows **Wrap into kanban** with a disabled state unless exactly two or
  more plain top-level columns are selected. Rows, nested columns and selections containing any
  non-column keep the action disabled.
- Cards inside a column now stay inside that column's 1000-wide z band. A child stays above its own
  column but can no longer cover a sibling column with a higher z, and nested kanban items remain
  visible above their child columns.
- Dropping a card inside a kanban now targets the deepest child column under the pointer instead of
  its parent row, so the drop preview and insertion work in every lane.
- A dragged card, including a card dragged out of a column, now sits above every board card and
  kanban lane for the whole gesture instead of disappearing behind the kanban.
- The drop insertion line and ghost sit above the dragged card, so the preview is visible even over
  a kanban or a large column.
- Dragging a column inside a kanban now targets the row container, so the vertical insertion line
  and lane ghost appear and the column can be reordered between lanes.
- Dropping a card tool onto a kanban targets the nearest lane instead of adding the card as a direct
  child of the row. A row can therefore never become a fake column from a toolbar drop.
- Clicking a Section no longer leaves it raised above the board. Sections keep their background
  z-index on click, selection and drag.
- Clicking a kanban or a row now also refreshes the z-index of every descendant column/card, so the
  lane contents stay visible immediately instead of waiting for a pointer move to repaint them.
- Wrap into kanban checks only the current column state: a column that was a row or kanban in the
  past is eligible again after it is converted back to a normal column; only a current row is
  rejected.

## [0.34.0] - 2026-11-08

### Added

- Section surface cards: a pastel background with a small editable title, always below regular cards,
  freely resizable from all four edges and corners, excluded from columns and layer controls. Selecting
  a Section opens a bottom toolbar with pastel swatches and a position-only lock that stops movement
  while title and color edits stay available.
- View > Snap to grid aligns dragged cards and Section resize edges to the board grid.
- Section height no longer grows after a page reload; it is excluded from automatic content-height measurement.
- Clicking a Section no longer raises it above regular cards, and its title pill now sizes to the title text.
- Columns can convert to rows and back. Row mode lays the children out horizontally and shares the
  column width between them; Convert to column restores the vertical stack.
- Color cards can pick a color directly from the screen with the eyedropper button beside the hex
  field. The EyeDropper API is tried first in both the browser and the desktop webview; if the host
  rejects it, the desktop falls back to an in-app magnifier over a client-area capture.
- The project is licensed under the GNU Affero General Public License v3.0 only (`AGPL-3.0-only`).
  Commercial use and distribution are allowed, but modified versions and network services must keep
  their complete source available under the AGPL with attribution. The Khaoyu Note name, logo and app
  icon are protected separately by the trademark policy.
- Local-first deploy mode: login, signup, reset-password, account page and Settings > Account are
  disabled. Boards and settings open without an account, the account avatar and Account settings page
  are hidden, desktop guest writes are accepted, and the web host no longer requires a session for the
  command bridge, assets or downloads. The Share and Sync controls are hidden, Settings > Server shows
  local runtime only, and the in-app documentation marks accounts, sharing and sync as disabled. Comment
  cards use the local "You" identity with no profile picture.
- Separate service auth pages at `/login`, `/register` and `/reset`, using the reference centred card
  layout with `ky.css` tokens and light/dark mode. Password reset requires the current password and
  never sends an email token. Login lands on `/admin`; `/account` redirects there, and the dashboard
  Account section now owns password changes, sessions, API tokens and sign out.
- Settings > Account now has a Delete Account tab. After re-entering the current password and typing
  DELETE ALL, it deletes every local board, card, connection, asset, account, session, setting and
  activity row, vacuums the database, clears the saved desktop session or web cookies, and reloads into
  first-run setup for a new user. GitHub and the self-hosted service are not touched.
- The self-hosted service now starts two listeners automatically: a frontend port for pages and a
  backend port for the API. Both use free 5-digit ports in 20000-59999, are guaranteed distinct,
  can be pinned with `KHAOYU_SERVICE_FRONTEND_PORT` and `KHAOYU_SERVICE_BACKEND_PORT`, and are written
  to `<data>/runtime.json`. The frontend proxies `/api` to the backend so cookies, CSRF and the public
  URL stay on one origin. `npm run start:background` detaches the service with logs and `npm run stop`
  stops it. Docker Compose pins the pair to 18080 and 18081.
- Self-hosted service admin dashboard at `/admin`: left rail and content pane with Overview,
  Accounts, Teams and Activity, light and dark themes, profile pictures or initials, user role and
  active/disabled status, team creation and members, and the full audit activity feed. The first
  service account becomes admin, migration 13 adds the profile and role columns, and disabled
  accounts are blocked from password, OTP, SSO, refresh and API-token authentication.
- Full board URLs in the browser edition. The web host binds to `0.0.0.0` by default, reports its
  LAN and optional public URLs, keeps `?board=<id>` in the address bar, and the Share panel copies a
  full board link. Devices on the same network can open it while the host runs and sign in with an
  account on that host. `KHAOYU_WEB_PUBLIC_URL` adds a reverse-proxy or DDNS origin, and
  `KHAOYU_WEB_HOST=127.0.0.1` keeps the host local-only.
- Settings > Account is now a profile page with profile picture upload and removal, first and last
  name, email and a Change Password section, plus Save and Cancel. Settings navigation adds Server
  between Account and Backup for local runtime details and the self-hosted service connection.
  Profile pictures are cropped to 256 px data URLs. The local schema moves to version 3 with
  `users.avatar_url`.
- Native desktop build matrix for Windows, Ubuntu and macOS that uploads unsigned bundles and
  checksums.
- `tools/checksums.mjs` and `npm run dist:checksums`.
- Explicit remaining-work and external-blocker document.

## [0.33.0] - 2026-11-07

### Added

- Settings > Backup is its own pane with Back up now, Export ZIP and Open folder. It is listed in the
  settings navigation between Account and General.
- `export_backup_zip` writes the backup folder into one archive, in the desktop app and in the
  localhost web host.
- Video cards gain a seek bar, a current and total time label, back 5 and forward 5 buttons, and a
  volume slider that slides out above the mute button.
- Context menus can render a native checkbox row on the right; the media Repeat action uses it.
- Help > Documentation is now a tabbed guide with a Settings-like left navigation and a scrolling
  section pane, including new MCP and HTTP API sections, environment tables, endpoint lists and code
  examples. Arrow keys move between sections.
- The app checks the latest GitHub release of `dezuhan/khaoyu-note` at startup and then once per hour,
  and from Help > Check for updates or Settings > About. It compares versions, shows the release notes
  and offers to open the release page. It never downloads or runs an installer. The About pane now
  reports the real app version instead of a hardcoded value.
- Temporarily disabled card types (Map, Video and Audio) are now hidden from boards, columns,
  previews, marquee selection and templates instead of only losing their tool. The cards stay in the
  document and return when the feature is re-enabled. Uploading local audio or video while those types
  are disabled stores a file card so the asset stays visible. Hiding a tool in Settings still only
  removes the rail button.
- Local accounts (milestone M1). A fresh database creates the local admin, with username, email,
  first and last name and a PBKDF2-SHA256 password. Sign in is now mandatory on both the desktop and
  the browser edition so board and account activity is attributed. The desktop keeps the session on
  the device and the web host keeps a 30 day cookie. The topbar shows an avatar after Share, and the
  avatar opens Settings > Account with tabs for Admin Dashboard, Account Information, Account Settings
  and History Activity plus Log Out. Boards and cards store creator and last editor snapshots, History
  records account and board actions, and backups leave live sessions out. Role enforcement and the
  Admin Panel follow in M2 and M3.
- Automatic backups. Settings > Backup offers Off, every day, every 3, 7 or 14 days, and every month
  (30 days). The app checks the schedule while it runs and catches up on the next launch when an
  interval was missed. A manual backup or Export ZIP resets the schedule so it is not duplicated.
- Server sync signs in with the account email and password instead of an API token. The service
  exchanges the credentials for a scoped project token, revokes the previous sync token on each
  sign-in, and the client stores it without showing it. The sync dialog, the first-run screen and the
  Account pane share the flow, and they link to the server account page to create an account.

### Changed

- Map, Video and Audio are temporarily disabled as tools: they are hidden from the tool rail, the
  drag-to-canvas path, the keyboard shortcuts and the command palette, and they stay listed in
  Settings > Tools with a "Disabled (temporarily)" status. Their cards still render and play, so
  existing boards are unchanged.
- Local media now goes through the Upload tool, which already turns an image, audio or video file
  into its card and any other file into a file card.
- Link previews resolve YouTube links to their thumbnail directly instead of scraping the watch page,
  which often answers with a consent page. Poster images for other pages still come from Open Graph
  metadata.
- The backup archive is written uncompressed (STORE). The payload is a SQLite snapshot plus images,
  audio and video that are already compressed, so it keeps the export free of an extra dependency.

### Fixed

- Server sync accepts a local service address. `127.0.0.1:8080`, `localhost:8080` and
  `http://localhost:8080` are normalized instead of requiring a domain, remote hosts default to
  `https`, and the desktop CSP allows loopback `connect-src`.
- A real board can sync again. The snapshot route used the 64 KB JSON body limit, so any board above
  that size failed with 413; snapshots now accept up to 8 MB and over-limit bodies are drained so the
  client receives the 413 instead of a connection reset.
- The service CORS defaults include the local web host origins, so the browser build can sync to a
  local service without editing configuration.
- The sync dialog reports the real connection state. `Check connection and connect` runs `/readyz`
  and an authenticated project listing before connecting, and the Account pane shows the same result
  under Server, API token and Status.
- Health and readiness responses now send CORS headers for allowed origins, so the connection check
  works from the desktop webview and the local web host instead of reporting a false "unreachable".
  When `/readyz` cannot be read, the client falls back to the authenticated project call to decide.

## [0.32.0] - 2026-11-07

### Fixed

- Moving or resizing a card no longer rebuilds active audio, video or map elements. The rebuild keeps
  those DOM nodes alive, so YouTube, Vimeo, audio and map playback does not reload or restart.
- Added pause, mute and volume controls over playing video embeds.
- Added a volume slider to the custom audio player.
- UI checks for media controls, volume and iframe identity across a drag.

## [0.31.0] - 2026-11-07

### Added

- Settings > Account now has a Backup section with Back up now, the created backup path and Open
  folder.
- Backups use the existing desktop and web host `backup_data` command and are written to
  Documents/Khaoyu Note Backups.
- UI check for the backup controls.

## [0.30.1] - 2026-11-07

### Changed

- The default link hero now uses the board dot pattern: 24px spacing, 1px soft stroke and a centered
  globe, instead of the denser 8px muted dots.
- Added a UI check for the fallback dot spacing.

## [0.30.0] - 2026-11-07

### Added

- Video cards show a centered circular play button over the thumbnail. The embed, with autoplay,
  is loaded only after the click.
- Audio and video context menus expose Play, Pause and a Repeat checkbox.
- Play is disabled while playing, Pause is disabled while paused, and Repeat toggles loop.
- YouTube embeds use `enablejsapi` for play/pause messages and `loop` plus `playlist` for repeat.
- UI checks for the video overlay, autoplay embed, playback menu states and repeat toggle.

## [0.29.2] - 2026-11-07

### Fixed

- Audio assets no longer fall back to an image MIME type in browser preview, which prevented playback.
- Web host and preview now map MP3, WAV, M4A, AAC, OGG, Opus and FLAC to their audio MIME types.
- Play failures surface a toast instead of failing silently.
- Added a UI check that uploads a real WAV and verifies playback progress.

## [0.29.1] - 2026-11-07

### Fixed

- The crop dialog now fits the whole image inside the dialog using its available width and height,
  instead of sizing against the whole viewport and clipping the overview.
- The crop stage no longer shrinks inside the flex body, so the crop frame and image stay aligned.
- Refits on window resize and removes the resize listener when the dialog closes.
- Audio edit actions now share the same height, so the clip upload button and Submit align.

## [0.29.0] - 2026-11-07

### Changed

- Email verification is disabled. Registration creates an immediately usable, already-verified
  account and login no longer blocks on verification.
- `POST /api/v1/auth/verify-email` returns 410 `verification_disabled`.
- The Verify email section and its client code are removed from `/account`; registration copy now
  says sign-in is immediate.
- Browser suites register and sign in directly without reading an outbox verification token.

## [0.28.2] - 2026-11-07

### Fixed

- A malformed request target such as `//` no longer throws `ERR_INVALID_URL` and terminates the
  service; it now returns 400 `bad_request`, and the service stays ready.
- Added a raw-socket regression test that verifies the 400 response and a healthy `/readyz` afterward.

## [0.28.1] - 2026-11-07

### Fixed

- Service account, passkey, sharing and share viewer pages now load the real framework stylesheet
  `ky.css` and use `.ky-scope`, `.ky-panel`, `.ky-title`, `.ky-label`, `.ky-input` and `.ky-button`
  components instead of a hand-written token approximation.
- Page-specific layout moved to a small `ui.css` layer; service pages now match the app surfaces,
  typography, control heights and button hierarchy.
- Dynamic account and sharing row buttons use the framework button classes.
- Account browser check now asserts the `ky.css` link and framework surface colors.

## [0.28.0] - 2026-11-07

### Fixed

- Duplicate now works for column cards instead of silently skipping them.
- Duplicating a column copies its child cards and remaps parent IDs.
- Copy, cut and paste treat a column as a subtree, so pasted columns keep their child cards.
- Repeated paste offsets the whole subtree and selects the copied column roots.
- Added UI checks for duplicating and copy-pasting a column with children.

## [0.27.0] - 2026-11-07

### Added

- Link cards fetch an Open Graph or Twitter hero image automatically when the URL is committed.
- Desktop fetch runs through a Rust command with scheme and private-host guards, a 2 MB HTML cap and
  a 5 MB image cap; the local web host implements the same preview with its bridge.
- Links without a hero image show a dotted globe fallback header.
- Automatic card height fitting for the fallback header.
- UI checks for the fallback hero and default header restoration.

## [0.26.0] - 2026-11-07

### Fixed

- Audio edit mode now shows a clip-only upload button without text and a Submit button.
- Uploading a replacement audio file while editing updates the input source instead of leaving the
  old selection in place; Submit closes editing and renders the new player.
- Added UI checks for the audio edit controls, replacement upload and submit.

## [0.25.1] - 2026-11-07

### Changed

- Swapped the chrome order: the application menu bar is on top and the Template / Home file header
  sits below it, with the existing heights unchanged.

## [0.25.0] - 2026-11-07

### Added

- Free-form crop editor for link header images and image cards.
- Crop rectangle can move and resize on any edge or corner without a fixed ratio.
- Fit to image resets the crop to the full image ratio.
- Crops persist on the card and render through a clipped image frame.
- UI checks for header and image card crop entry, dialog, free resize and reset.

## [0.24.0] - 2026-11-07

### Added

- Settings redesign: Account first with a divider, then General, Appearance, Tools, Performance,
  divider, MCP and About. Language is merged into General and Canvas into Appearance.
- Tools pane as a two-column icon grid with visibility toggles.
- Account pane with server status and links to the service account, passkey and sharing pages.
- Shared service design token stylesheet for `/account`, `/passkeys`, `/shares` and `/s/:token`.
- Glass blurred backdrops for dialogs, settings, sync, share and onboarding overlays.
- Design system documentation and a service token regression check.

## [0.23.2] - 2026-11-07

### Added

- Remove header image action in the link card context menu when a header image already exists.
- Regression checks for the header image menu and removal.

## [0.23.1] - 2026-11-07

### Fixed

- Link header image preview now renders in plain browser preview mode by converting the stored
  localStorage asset into a data URL instead of an invalid relative path.
- Added a UI regression check for the visible header image preview.

## [0.23.0] - 2026-11-07

### Added

- Header-above-menubar chrome with a right-corner Share control for per-board access.
- Per-board sharing panel: default not shared, view-only access, optional comment/edit, password,
  expiry, download permission, create/copy/revoke links.
- Right-click Share link action for a card or column.
- First-run setup with Continue locally, Create account or Connect server.
- Sync API tokens can manage share links for editable projects.
- Updated in-app Documentation for the new board access flow.

## [0.22.0] - 2026-11-07

### Added

- Help > Documentation page with an offline guide for cards, shortcuts, sync, accounts, passkeys,
  sharing, self-hosting, privacy and troubleshooting.
- Documentation checks in the UI suite.

## [0.21.0] - 2026-11-07

### Added

- Public read-only share viewer at `/s/:token` with passphrase entry, project/item/column rendering,
  nested-board sections, scope isolation and neutral errors.
- `noindex`, self-only CSP and token redaction for share viewer requests.
- Playwright share viewer suite in CI.

## [0.20.0] - 2026-11-07

### Added

- Durable `email_jobs` queue for failed SMTP sends, flushed by the worker with exponential backoff,
  a 10 attempt cap and last-error recording.
- Queued mailer wrapper keeps verification and invitation requests successful during a short SMTP
  outage.
- Queue retry and backoff tests plus migration 012.

## [0.19.0] - 2026-11-07

### Added

- Browser sharing page at `/shares` with project/item/column links, permission, expiry, passphrase,
  download permission, token reveal and revocation.
- Explicit acknowledgement is required before enabling public sharing, both in the page and the API.
- Playwright browser sharing suite and CI step.

## [0.18.0] - 2026-11-07

### Added

- Project parent links and nested board inclusion in project shares under a same-owner, no-extra-members
  policy, with exclusion counts and a documented depth and count limit.
- Desktop sync creates a nested server project when its parent board is already synced.

## [0.17.0] - 2026-11-07

### Added

- Browser account page at `/account` for registration, verification, login, password reset, sessions,
  logout everywhere and scoped API token management.
- Account sessions response now includes the signed-in account identity.
- Playwright account flow test and CI step.

## [0.16.0] - 2026-11-07

### Added

- WebAuthn passkey registration, login, listing and removal with the `@simplewebauthn/server` library.
- Single-use five minute challenges bound to the account email, counter updates, passkey audit
  events and a last-credential guard for passwordless accounts.
- `/passkeys` browser page and an end-to-end virtual-authenticator test.

## [0.15.0] - 2026-11-07

### Added

- Optional `requireHttps` mode that rejects plain HTTP with 426 unless a trusted proxy reports HTTPS,
  and fails startup if the public URL is not HTTPS.
- Image signature validation for PNG, JPEG, GIF and WebP assets, SVG rejection and an optional
  external upload scanner hook with a ten second timeout.

## [0.14.0] - 2026-11-07

### Added

- Opt-in presence per account, with an account endpoint and presence counts that exclude opted-out
  connections.
- `@email` mentions in share comments notify current project members through in-app notifications and
  the opt-in email path.

## [0.13.0] - 2026-11-07

### Added

- Optional trusted-proxy SSO behind an operator flag, with an HMAC-signed proxy email, optional
  verified account auto-creation and `auth.login_sso` audit.
- SSO configuration validation: trust proxy is required and the signing secret must be at least 32
  characters.

## [0.12.0] - 2026-11-07

### Added

- Encrypted backups with scrypt-derived AES-256-GCM keys, per-file checksums, passphrase validation
  before restore and plaintext-free manifests.
- Optional login-block alert webhook with structured event payload, hashed IP and a three second
  timeout.

### Changed

- Backup format 2 stores object checksums and restores both encrypted and legacy backups.

## [0.11.0] - 2026-11-07

### Added

- Operator admin endpoints for audit export, abuse report review and service statistics, protected by
  a separate bearer token and per-IP rate limit.
- Dependency audit, Trivy image scanning and Dependabot configuration in CI.
- Low-volume load and abuse smoke harness for health, invalid share tokens, oversized bodies and
  optional login checks.
- Threat model, security disclosure policy, incident response runbook, release checklist and data
  residency documentation.

## [0.10.0] - 2026-11-07

### Added

- Opt-in per-board desktop sync with explicit status, scoped API token configuration and a sync
  dialog.
- Push, pull, visible conflict choices and local-only disable. Deleting a local board never deletes
  server data.
- Offline sync queue with automatic retry when the client comes online.
- Scoped API token helper and bearer-token CORS preflight limited to configured desktop origins.

### Fixed

- The local web host reports the package version instead of a hardcoded `0.1.0`.

## [0.9.0] - 2026-11-07

### Added

- SMTP delivery through `nodemailer` with an outbox fallback and environment configuration.
- Per-account email notification opt-in, signed one-click unsubscribe links and a five minute
  notification email rate limit.
- Notification email for invitations, role changes, revision restores, share reports, share comments
  and share edits.

## [0.8.0] - 2026-11-07

### Added

- Share comment permission with scoped comments stored on the shared card, never sibling cards.
- Share edit permission with a field allowlist, optional revision conflict check and passphrase
  support.
- Share writes create project revisions, emit SSE snapshot events, audit the link and notify owners.

## [0.7.0] - 2026-11-07

### Added

- Scoped in-app notifications for invitation acceptance, role changes, revision restores and share
  reports.
- Per-account notification read state, unread counts, mark-one-read and mark-all-read endpoints.
- Notification listing filtered through current project access, cleanup on share revocation and
  project sharing disablement, and 90 day pruning for read notifications.

## [0.6.0] - 2026-11-07

### Added

- Project revision history; every accepted snapshot is stored and members can list the latest 100.
- Editor-only revision restore that creates a new revision instead of rewriting history.
- Authenticated per-project SSE rooms with presence counts, snapshot events and heartbeats.
- Audit entries for revision restores and worker pruning of old revisions.

## [0.5.0] - 2026-11-07

### Added

- Authenticated project asset upload, listing and member-only download over the service.
- Content-addressed asset deduplication, opaque project asset ids, filename sanitisation, blocked
  executable extensions and a 100 MB limit.
- Share download enforcement: `downloadAllowed` is required, scope is checked and every share asset
  download is audited.

## [0.4.0] - 2026-11-07

### Added

- Email one-time login codes with a 10 minute lifetime, five attempt limit and TOTP compatibility.
- Global public-sharing kill switch through `KHAOYU_SERVICE_PUBLIC_SHARING`.
- Abuse reports for share links, stored with a hashed reporter IP.
- `invalidate-sessions` operator command for safe authentication upgrades.
- Worker cleanup for expired one-time codes and old share attempts.

## [0.3.0] - 2026-11-07

### Added

- Project, item and column share links with hashed tokens, permission metadata, expiry, optional
  passphrases, rotation, revocation, rate limiting and noindex responses.
- Project member roles, email-bound invitations, member removal and ownership transfer safeguards.
- Public sharing opt-in per project; disabling it revokes existing links.
- Share access audit entries with IP hashing, payload isolation, trash removal and local asset path
  stripping.

### Fixed

- Share tokens are redacted from request logs.
- Shared project snapshots no longer expose the trash or local filesystem asset paths.

## [0.2.0] - 2026-11-07

### Added

- Self-hosted service foundation with explicit migrations, opaque object storage, backup/restore,
  audit hashing, a maintenance worker and Docker Compose deployment.
- Account core with Argon2id, email verification, rotating refresh tokens and reuse detection,
  session management, password reset, TOTP, account deletion grace, project role checks and scoped
  API tokens.
- Service health endpoints and a file-based verification and reset mail outbox.
- Media iframes are sandboxed with a restrictive referrer policy.

### Fixed

- Account export now includes accessible project snapshots before deletion.
- Login throttling now uses progressive retry delays with a structured warning event.

## [0.1.0] - 2026-11-07

### Added

- Local-first Tauri v2 canvas with note, heading, link, to-do, comment, document, table, color,
  sketch, image, audio, video, map, file, board, column and kanban cards.
- Card connections with endpoint snapping, draggable endpoints and curve handles.
- Nested boards with breadcrumbs, board thumbnails and a template library.
- Column containers with collapse, wrap-in-column and convert-to-board actions.
- Sheet cards with column and row headers, resizing, add row or column, clipped headers and
  scrollbars that work inside columns.
- Rich text persistence for notes and headings, plus document conversion that keeps formatting.
- Lock position, link header images, card conversions and context toolbar formatting.
- Command palette, tool rail, settings, notifications and comments.
- Local SQLite persistence with a whole-document save guard, conflict handling, retry on failure,
  backup, integrity check and staged restore.
- Local stdio MCP server with board, card, comment and connection tools.
- Localhost web host on the same SQLite database and assets, with `/status`, a host badge and
  Settings > About details.
- Windows NSIS, MSI and portable executable builds.
- Browser, database and MCP regression suites covering 213 UI checks, 24 card feature checks,
  10 web host checks, 16 MCP checks and 10 Rust library tests.

### Changed

- Menu bar uses a fixed three-column layout with the logo, centered search and action icons.
- Tooltips use the design-system popup surface instead of native browser tooltips.
- Line snapping and connection hit areas are tighter.

### Fixed

- Stale saves now surface a conflict instead of overwriting newer data.
- Failed saves keep the dirty state and retry with backoff.
- Renaming a nested board updates its parent board card.
- Column titles are editable and column layout survives returning from a nested board.
- Kanban and sheet scrollbars can be dragged without starting a card drag.
- Rich text no longer reverts to plain text after leaving edit mode.
- Board card titles follow the saved child board title.
