<script setup lang="ts">
import { ApiErrorCode, type UpdateState } from '@rally-gate/shared';
import { onMounted, onUnmounted, ref } from 'vue';
import { session } from '../api/auth';
import { ApiError } from '../api/client';
import {
  createEvent,
  fetchEventInfo,
  openEventCopy,
  switchEvent,
  type EventInfo,
} from '../api/event';
import { fetchUpdateState } from '../api/update';
import { serverVersion } from '../api/version';
import EventSwitchOverlay from '../components/EventSwitchOverlay.vue';
import EventTable from '../components/EventTable.vue';
import ImportEventButton from '../components/ImportEventButton.vue';
import NewEventDialog from '../components/NewEventDialog.vue';
import UpdateCard from '../components/UpdateCard.vue';
import { eventName, versionName } from '../format';
import { useOpenEvent } from '../open-event';

/**
 * The standalone package's first start, before any event is open: the
 * organiser picks one, everyone else waits here until it is open.
 */
const info = ref<EventInfo | null>(null);
const updateState = ref<UpdateState | null>(null);
const newDialog = ref(false);
let poll: ReturnType<typeof setInterval> | undefined;

async function load() {
  info.value = await fetchEventInfo();
}

const open = useOpenEvent();
const onOpen = (file: string) => open(file, '/live');
const onOpenCopy = (file: string) =>
  switchEvent(() => openEventCopy(file), '/live');

/** Anything but "no event open" means the organiser has picked one. */
async function checkOpen() {
  try {
    await fetchEventInfo();
  } catch (err) {
    if (err instanceof ApiError && err.code === ApiErrorCode.NO_EVENT_OPEN) {
      return;
    }
    if (!(err instanceof ApiError)) return; // restarting
  }
  location.assign('/');
}

// A file copied into the folder shows up with the window open, and at once
// on coming back to it.
const onFocus = () => void load();

onMounted(() => {
  if (session.value?.role) {
    window.addEventListener('focus', onFocus);
    poll = setInterval(onFocus, 5000);
    return Promise.all([
      load(),
      fetchUpdateState().then((state) => (updateState.value = state)),
    ]);
  }
  poll = setInterval(() => void checkOpen(), 3000);
});

onUnmounted(() => {
  window.removeEventListener('focus', onFocus);
  clearInterval(poll);
});
</script>

<template>
  <div class="rg-lobby">
    <v-alert
      v-if="!session?.role"
      type="info"
      variant="tonal"
      icon="mdi-timer-sand"
      :title="$t('lobby.waitingTitle')"
      :text="$t('lobby.waitingText')"
    />

    <v-card v-else-if="info">
      <v-card-item>
        <v-card-title>{{ $t('lobby.title') }}</v-card-title>
        <template #append>
          <div class="d-flex flex-wrap align-center ga-2">
            <ImportEventButton variant="tonal" @imported="load" />
            <v-btn
              variant="tonal"
              prepend-icon="mdi-plus"
              @click="newDialog = true"
            >
              {{ $t('setup.newEvent') }}
            </v-btn>
          </div>
        </template>
      </v-card-item>
      <v-card-text>
        <v-alert
          v-if="updateState?.notStarted"
          type="error"
          variant="tonal"
          class="mb-4"
          :text="
            $t('update.notStarted', {
              version: versionName(updateState.notStarted),
              running: versionName(serverVersion),
            })
          "
        />
        <v-alert
          v-if="info.notOpened"
          type="error"
          variant="tonal"
          class="mb-4"
          :text="
            $t(`errors.${info.notOpened.code}`, info.notOpened.params ?? {})
          "
        >
          <template
            v-if="
              info.last &&
              info.notOpened.code ===
                ApiErrorCode.EVENT_NEEDS_NEWER_VERSION_OR_COPY
            "
            #append
          >
            <v-btn variant="tonal" @click="onOpenCopy(info.last)">
              {{ $t('events.openCopy') }}
            </v-btn>
          </template>
        </v-alert>
        <p :class="{ 'mb-4': info.last }">{{ $t('lobby.hint') }}</p>
        <v-btn
          v-if="info.last"
          color="primary"
          size="large"
          prepend-icon="mdi-play"
          block
          @click="onOpen(info.last)"
        >
          {{ $t('lobby.continue', { name: eventName(info.last) }) }}
        </v-btn>
      </v-card-text>
      <EventTable
        v-if="info.events.length > 0"
        :events="info.events"
        :open-file="null"
        @open="onOpen"
        @deleted="load"
      />
    </v-card>

    <!-- Last, because GitHub answers late: nothing above may move then. -->
    <UpdateCard v-if="updateState" v-model="updateState" />
  </div>

  <NewEventDialog
    v-model="newDialog"
    :create="(input) => switchEvent(() => createEvent(input), '/setup')"
  />
  <EventSwitchOverlay />
</template>

<style scoped>
.rg-lobby {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: 16px;
  max-width: 960px;
  margin-inline: auto;
}
</style>
