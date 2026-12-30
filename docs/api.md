# API

`rally-server`, port 57430. **Every path is under `/api`** (why:
`apps/rally-server/CLAUDE.md` "HTTP").

A refusal the server raises itself (the 400/404/409s below) carries
`{ code, message, params? }`: `code` is an `ApiErrorCode` (`packages/shared`),
which the dashboard translates as `errors.<code>` with `params` filled in;
`message` is English, for logs and curl. Validation 400s and 500s have no
`code`.

A change the rally status locks (`event-model.md` "Rally status") is a 409
`lockedWhileRunning` or `lockedWhileClosed`.

Every request needs a login unless the route is `@Public` (`auth.md`): the server machine itself
(loopback socket) is the organiser, anyone else sends the `rally_gate_device`
cookie. None is 401 `loginRequired`, a role the route doesn't allow 403
`roleNotAllowed`, a stage marshal outside its stages 403 `stageNotYours`, and
a browser change whose `Origin` isn't this server 403 `foreignOrigin`.
Changes are the organiser's unless `@Requires` on the route names a
`PERMISSIONS` entry (`packages/shared/src/permissions.ts`, the table in
`auth.md`). `PATCH /entries/:id` checks the change itself: other fields need
`editEntry`, a status change what that step needs (`entryStatusPermission`).
In the lobby (standalone, no event open yet) only `/version`, `/time`, the
login routes, `/event` and `/update` exist, the last two for the organiser only, `/update`
nowhere else; everyone else gets 503 `noEventOpen`, and `/auth/session` answers `lobby: true`.

Any login may read, except the invitation and device lists and
`/auth/server-urls` (organiser only, `@Private`). Without a login, only what
the public page reads: `/auth/session`, `/version`, `/time`, GET
`/rally-info`, `/stages`, `/stages/:id`, `/stages/:id/start-order`,
`/stage-runs`, `/stage-runs/splits`, `/stage-runs/dns`, `/classification/*`, `/entry-classes`,
`/settings/:key`, `/live`, plus the login routes.

