<script setup lang="ts">
import RowLink from '../components/RowLink.vue';
import { useLoad } from '../load';
import EmptyRow from '../components/EmptyRow.vue';
import LoadError from '../components/LoadError.vue';
import { can } from '../api/auth';
import { computed, ref } from 'vue';
import { ApiError } from '../api/client';
import {
  fetchEventInfo,
  fetchKnownGates,
  forgetKnownGate,
  type KnownGate,
} from '../api/event';
import {
  fetchGateAssignments,
  type GateAssignment,
} from '../api/gate-assignments';
import {
  acceptWaitingGate,
  deleteGate,
  fetchGatePairing,
  fetchGates,
  fetchGateUpdates,
  openGatePairing,
  gateConfigureUrl,
  powerOffAllGates,
  rejectWaitingGate,
  startGateUpdates,
  upsertGate,
  type Gate,
} from '../api/gates';
import { fetchEntries, type Entry } from '../api/entries';
import {
  fetchRecentDetections,
  type DetectionEventRecord,
} from '../api/detections';
import { upsert, useLiveStream } from '../api/live';
import { latestOnly } from '../latest-only';
import { serverNow } from '../api/time';
import { fetchStages, type Stage } from '../api/stages';
import {
  ApiErrorCode,
  gateUpdateVerdict,
  StageStatus,
  type GatePairingState,
  type GatePowerOffResult,
  type GateUpdates,
} from '@rally-gate/shared';
import {
  formatClockTime,
  formatRelativeTime,
  notify,
  notifyError,
  t,
  useConfirm,
} from '@rally-gate/ui';
import FormDialog from '../components/FormDialog.vue';
import GateClockChips from '../components/GateClockChips.vue';
import GateOnlineChip from '../components/GateOnlineChip.vue';
import GateSimulatedChip from '../components/GateSimulatedChip.vue';
import GateUpdateStatus from '../components/GateUpdateStatus.vue';
import GateVersion from '../components/GateVersion.vue';
import { useRouter } from 'vue-router';
import { entryName, formatWholeSeconds, isOnline, required } from '../format';

const gates = ref<Gate[]>([]);
const gateAssignments = ref<GateAssignment[]>([]);
const stages = ref<Stage[]>([]);
const pairing = ref<GatePairingState | null>(null);
/** Seconds until pairing closes; null when closed or open until the first approval. */
const pairingLeft = computed(() =>
  pairing.value?.open && pairing.value.closesAt
    ? Math.max(
        0,
        Math.ceil(
          (Date.parse(pairing.value.closesAt) - serverNow.value) / 1000,
        ),
      )
    : null,
);
const gateDialogOpen = ref(false);
const gateDraft = ref({ id: '', name: '' });
const confirm = useConfirm();
const router = useRouter();
/** Null when this server keeps no per-computer list (DB_PATH, dev loop). */
const knownGates = ref<KnownGate[] | null>(null);

const confirmingPowerOff = ref(false);
const poweringOff = ref(false);
const powerOffResults = ref<GatePowerOffResult[] | null>(null);
const stageActive = computed(() =>
  stages.value.some((s) => s.status === StageStatus.ACTIVE),
);

/** Never disabled: a disabled button can't say why, so it says it here. */
function refusedOnStage(): boolean {
  if (stageActive.value) notifyError(new Error(t('hardware.stageActive')));
  return stageActive.value;
}

function onShutDownAll() {
  confirmingPowerOff.value = !refusedOnStage();
}

const updates = ref<GateUpdates | null>(null);
/** The gates `startGateUpdates` would take, by the server's own rule. */
const updatable = computed(() => {
  const offer = updates.value?.offer;
  if (!offer) return 0;
  return gates.value.filter(
    (gate) =>
      gate.address &&
      isOnline(gate, serverNow.value) &&
      gateUpdateVerdict(gate, offer) === 'update',
  ).length;
});

async function onUpdateGates() {
  if (!refusedOnStage()) updates.value = await startGateUpdates();
}

async function onPowerOffAll() {
  poweringOff.value = true;
  try {
    powerOffResults.value = await powerOffAllGates();
  } catch (err) {
    confirmingPowerOff.value = false;
    throw err;
  } finally {
    poweringOff.value = false;
  }
}

function closePowerOff() {
  confirmingPowerOff.value = false;
  powerOffResults.value = null;
}

