# ClickUp follow selection (issue #83)

Branch `feat/clickup-follow-selection`. Delivery: ask-on-risk. Tests: `npm run typecheck`, `npm test`. TDD.
Depends on clickup-mcp#43 (webhooks without `listId`); existing setups keep working without it.

## Specs

- S1 `/clickup_notify` in a topic shows a team admin a button menu of folders, lists and event types (created, assigned, commented, review, completed). Nothing is selected by default; the menu is paginated.
- S2 A selected folder includes its lists, also later ones; single lists can be excluded.
- S3 One Workspace webhook; the bot filters by list and event. Selection changes need no new webhook. Events outside the selection are neither posted nor stored.
- S4 Only a team admin changes the selection; the ClickUp role rule for webhooks still applies.
- S5 No notice includes comment text.
- S6 Layout: header, blank line, one item per line (task, folder / list, from, to), blank line, link.
- S7 The confirmation lists selected lists/folders and events as bullets, then the visibility warning, then how to turn off.
- S8 An existing single-list setup keeps announcing its list until an admin saves a selection.
- S9 Migrations work with the previously deployed Worker.

## Tasks

- T1 Notice layout without comment text (S5, S6). Inline. Done (RED 9 failing, GREEN 1289 passing).
- T2 Selection storage and event filtering (S2, S3, S8, S9). Inline. Done (RED then GREEN, 1294 passing).
- T3 Menu, save flow, confirmation, docs (S1, S4, S7). Inline. Done (RED 11 failing, GREEN 1297 passing).

## Log

- Design: selection in a new table; `clickup_webhooks.list_id = ''` marks a Workspace webhook. The previous Worker ignores such a row because no default list is empty.
- `get_task` returns no folder, so lists under a selected folder are resolved with `list_folders`.
- Native review approved after two bounded corrections (passing tracker failures; one unreadable space). Issue verifier: PASS 10/10.
- Done now checks, reactivates or replaces the webhook; folder and list reads are cached for 60 s. Each announced event still needs one task read.
