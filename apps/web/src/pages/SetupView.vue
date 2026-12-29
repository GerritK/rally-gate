<script setup lang="ts">
import { useLoad } from '../load';
import LoadedPage from '../components/LoadedPage.vue';
import { can } from '../api/auth';
import { RallyStatus, StageStatus } from '@rally-gate/shared';
import { ref, useTemplateRef } from 'vue';
import { useDisplay } from 'vuetify';
import { fetchEntries } from '../api/entries';
import { fetchEntryClasses } from '../api/entry-classes';
import { fetchGateAssignments } from '../api/gate-assignments';
import { fetchGates } from '../api/gates';
import {
  changeRallyStatus,
  fetchRallyInfo,
  rallyInfo,
  rallyStatus,
} from '../api/rally-info';
import { fetchStages } from '../api/stages';
import { serverNow } from '../api/time';
import EventDetailsDialog from '../components/EventDetailsDialog.vue';
import StatusChip from '../components/StatusChip.vue';
import {
  dateAndPlace,
  isOnline,
  isReady,
  RALLY_STATUS_DISPLAY,
} from '../format';
import { preStartCheck, type CheckFinding } from '../pre-start-check';
import { notify, t, useConfirm } from '@rally-gate/ui';

const confirm = useConfirm();
const { smAndDown } = useDisplay();
/** Null until Start rally is pressed: the check runs on the data as it is
 *  then, not as it was when the page opened. */
const findings = ref<CheckFinding[] | null>(null);
const changing = ref(false);
const details = useTemplateRef('details');

async function changeStatus(
  action: 'start' | 'close' | 'reopen',
  done: string,
) {
  changing.value = true;
  try {
    await changeRallyStatus(action);
    findings.value = null;
    notify(t(done));
  } finally {
    changing.value = false;
  }
}

async function onStart() {
  const [stages, assignments, gates, entries, classes] = await Promise.all([
    fetchStages(),
    fetchGateAssignments(),
    fetchGates(),
    fetchEntries(),
    fetchEntryClasses(),
  ]);
  findings.value = preStartCheck({
    stages,
    assignments,
    gates: gates.map((g) => ({
      id: g.id,
      name: g.name,
      online: isOnline(g, serverNow.value),
      ready: isReady(g, serverNow.value),
      simulated: g.capabilities === 'simulated',
    })),
    entries,
    anyClass: classes.length > 0,
  });
}

/** Names the stages it closes; the server refuses while a car is on one. */
async function onClose() {
  const open = (await fetchStages())
    .filter((s) => s.status === StageStatus.ACTIVE)
    .map((s) => s.id);
  const ok = await confirm({
    title: t('rally.closeTitle'),
    text: [
      open.length > 0 && t('rally.closesStages', { stages: open.join(', ') }),
      t('rally.closeText'),
    ]
      .filter(Boolean)
      .join(' '),
    confirmText: t('rally.close'),
    color: 'error',
  });
  if (ok) return changeStatus('close', 'rally.closedNotice');
}

async function onReopen() {
  const ok = await confirm({
    title: t('rally.reopenTitle'),
    text: t('rally.reopenText'),
    confirmText: t('rally.reopen'),
  });
  if (ok) return changeStatus('reopen', 'rally.reopenedNotice');
}

const load = useLoad(fetchRallyInfo);
</script>