const gateIds = computed(() => new Set(gates.value.map((g) => g.id)));
// A waiting gate already in the list (key changed) is approved in its own row.
const keyChangedIds = computed(
  () =>
    new Set(
      (pairing.value?.waiting ?? [])
        .map((w) => w.gateId)
        .filter((id) => gateIds.value.has(id)),
    ),
);
const newWaiting = computed(() =>
  (pairing.value?.waiting ?? []).filter((w) => !gateIds.value.has(w.gateId)),
);

/**
 * Each gate's latest read with the car it matched, for testing gates and
 * transponders before the rally: a gate on no active stage stores its
 * passings untimed, but still matches them to an entry.
 *
 * ponytail: seeded from the latest 100 detections of all gates, so a gate
 * quiet since then shows none until its next read; add a per-gate latest
 * endpoint if that confuses anyone.
 */
const lastReads = ref(new Map<string, DetectionEventRecord>());
const entries = ref<Entry[]>([]);

function noteRead(read: DetectionEventRecord) {
  const seen = lastReads.value.get(read.gateId);
  if (!seen || seen.timestampServer <= read.timestampServer) {
    lastReads.value.set(read.gateId, read);
  }
}

const refreshReads = latestOnly(
  () => Promise.all([fetchRecentDetections(), fetchEntries()]),
  ([recent, all]) => {
    entries.value = all;
    lastReads.value = new Map();
    recent.forEach(noteRead);
  },
);

function readLabel(read: DetectionEventRecord): string {
  if (read.entryId) return entryName(entries.value, read.entryId);
  return read.transponderId
    ? t('hardware.unknownTransponder', { id: read.transponderId })
    : t('hardware.beam');
}

/** Gates referenced by an ACTIVE/CLOSED stage's assignment — those
 * assignments can't be removed, so the gate can't be deleted at all. */
const lockedGateIds = computed(() => {
  const lockedStageIds = new Set(
    stages.value
      .filter((s) => s.status !== StageStatus.NOT_STARTED)
      .map((s) => s.id),
  );
  return new Set(
    gateAssignments.value
      .filter((a) => lockedStageIds.has(a.stageId))
      .map((a) => a.gateId),
  );
});

const refreshGates = latestOnly(
  () => Promise.all([fetchGates(), fetchGateAssignments(), fetchStages()]),
  (loaded) => ([gates.value, gateAssignments.value, stages.value] = loaded),
);

function openGateDialog() {
  gateDraft.value = { id: '', name: '' };
  gateDialogOpen.value = true;
}

async function onSaveGate() {
  const id = gateDraft.value.id.trim();
  await upsertGate(id, { name: gateDraft.value.name.trim() || id });
  await refreshGates();
}

async function onDeleteGate(gate: Gate, force = false) {
  try {
    await deleteGate(gate.id, force);
    gates.value = gates.value.filter((g) => g.id !== gate.id);
    notify(t('hardware.deleted'));
  } catch (err) {
    const assignmentCount =
      err instanceof ApiError && err.code === ApiErrorCode.GATE_HAS_ASSIGNMENTS
        ? (err.params.assignmentCount as number)
        : undefined;
    if (!assignmentCount) throw err;
    if (
      await confirm({
        title: t('hardware.deleteWithAssignmentsTitle'),
        text: t(
          'hardware.deleteWithAssignmentsText',
          { id: gate.id, n: assignmentCount },
          assignmentCount,
        ),
        confirmText: t('hardware.deleteWithAssignments'),
        color: 'error',
      })
    )
      await onDeleteGate(gate, true);
  }
}

async function onAddKnownGate(gate: KnownGate) {
  await upsertGate(gate.id, { name: gate.name });
  await refreshGates();
}

async function onForgetKnownGate(id: string) {
  await forgetKnownGate(id);
  knownGates.value = knownGates.value?.filter((g) => g.id !== id) ?? null;
}

async function onOpenPairing() {
  pairing.value = await openGatePairing();
}

async function onAcceptGate(gateId: string) {
  pairing.value = await acceptWaitingGate(gateId);
  notify(t('hardware.accepted', { id: gateId }));
}

async function onRejectGate(gateId: string) {
  await rejectWaitingGate(gateId);
  pairing.value = await fetchGatePairing();
}

const load = useLoad(async () => {
  const [, eventInfo] = await Promise.all([refreshGates(), fetchEventInfo()]);
  if (eventInfo.switchable) {
    knownGates.value = await fetchKnownGates();
  }
});

