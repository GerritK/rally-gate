# rally-server

NestJS API, embedded MQTT broker (Aedes), SNTP server, mDNS advertisement and the rule engine. The cross-project rules (event-driven bus, timing correctness, at-least-once detections) are in the root `CLAUDE.md`.

## Commands (run from this directory)

```bash
npm run lint                 # eslint --fix incl. prettier — run before finishing any server change
npm run lint:check           # what CI runs (--fix in CI would repair the tree and report success)
npm test                     # jest, all *.spec.ts under src/
npm test -- gates.service    # one test file (substring match on path)
npm run build                # nest build
```

Jest runs under `--experimental-vm-modules` (the `test` script) because Nest 12 is ESM-only: that flag is what lets Jest `require()` it, so a bare `npx jest` fails on the first `@nestjs` import. The tsconfig lists `types: ["node", "jest"]` because TypeScript 6 no longer picks up `@types/*` by itself.

`no-unsafe-assignment` errors usually come from a raw `JSON.parse(...)` or a `{...} as any` jest mock: cast (`JSON.parse(x) as Foo`, `as unknown as Service`) rather than disabling the rule.

**The standalone package runs this server as one rolldown bundle**, so a `__dirname`-relative path (outside `main.ts`) or a computed `require()` works in dev and breaks only in the package. CI's `standalone.yml` smoke test catches it, and it runs on tags, not on every push.

## HTTP

**Every route is under `/api`** (`setGlobalPrefix` in `main.ts`): this process also serves the built `apps/web` on the same port, and `/entries` is both a resource and a page. Any other GET that isn't a real file returns `index.html` for vue-router deep links. That fallback is registered *before* `listen()` — Nest installs its own catch-all 404 while initialising, so middleware added afterwards never runs. Static serving is skipped when `apps/web/dist` is absent (the normal dev loop).

**`@Body()` types are erased at runtime.** The global `ValidationPipe` (`whitelist`, `forbidNonWhitelisted`, `transform`) only validates a **decorated DTO class**; an interface, entity or mapped type (`Partial<X>`) compiles to `Object` and the endpoint silently validates nothing. Every mutating endpoint binds a class from its module's `dto.ts`.

Fields the DTOs leave out on purpose, because only the server may set them:
- `Stage.status` — moved by `activate`/`close` only, in step with `GateAssignment.active`
- `Stage.startOrder` — the frozen start list; only freezing writes it
- `GateAssignment.active` — activation is per stage, with the cross-stage conflict check
- `Entry.id` — `update` merges with `Object.assign`; an id would retarget the save
- `Gate.lastHeartbeatAt`/`capabilities`/`board`/`systemLevel` — gate-reported; writable, an offline gate would read online, or get an update it can't run
- `RallyInfo.id` — singleton
- `RallyInfo.status` — moved by `RallyStatusService` start/close/reopen only
- `StageRun.startManual`/`finishManual` — evidence of a hand-set time
- `StageRun.plannedStartTime`/`startPassingAt`/`jumpStartDismissed` — the slot, the jump-start evidence and the ruling on it
- `StageRun.dnf` — DNF, set by its own endpoint or by closing the stage

`src/config/dto-contracts.spec.ts` pins this list with the real pipe config — add a case there for each new server-owned field. Since unknown properties are a 400, **a DTO change is a breaking API change**: `apps/web` and `scripts/seed-demo-data.js` change in the same commit.

**A change the rally status forbids** is `@LockedWhen(RallyStatus.X)` on the route (`rally-info/rally-lock.ts`, a global guard); where only some fields or keys are locked, `RallyInfoService.assertNotIn` in code. Rules: `docs/event-model.md` "Rally status".

A missing stage is a 404 via `StagesService.findOneOrFail`; don't hand-roll the check again.

**Every refusal is coded**: `throw new ConflictException(apiError(ApiErrorCode.X, 'English message', params))` (`src/common/api-error.ts`). The dashboard shows `errors.<code>` from its locales, never the English message — a new code needs its text in `apps/web`'s `en.json`/`de.json` (`i18n-keys.spec.ts` checks).

## Switching events

**A switch closes the Nest app and boots the next one in the same process** (`main.ts`), so nothing ends by itself any more: a timer, socket, download or other work a service starts must stop in its `onModuleDestroy`, or it goes on beside the next event with a closed database. A promise nobody awaits needs a `catch`: a rejection ends the whole server. State kept in a module instead of a provider survives the switch. `npm run test:rig` switches with gates connected.

## TypeORM entities

- **Clearing a column means `null`, never `undefined`.** `save()` skips `undefined` properties and writes `null` as SQL NULL. Type nullable columns as `T | null`.
- **Every `T | null` column needs an explicit `type:`.** Without one, reflect-metadata collapses any written union — `string | null` included — to `Object`, and the entity fails at startup. Only a bare `foo?: string` is exempt. For timestamps it is the `Date` constructor: `{ type: Date, nullable: true }`. Patterns: `stage-run.entity.ts`, `entry.entity.ts`.

`synchronize: true` — no migrations.

## Event handlers and the rule engine

**`@OnEvent` handlers swallow exceptions** (`suppressErrors: true` by default): a throw inside one is a log line and nothing else. That is why `DetectionsService` stores the raw detection *before* running the rules, `applyRulesForRecord` catches and leaves `processed: false`, and a 30 s sweep (`reprocessPending`) retries oldest first with the `clockCorrectionMs` stored on the record. What counts as pending: `docs/event-model.md` "DetectionEventRecord".

**The one exception is `mqtt.message`**: `BrokerService` emits it with `emitAsync` from Aedes' `authorizePublish`, which runs before the PUBACK, and `DetectionsService.handleMqttMessage` is `suppressErrors: false`. A detection that wasn't stored therefore throws, goes unacknowledged and is resent by the gate. Any other `mqtt.message` listener delays every gate's PUBACK while it runs, and must not throw unless the gate should resend.

**The rule engine is deliberately simple and hardcoded**, no DSL: `DetectionsService.applyRules` branches on `GateRole`. One active `StageRun` per entry and stage; duplicate starts, out-of-order finishes and repeated splits are logged and ignored (`stage-runs.service.ts`), which is what makes at-least-once delivery safe.

**`stage-runs` has three services**: `StageRunsService` (reads, gate passings, the recorded save and delete the other two use), `StartSlotsService` (countdown, timetable, delay, jump start) and `RunCorrectionsService` (changes by hand, DNF, DNS). The other two depend on `StageRunsService`, never the reverse. Countdowns, New slot and Delay go through `StartSlotsService.enqueue`, the one queue that keeps two cars off the same slot.