| Endpoint | Methods | Notes |
|---|---|---|
| `/auth/session` | GET | `AuthSession`: role (null when not logged in), device, label, marshal stages, `passwordSet` |
| `/auth/redeem` | POST `{ code }` | an invitation's code (case, spaces and dashes ignored) sets the device cookie; 401 `invitationInvalid` if unknown or blocked. The same browser again keeps its device |
| `/auth/login` | POST `{ password }` | organiser password, sets the device cookie; the login is this server's, valid in every event and the lobby; 401 `passwordWrong`, 429 `tooManyAttempts` (`params.seconds`) after 5 wrong per address and minute |
| `/auth/logout` | POST | clears the cookie. Ends a password login; an invitation's device stays listed |
| `/auth/setup` | POST `{ token, password }` | the first password, with the token from the setup link the server logs; 401 `setupLinkInvalid` |
| `/auth/password` | PUT `{ password }` | the organiser sets a new one, at least 8 characters. Ends every other password login |
| `/auth/invitations` | GET, POST, `/:id` PATCH | `{ label, role, stageIds? }`, the server makes the `code`. PATCH `{ blocked }`; never deleted. Organiser only, GET too |
| `/auth/devices` | GET, `/:id` PATCH | the event's redeemed devices and the server's password logins (`invitationId` null), PATCH `{ blocked }`. Organiser only, GET too |
| `/version` | GET | `{ version }`, the server's build — see "Gate discovery & heartbeat" in `architecture.md` |
| `/time` | GET | `{ now }`, the server clock; the dashboard shows it instead of the device's, since gates sync to the server |
| `/gates` | GET, `/:id` GET/PUT/DELETE | hardware identity only (PUT sets the name). Created by a paired gate's first heartbeat (`auth.md` "Gates") or by hand |
| `/gate-pairing` | GET, POST, `/:gateId` POST/DELETE | `GatePairingState`: `{ open, closesAt, waiting }`, `closesAt` null while no gate is paired yet. POST opens pairing for 10 minutes; `/:gateId` POST accepts a waiting gate, DELETE rejects it for the rest of the window, 404 `gateNotWaiting`. Organiser only for changes |
| `/gates/power-off` | POST | shuts down every online gate through its gate-config, with a pass per gate (`auth.md` "gate-config"); one `{ gateId, ok, error?, detail? }` per gate (`unreachable`, or `refused` with the command output). 409 while a stage is active |
| `/gate-updates` | GET, POST | `GateUpdates`: `{ offer, running, gates }`. `offer` is the version, boards and system level of this server's signed gate files, null without any (a development build). POST (organiser) updates every online gate that can take it, one at a time, the first failure stops the rest; answers at once, the progress comes over `/live`. While one runs, its state; 409 `closeStageBeforeUpdate` while a stage is active. In memory only |
| `/gate-updates/:gateId/file` | GET | organiser only: the update for this gate's board as a download, for **Update from file** on the gate's page. 404 `noUpdateFile` |
| `/gates/:id/configure` | GET | organiser only: 302 to the gate's config page with a pass, `http://<address>:57439/?t=<pass>`. A link, not a fetch. 404 `gateNotConfigurable` without an address or key |
| `/gate-assignments` | GET, POST, `/:id` DELETE | the (gate, stage, role, splitIndex) plan. `active` is not settable — activation is per stage |
| `/entries` | GET, POST, `/:id` GET/PATCH | `startNumber` is unique, POST/PATCH 409 on a clash. Classes are written as `classIds` (replaces the list, 400 on an unknown id) and read back as `classes` |
| `/entries/:id/changes` | GET | `ChangeView[]`, newest first: each hand-made change to the entry's results with the value before and after and the device (`auth.md`) |
| `/entry-classes` | GET, POST, `/:id` PUT/DELETE | `{ name, main? }`, name unique (409), main classes listed first. DELETE takes the class off its entries |
| `/penalty-types` | GET, POST, `/:id` PUT/DELETE | `{ name, scope, tiers: [{ fromCount, seconds }] }`, tiers from 1 ascending (400), name unique (409). PUT reprices given penalties, DELETE deletes them |
| `/penalties` | GET `?entryId=`, POST, `/:id` DELETE | `{ entryId, stageId?, typeId?, count?, seconds?, note? }`: a type, or free text with `seconds` and `note` (400). 409 on a stage not started. Read back with its computed `penaltyMs` (`event-model.md` "Penalties") |
| `/stages` | GET, POST, `/:id` GET/PUT/DELETE | sorted by `stageNumber`; `status` is server-owned. `startMode` `GATE`, `SLOT_SCHEDULE` or `SLOT_MANUAL`, editable like the rest only while `NOT_STARTED`. Timetable: `firstStartTime` (ISO, `null` clears) and `slotIntervalMs` (≥ 1000, `null` is the 60 s default), 409 `timetableFrozen` when either changes while the start list is frozen. 409 `slotsOnShakedown` for `SLOT_SCHEDULE` on a stage scored `NONE`, either way round. Activating a timetable stage without a first start: 409 `noFirstStart` |
| `/stages/:id/activate` | POST | activates the stage's gate assignments. 409 `otherStageActive` with `params.conflictingStageIds` if a gate is active elsewhere (`?force=true` closes that stage), 409 if already `CLOSED`, `gateUpdating` with `params.gate` while one of its gates is being updated (5 minutes at most), `startRallyFirst` for a stage scored `OVERALL` before the rally starts, `lockedWhileClosed` once it is closed |
| `/stages/:id/close` | POST | deactivates its gates, marks it `CLOSED` and, in the same transaction, writes DNF for open runs and DNS for cars without a counting run (`event-model.md` "DNF and DNS"). Terminal |
| `/stages/:id/start-order` | GET | `{ frozen, frozenAt, grouped, entries }`; computed live until frozen. Each starter's `slotTime` (ISO) on a timetable stage with a frozen list, else `null`: its slot run's once the stage is active, before that first start + interval × (position − 1). Since the list was frozen: `slotMoved` per starter (New slot moved it) and `delayMs` (Delays added up), both read from the change history. See `event-model.md` "Start order" |
| `/stages/:id/start-order/freeze` | POST | stores the snapshot; no-op if already frozen (activation also freezes, and on a timetable stage turns every slot into a slot run, none for a car out of the event). 409 `noFirstStart` on a timetable stage without one |
| `/stages/:id/start-order/unfreeze` | POST | back to live; 409 unless the stage is `NOT_STARTED` |
| `/stage-runs` | GET, POST, `/:id` PATCH/DELETE | POST/PATCH/DELETE are manual corrections. POST without `startTime` is "Start now", stamped with the server clock. POST 409s while a non-voided attempt exists, and for an entry withdrawn or disqualified. GET includes voided attempts; `?stageId=` narrows to one stage |
| `/stage-runs/splits?stageId=` | GET | every split of every attempt on the stage, one request per page |
| `/stage-runs/:id/finish` | POST | "Finish now": hand-timed finish stamped with the server clock. 409 if already finished, voided or the stage is closed |
| `/stage-runs/:id/void`, `/unvoid` | POST | red flag / reverse it — see "Voiding" in `event-model.md`. Unvoid 409s with `params.blockingAttempt` |
| `/stage-runs/:id/dnf`, `/dnf/undo` | POST | DNF on the stage, at once, and its undo (`event-model.md` "DNF and DNS"). 409 `runNotDnfable` unless the run is open, `stageAlreadyClosed` once the stage is closed; undo 409s `otherAttemptCounts` if the car started another run since (shakedown). Needs `correctRun` |
| `/stage-runs/dns` | GET `?stageId=`, POST `{ entryId, stageId }`, `/undo` POST | DNS rows `{ entryId, stageId }`; POST marks one and deletes an untouched slot run, `/undo` deletes it. 409 `stageNotStarted`, `stageAlreadyClosed`, `dnsOnShakedown`, `attemptAlreadyCounts` (a counting run), `entryOutOfEvent`. A start passing, Start now, a countdown or POST `/stage-runs` deletes the row. Changes need `correctRun` |
| `/stage-runs/countdown` | POST `{ stageId, entryId }` | the Countdown button: a run whose `startTime` and `plannedStartTime` are the slot, server clock now + `countdownMs`, at least `minStartGapMs` after the stage's latest slot. 409 `stageNotActive`, `notManualStart` (not `SLOT_MANUAL`), `entryAlreadyStarting` (queued, on stage, or finished on a counted stage; on a shakedown it is the next run), `entryOutOfEvent`. Recorded in the change history (`event-model.md` "Start slots") |
| `/stage-runs/:id/cancel-countdown` | POST | deletes the slot run, recorded; 409 `countdownNotCancellable` once it has a start passing or a finish |
| `/stages/:id/timetable/delay` | POST `{ delayMs }` | Delay (`SLOT_SCHEDULE`): `delayMs` ≥ 1, never forward (400). Before activation the first start moves; while active, every slot run still ahead whose car hasn't left. Recorded with no entry. 409 `notTimetableStart`, `noFirstStart`, `stageNotActive` (closed) |
| `/stages/:id/timetable/new-slot` | POST `{ entryId }` | New slot (`SLOT_SCHEDULE`, active stage): the car's slot run moves to the last slot + interval, never into a gap; a car with no run (withdrawn at activation, voided) gets one. Recorded. 409 `stageNotActive`, `notTimetableStart`, `slotAlreadyLeft` (it has a start passing, checked as the slot is written), `entryAlreadyStarting` (finished, or a run without a slot), `entryOutOfEvent` |
| `/stage-runs/:id/dismiss-jump-start` | POST | sets `jumpStartDismissed`: the marshal gives no penalty, the mark stays. 409 `noJumpStart`. Needs `penalties` |
| `/detections` | GET | the 100 most recent detections; `?gateId=` for one gate's |
| `/detections/at-start?stageId=` | GET | entry ids waiting at the stage's start: a detection at one of its `stage_pre_start` gates after the car's last run on any stage (`event-model.md` "Pre-start gate"); empty without such a gate |
| `/detections/awaiting-entry` | GET | unassigned passings (no transponder, or one on several entries) at live gates, oldest first |
| `/detections/:eventId/assign` | POST `{ entryId }` | times the passing as that entry; 409 when the rules would do nothing (e.g. finish before start); at a pre-start gate on `SLOT_MANUAL` it triggers the countdown, 409 `entryAlreadyStarting` for a car already queued or on stage |
| `/detections/:eventId/dismiss` | POST | the passing was no car |
| `/detections/pending` | GET, `/retry` POST | detections whose rules threw; retried every 30s, POST forces it and returns `{ recovered }` |
| `/classification/overall` | GET | closed counted stages only (`Stage.scoring`), with notional times — see `event-model.md` |
| `/classification/...` | `?classId=` | every endpoint below and above; repeat it to combine classes (entries in *all* of them). Positions and gaps within that group; 404 on an unknown class |
| `/classification/stages/:stageId` | GET | ranked with gaps |
| `/classification/stages/:stageId/split-gates` | GET | the stage's split points |
| `/classification/stages/:stageId/splits/:splitIndex` | GET | live, includes `STARTED` runs, excludes `DNF` |
| `/classification/stages/:stageId/non-finishers` | GET | DNF (a DNF run) and DNS (a DNS row of a car still in the event), from stored data at any time; DSQ for a disqualified car that drove it. Disqualified cars are in no ranking (`event-model.md` "Entry status") |
| `/rally-info` | GET, PUT | the event's name/details and its `status` (server-owned); singleton, since one database is one event |
| `/rally-info/start`, `/close`, `/reopen` | POST | `SETUP` → `RUNNING` → `CLOSED`, reopen back to `RUNNING`; 409 `rallyStatusInvalid` from any other status. Close 409s `carsOnStage` with `params.count`, else closes the running stages |
| `/event` | GET, POST `{ name, date }`, `/open` POST `{ file }` | the open event `file` (null in the lobby), `last` (what a start opens), the folder's `events` (last used first; `name`, `date`, `location` and `status` read from the file, null when it doesn't tell), `notOpened` (the refusal that made a start end in the lobby, else null); `switchable: false` when fixed by config. POST answers before the switch (202, then poll GET); 409 while a stage is `ACTIVE`; `/open` also 409 `eventNeedsNewerVersion` / `eventNeedsNewerVersionOrCopy` for a file a newer version had, 500 `eventCopyFailed` when the copy before an update fails — see `deployment-modes.md` |
| `/event/close` | POST | back to the lobby, answered before like a switch (202); 409 `closeStageBeforeSwitch` while a stage is `ACTIVE` |
| `/event/:file` | DELETE `?backups=true` | deletes an event file of the folder with its side files, for good, and its backups only when asked (`events[].backups` counts them); 404 `eventFileNotFound` for any name not listed there, 409 `eventIsOpen` for the open one |
| `/event/:file/download` | GET | the event file as an attachment, a consistent copy through SQLite's backup (the open event too); organiser only (`@Private`) |
| `/event/open-copy` | POST `{ file }` | for an event `/open` refuses with `eventNeedsNewerVersionOrCopy`: puts its newest copy this version can open into the folder as an event of its own, or takes the one put there before, and opens that as `/open` does. 404 `eventFileNotFound` without such a copy |
| `/event/import` | POST `?file=<name>&replace=true`, body the file (`application/octet-stream`) | `{ file }`: placed in the folder, not opened. 413 `importTooLarge` over 100 MB, 400 `importNotAnEvent` unless a Rally Gate SQLite file, 409 `eventFileExists` without `replace`, 409 `eventNeedsNewerVersion` / `eventNeedsNewerVersionOrCopy` for a file a newer version had, 409 `eventIsOpen` for the open event — see `deployment-modes.md` |
| `/event/known-gates` | GET, `/:id` DELETE | gates this computer remembers across events (standalone only); DELETE forgets one, the open event keeps it |
| `/update` | GET, POST | in the lobby only; organiser only, GET too. GET: `UpdateState`: `progress` (`download`, `unpack`, `restart`), the last `error`, `notStarted` (the version that should run but didn't start), `previous` with the events it can't open any more. POST installs the release `/update/available` last answered with and restarts into it (202, then poll GET until `progress` is null again); 409 `updateWhileRunning` while the event a restart would open is running, 409 `updateWhileStageActive` while it has an active stage, 409 `updateNotAvailable` without such a release. `error` is `updateDownloadFailed`, `updateNotGenuine` or `updateInstallFailed` — see `deployment-modes.md` "Updating" |
| `/update/available` | GET | `{ update }`: the latest release on GitHub when it is newer, signed and has a package for this system: `version`, `changes`, `url`, `launcherTooOld` (only a download by hand helps). Null otherwise, also after 5 s without an answer |
| `/update/back` | POST | restarts into `previous`; 409 `updateNotAvailable` when there is none |
| `/settings/:key` | GET, PUT | `notionalPenaltyMs`, `startOrderGrouping`/`startOrderKey`/`startOrderDirection` (enums in `packages/shared/src/start-order.ts`; an unknown value reads as the default), `countdownMs`, `jumpStartToleranceMs` (locked once the rally runs), `minStartGapMs`, `jumpStartPenaltyTypeId` (empty: only mark) |

Every mutating endpoint binds a DTO class, and unknown fields are a 400 — see
`apps/rally-server/CLAUDE.md` for which fields are deliberately absent.

Live: **one** SSE stream, `GET /live`, with the kind of update as the SSE
event type (`LiveEventType` in `packages/shared`). One stream, not one per kind:
each open `EventSource` holds one of the browser's six connections per host,
shared across tabs, and once they are all streams every fetch queues behind them
and the dashboard freezes. Clients refetch in `onopen`, which also fires on every
reconnect.

- `detection`, `stage-run`, `stage-run-split` — the record as it changes
- `stage-run-deleted` — `{ id, stageId }`: a cancelled countdown or a deleted run
- `dns` — `{ entryId, stageId, dns }`: a DNS row written (`true`, by a marshal or closing the stage) or deleted
- `stage` — `{ stageId }`: the stage or its start order changed (edit, freeze, unfreeze, activate, close, Delay, New slot); clients reload both, so a slot time is never stale on another screen. Public
- `entry` — `{ entryId }`: an entry was added or edited; `null` when a class was, which can touch any. Clients refetch: only the id, since the public stream carries it and an entry has transponders
- `penalty` — `{ entryId }`: a penalty was given or deleted; `null` when a penalty type changed, which reprices all of its penalties
- `gate` — a `Gate` on each heartbeat
- `gate-pairing` — `GatePairingState` on every change, a waiting gate's retry too
- `gate-updates` — `GateUpdates` on every step of an update
- `pending-detections` — `{ pending }`, `awaiting-detections` — `{ awaiting }`:
  the whole list on every change, not a delta
- `rally` — `RallyInfo` on every change, status included; every stream
  carries it, so the app bar follows on any page with one

Every stream also gets a `ping` every `LIVE_PING_MS`: a Wi-Fi that drops without a
word raises no error in the browser, so a client that hears none for 25 s shows
Offline and connects anew (`live-connection.ts`).

Without a login the stream carries `stage-run`, `stage-run-deleted`, `stage-run-split`, `dns`, `stage`, `entry`,
`penalty` and `rally` only: passings, transponders and gates are internal.

A gate's own configuration is not here: gate-config (`apps/gate`) serves it on the gate
itself, port 57439 (`/api/config`, `/api/fields`, `/api/status`, `/api/decoder`, `/api/network`,
`/api/network/reset`, `/api/power-off`, `/api/update`) — see `gate-config-ui.md`. On the rally Wi-Fi every
change there needs a session opened with `?t=<pass>`, else 403 `{ error: "locked" }`
(`auth.md` "gate-config").