useLiveStream(
  {
    gate: (gate) => upsert(gates.value, gate, 'id'),
    'gate-pairing': (state) => (pairing.value = state),
    'gate-updates': (state) => (updates.value = state),
    detection: noteRead,
    entry: refreshReads,
    stage: refreshGates,
  },
  () =>
    Promise.all([
      refreshGates(),
      refreshReads(),
      fetchGatePairing().then((state) => (pairing.value = state)),
      fetchGateUpdates().then((state) => (updates.value = state)),
    ]),
);
</script>

<template>
  <LoadError :load="load" />
  <v-card class="mb-6">
    <v-card-item>
      <v-card-title>{{ $t('hardware.gates') }}</v-card-title>
      <template #append>
        <div class="d-flex flex-wrap justify-end ga-2">
          <v-btn
            v-if="can('setup') && (updatable || updates?.running)"
            color="primary"
            variant="flat"
            prepend-icon="mdi-update"
            :loading="updates?.running"
            @click="onUpdateGates"
          >
            {{ $t('hardware.updateGates', { n: updatable }, updatable) }}
          </v-btn>
          <v-btn
            v-if="can('setup')"
            v-tooltip:bottom="
              pairingLeft !== null ? $t('hardware.pairingExtend') : ''
            "
            variant="tonal"
            :color="pairing?.open ? 'info' : undefined"
            prepend-icon="mdi-link-variant"
            @click="onOpenPairing"
          >
            <template v-if="pairingLeft !== null">
              {{ $t('hardware.pairingActive') }}
              <span class="rg-timing ml-2">
                {{ formatWholeSeconds(pairingLeft) }}
              </span>
            </template>
            <template v-else-if="pairing?.open">
              {{ $t('hardware.pairingActive') }}
            </template>
            <template v-else>{{ $t('hardware.pairGates') }}</template>
          </v-btn>
          <v-btn
            v-if="can('setup')"
            variant="tonal"
            prepend-icon="mdi-plus"
            @click="openGateDialog"
          >
            {{ $t('hardware.addGate') }}
          </v-btn>
        </div>
      </template>
    </v-card-item>
    <v-card-text>
      <v-alert v-if="pairing?.open" type="info" variant="tonal" class="mb-4">
        {{
          pairing.closesAt
            ? $t('hardware.pairingOpen')
            : $t('hardware.pairingFirst')
        }}
      </v-alert>
      <p v-else-if="can('setup')" class="text-medium-emphasis mb-4">
        {{ $t('hardware.pairingHint') }}
      </p>
      <p
        v-if="pairing?.open && !pairing.waiting.length"
        class="text-medium-emphasis mb-4"
      >
        {{ $t('hardware.noneWaiting') }}
      </p>
      <v-table v-key-scroll density="comfortable">
        <thead>
          <tr>
            <th>{{ $t('hardware.gate') }}</th>
            <th>{{ $t('hardware.status') }}</th>
            <th>{{ $t('hardware.lastRead') }}</th>
            <th>{{ $t('gate.clock') }}</th>
            <th width="1%" class="rg-actions">
              <span class="d-sr-only">{{ $t('table.actions') }}</span>
            </th>
          </tr>
        </thead>
        <tbody>
          <tr v-for="waiting in newWaiting" :key="`waiting-${waiting.gateId}`">
            <td class="text-no-wrap">{{ waiting.gateId }}</td>
            <td class="text-no-wrap">
              <v-chip
                size="small"
                color="warning"
                prepend-icon="mdi-link-variant"
              >
                {{ $t('hardware.awaitingApproval') }}
              </v-chip>
              <v-chip
                v-if="waiting.keyChanged"
                v-tooltip:top="$t('hardware.keyChangedHint')"
                size="small"
                color="warning"
                prepend-icon="mdi-key-alert"
                class="ml-2"
              >
                {{ $t('hardware.keyChanged') }}
              </v-chip>
            </td>
            <td colspan="2" class="text-medium-emphasis">
              {{
                $t('hardware.waitingSince', {
                  time: formatClockTime(waiting.since),
                  address: waiting.address ?? '-',
                })
              }}
            </td>
            <td class="text-no-wrap text-right rg-actions">
              <template v-if="can('setup')">
                <v-btn
                  variant="tonal"
                  size="small"
                  prepend-icon="mdi-check"
                  @click="onAcceptGate(waiting.gateId)"
                >
                  {{ $t('hardware.accept') }}
                </v-btn>
                <!-- Like Delete: kept out of a slip's reach. -->
                <v-menu>
                  <template #activator="{ props: menu }">
                    <v-btn
                      v-bind="menu"
                      icon="mdi-dots-vertical"
                      size="small"
                      variant="text"
                      :aria-label="
                        $t('common.moreFor', { name: waiting.gateId })
                      "
                    />
                  </template>
                  <v-list density="compact">
                    <v-list-item
                      prepend-icon="mdi-close"
                      :title="$t('hardware.reject')"
                      @click="onRejectGate(waiting.gateId)"
                    />
                  </v-list>
                </v-menu>
              </template>
            </td>
          </tr>
          <tr
            v-for="gate in gates"
            :key="gate.id"
            class="cursor-pointer"
            @click="router.push(`/hardware/gates/${gate.id}`)"
          >
            <td class="text-no-wrap">
              <div>
                <RowLink :to="`/hardware/gates/${gate.id}`">{{
                  gate.name
                }}</RowLink>
              </div>
              <div
                v-if="gate.name !== gate.id"
                class="text-caption text-medium-emphasis"
              >
                {{ gate.id }}
              </div>
            </td>
            <td class="text-no-wrap py-1">
              <span
                v-tooltip:top="
                  gate.lastHeartbeatAt
                    ? $t('hardware.lastHeartbeatAt', {
                        time: formatRelativeTime(
                          gate.lastHeartbeatAt,
                          serverNow,
                        ),
                      })
                    : $t('hardware.noHeartbeat')
                "
              >
                <GateOnlineChip :gate="gate" />
              </span>
              <GateSimulatedChip :gate="gate" class="ml-2" />
              <GateVersion :gate="gate" mismatch-only class="ml-2" />
              <v-chip
                v-if="keyChangedIds.has(gate.id)"
                v-tooltip:top="$t('hardware.keyChangedHint')"
                size="small"
                color="warning"
                prepend-icon="mdi-key-alert"
                class="ml-2"
              >
                {{ $t('hardware.keyChanged') }}
              </v-chip>
              <GateUpdateStatus :gate="gate" :updates="updates" />
            </td>
            <td>
              <template v-if="lastReads.get(gate.id)">
                <div>{{ readLabel(lastReads.get(gate.id)!) }}</div>
                <div
                  class="text-caption text-medium-emphasis"
                  v-tooltip:top="
                    formatClockTime(lastReads.get(gate.id)!.timestampServer)
                  "
                >
                  {{
                    formatRelativeTime(
                      lastReads.get(gate.id)!.timestampServer,
                      serverNow,
                    )
                  }}
                </div>
              </template>
              <template v-else>-</template>
            </td>
            <td class="text-no-wrap">
              <GateClockChips :gate="gate" combined />
            </td>
            <td class="text-no-wrap text-right rg-actions">
              <v-btn
                v-if="keyChangedIds.has(gate.id) && can('setup')"
                variant="tonal"
                size="small"
                prepend-icon="mdi-check"
                @click.stop="onAcceptGate(gate.id)"
              >
                {{ $t('hardware.accept') }}
              </v-btn>
              <v-menu v-if="can('setup')">
                <template #activator="{ props: menu }">
                  <v-btn
                    v-bind="menu"
                    icon="mdi-dots-vertical"
                    size="small"
                    variant="text"
                    :aria-label="$t('common.moreFor', { name: gate.id })"
                    @click.stop
                  />
                </template>
                <v-list density="compact">
                  <v-list-item
                    v-if="keyChangedIds.has(gate.id)"
                    prepend-icon="mdi-close"
                    :title="$t('hardware.reject')"
                    @click="onRejectGate(gate.id)"
                  />
                  <v-list-item
                    prepend-icon="mdi-open-in-new"
                    :title="$t('hardware.openGateConfig')"
                    :subtitle="
                      gate.address && isOnline(gate, serverNow)
                        ? gate.address
                        : $t('hardware.gateOffline')
                    "
                    :href="
                      gate.address && isOnline(gate, serverNow)
                        ? gateConfigureUrl(gate.id)
                        : undefined
                    "
                    target="_blank"
                    :disabled="!gate.address || !isOnline(gate, serverNow)"
                  />
                  <v-list-item
                    prepend-icon="mdi-delete-outline"
                    :title="$t('common.delete')"
                    :subtitle="
                      lockedGateIds.has(gate.id)
                        ? $t('hardware.locked')
                        : undefined
                    "
                    base-color="error"
                    :disabled="lockedGateIds.has(gate.id)"
                    @click="onDeleteGate(gate)"
                  />
                </v-list>
              </v-menu>
            </td>
          </tr>
          <EmptyRow
            :load="load"
            :empty="gates.length === 0 && !pairing?.waiting.length"
            :colspan="5"
          >
            {{ $t('hardware.empty') }}
          </EmptyRow>
        </tbody>
      </v-table>
    </v-card-text>
    <v-card-actions v-if="can('setup')">
      <v-btn
        variant="text"
        color="error"
        prepend-icon="mdi-power"
        @click="onShutDownAll"
      >
        {{ $t('hardware.shutDownAll') }}
      </v-btn>
    </v-card-actions>
  </v-card>

  <v-card v-if="knownGates">
    <v-card-title>{{ $t('hardware.known') }}</v-card-title>
    <v-card-subtitle>
      {{ $t('hardware.knownHint') }}
    </v-card-subtitle>
    <v-table v-key-scroll density="comfortable">
      <thead>
        <tr>
          <th>{{ $t('stages.id') }}</th>
          <th>{{ $t('stages.name') }}</th>
          <th v-if="can('setup')" width="1%">
            <span class="d-sr-only">{{ $t('table.actions') }}</span>
          </th>
        </tr>
      </thead>
      <tbody>
        <tr v-for="gate in knownGates" :key="gate.id">
          <td>{{ gate.id }}</td>
          <td>{{ gate.name }}</td>
          <td v-if="can('setup')" class="text-no-wrap text-right">
            <v-chip v-if="gateIds.has(gate.id)" size="small" class="mr-2">
              {{ $t('hardware.inThisEvent') }}
            </v-chip>
            <v-btn
              v-else
              size="small"
              variant="text"
              prepend-icon="mdi-plus"
              @click="onAddKnownGate(gate)"
            >
              {{ $t('hardware.add') }}
            </v-btn>
            <v-menu>
              <template #activator="{ props: menu }">
                <v-btn
                  v-bind="menu"
                  icon="mdi-dots-vertical"
                  size="small"
                  variant="text"
                  :aria-label="$t('common.moreFor', { name: gate.id })"
                />
              </template>
              <v-list density="compact">
                <v-list-item
                  prepend-icon="mdi-close"
                  :title="$t('hardware.forget')"
                  @click="onForgetKnownGate(gate.id)"
                />
              </v-list>
            </v-menu>
          </td>
        </tr>
        <EmptyRow :load="load" :empty="knownGates.length === 0" :colspan="3">
          {{ $t('hardware.knownEmpty') }}
        </EmptyRow>
      </tbody>
    </v-table>
  </v-card>

  <v-dialog
    :model-value="confirmingPowerOff"
    max-width="480"
    persistent
    :aria-label="$t('hardware.shutDownTitle')"
  >
    <v-card>
      <v-card-title>{{ $t('hardware.shutDownTitle') }}</v-card-title>
      <v-card-text v-if="!powerOffResults">
        {{ $t('hardware.shutDownText') }}
      </v-card-text>
      <v-card-text v-else>
        <div v-if="powerOffResults.length === 0">
          {{ $t('hardware.noneOnline') }}
        </div>
        <div v-for="r in powerOffResults" :key="r.gateId">
          <v-icon
            :icon="r.ok ? 'mdi-check' : 'mdi-alert'"
            :color="r.ok ? 'success' : 'error'"
            size="small"
          />
          {{ r.gateId }}:
          {{
            r.ok
              ? $t('hardware.shuttingDown')
              : r.error === 'refused'
                ? $t('hardware.powerOffRefused', { detail: r.detail })
                : $t('hardware.powerOffUnreachable')
          }}
        </div>
      </v-card-text>
      <v-card-actions>
        <v-spacer />
        <template v-if="!powerOffResults">
          <v-btn variant="text" @click="closePowerOff">
            {{ $t('common.cancel') }}
          </v-btn>
          <v-btn color="error" :loading="poweringOff" @click="onPowerOffAll">
            {{ $t('hardware.shutDown') }}
          </v-btn>
        </template>
        <v-btn v-else variant="text" @click="closePowerOff">
          {{ $t('common.close') }}
        </v-btn>
      </v-card-actions>
    </v-card>
  </v-dialog>

  <FormDialog
    v-model="gateDialogOpen"
    :title="$t('hardware.addGate')"
    :form="gateDraft"
    :save="onSaveGate"
    :saved="$t('hardware.added')"
    :save-text="$t('hardware.addGate')"
  >
    <v-text-field
      v-model="gateDraft.id"
      :label="$t('hardware.gateId')"
      :hint="$t('hardware.gateIdHint')"
      persistent-hint
      :rules="[required]"
      autofocus
    />
    <v-text-field
      v-model="gateDraft.name"
      :label="$t('hardware.nameOptional')"
    />
  </FormDialog>
</template>