<template>
  <LoadedPage :load="load">
    <v-card class="mb-6">
      <v-card-item>
        <v-card-title>{{ $t('rally.title') }}</v-card-title>
        <template #append>
          <StatusChip :display="RALLY_STATUS_DISPLAY[rallyStatus]" />
          <v-menu v-if="rallyStatus === RallyStatus.CLOSED && can('setup')">
            <template #activator="{ props: menu }">
              <v-btn
                v-bind="menu"
                icon="mdi-dots-vertical"
                variant="text"
                size="small"
                class="ml-2"
                :aria-label="$t('common.moreActions')"
              />
            </template>
            <v-list density="compact">
              <v-list-item
                prepend-icon="mdi-lock-open-variant-outline"
                :title="$t('rally.reopen')"
                @click="onReopen"
              />
            </v-list>
          </v-menu>
        </template>
      </v-card-item>
      <v-card-text class="d-flex flex-wrap align-center ga-4">
        <span class="flex-1-1">{{ $t(`rally.hint.${rallyStatus}`) }}</span>
        <v-btn
          v-if="rallyStatus === RallyStatus.SETUP && can('setup')"
          color="success"
          variant="outlined"
          prepend-icon="mdi-play"
          @click="onStart"
        >
          {{ $t('rally.start') }}
        </v-btn>
        <v-btn
          v-else-if="rallyStatus === RallyStatus.RUNNING && can('setup')"
          color="error"
          variant="outlined"
          prepend-icon="mdi-flag-checkered"
          :loading="changing"
          @click="onClose"
        >
          {{ $t('rally.close') }}
        </v-btn>
      </v-card-text>
    </v-card>

    <v-dialog
      :model-value="!!findings"
      max-width="600"
      :aria-label="$t('rally.checkTitle')"
      :fullscreen="smAndDown"
      @update:model-value="findings = null"
    >
      <v-card v-if="findings" :title="$t('rally.checkTitle')">
        <v-card-text>
          <p v-if="findings.length === 0">{{ $t('rally.checkClean') }}</p>
          <v-alert
            v-for="f in findings"
            :key="f.key + JSON.stringify(f.params)"
            :type="f.error ? 'error' : 'warning'"
            variant="tonal"
            density="compact"
            class="mb-2"
          >
            {{ $t(`rally.check.${f.key}`, f.params) }}
          </v-alert>
          <p class="text-body-2 text-medium-emphasis mt-4">
            {{ $t('rally.startText') }}
          </p>
        </v-card-text>
        <v-card-actions>
          <v-spacer />
          <v-btn variant="text" @click="findings = null">
            {{ $t('common.cancel') }}
          </v-btn>
          <v-btn
            color="success"
            variant="flat"
            :loading="changing"
            :disabled="findings.some((f) => f.error)"
            @click="changeStatus('start', 'rally.startedNotice')"
          >
            {{
              findings.length > 0 && !findings.some((f) => f.error)
                ? $t('rally.startAnyway')
                : $t('rally.start')
            }}
          </v-btn>
        </v-card-actions>
      </v-card>
    </v-dialog>

    <EventDetailsDialog ref="details" />

    <div class="rg-setup-tiles">
      <v-card
        prepend-icon="mdi-pencil-outline"
        v-bind="
          can('setup')
            ? { tag: 'button', type: 'button', onClick: () => details?.open() }
            : {}
        "
      >
        <v-card-title>{{ $t('events.details') }}</v-card-title>
        <v-card-text v-if="rallyInfo">
          {{
            [rallyInfo.name, dateAndPlace(rallyInfo)]
              .filter(Boolean)
              .join(' · ')
          }}
        </v-card-text>
      </v-card>
      <v-card to="/setup/stages" prepend-icon="mdi-flag-checkered">
        <v-card-title>{{ $t('stages.title') }}</v-card-title>
        <v-card-text>{{ $t('setup.stagesHint') }}</v-card-text>
      </v-card>
      <v-card to="/setup/classes" prepend-icon="mdi-shape-outline">
        <v-card-title>{{ $t('classes.classes') }}</v-card-title>
        <v-card-text>{{ $t('setup.classesHint') }}</v-card-text>
      </v-card>
      <v-card to="/setup/start" prepend-icon="mdi-sort-numeric-ascending">
        <v-card-title>{{ $t('setup.start') }}</v-card-title>
        <v-card-text>{{ $t('setup.startHint') }}</v-card-text>
      </v-card>
      <v-card to="/setup/scoring" prepend-icon="mdi-calculator-variant-outline">
        <v-card-title>{{ $t('setup.scoring') }}</v-card-title>
        <v-card-text>{{ $t('setup.scoringHint') }}</v-card-text>
      </v-card>
      <v-card to="/setup/display" prepend-icon="mdi-palette-outline">
        <v-card-title>{{ $t('displaySetup.title') }}</v-card-title>
        <v-card-text>{{ $t('setup.displayHint') }}</v-card-text>
      </v-card>
      <v-card
        v-if="can('setup')"
        to="/setup/access"
        prepend-icon="mdi-key-chain"
      >
        <v-card-title>{{ $t('access.title') }}</v-card-title>
        <v-card-text>{{ $t('access.hint') }}</v-card-text>
      </v-card>
    </div>
  </LoadedPage>
</template>

<style scoped>
/* Tiles of equal height, 16px apart like every card (v-row's gutters
   don't add up to that). */
.rg-setup-tiles {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 16px;
}
/* The one tile that opens a dialog: a button centres its content. */
.rg-setup-tiles > button {
  display: flex;
  flex-direction: column;
  align-items: stretch;
  text-align: start;
}
@media (max-width: 599px) {
  .rg-setup-tiles {
    grid-template-columns: minmax(0, 1fr);
  }
}
</style>
