<script setup lang="ts">
import { ApiErrorCode, type UpdateState } from '@rally-gate/shared';
import { LocaleMenu } from '@rally-gate/ui';
import { onMounted, onUnmounted, ref } from 'vue';
import { session } from '../api/auth';
import { ApiError } from '../api/client';
import {
  createEvent,
  fetchEventInfo,
  openEventCopy,
  switchEvent,
  switching,
  type EventInfo,
} from '../api/event';
import { fetchUpdateState } from '../api/update';
import { serverVersion } from '../api/version';
import NewEventDialog from '../components/NewEventDialog.vue';
import OpenFileButton from '../components/OpenFileButton.vue';
import RecentEvents from '../components/RecentEvents.vue';
import VersionInfo from '../components/VersionInfo.vue';
import { versionName } from '../format';
import { useOpenEvent } from '../open-event';

/**
 * The start screen, while no event is open: the organiser picks one, everyone
 * else waits here until it is open.
 */
const info = ref<EventInfo | null>(null);
const updateState = ref<UpdateState | null>(null);
const newDialog = ref(false);
let poll: ReturnType<typeof setInterval> | undefined;

async function load() {
  try {
    const next = await fetchEventInfo();
    if (next.file === null) {
      info.value = next;
      return;
    }
  } catch (err) {
    // A password login ends when an event opens, also if it is closed by now.
    if (
      !(err instanceof ApiError) ||
      (err.code !== ApiErrorCode.LOGIN_REQUIRED &&
        err.code !== ApiErrorCode.NO_EVENT_OPEN)
    ) {
      throw err;
    }
  }
  // Opened elsewhere: a click here would switch it for everyone. An own switch
  // knows better where to go.
  if (!switching.value) location.assign('/');
}

const onOpen = useOpenEvent();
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
  <v-alert
    v-if="!session?.role"
    type="info"
    variant="tonal"
    icon="mdi-timer-sand"
    class="rg-waiting"
    :title="$t('lobby.waitingTitle')"
    :text="$t('lobby.waitingText')"
  />

  <div v-else class="rg-start">
    <div class="rg-start-actions">
      <!-- The page's heading for a screen reader says the same. -->
      <div class="rg-wordmark" aria-hidden="true">
        <span class="text-primary">Rally&nbsp;</span
        ><span class="text-secondary">Gate</span>
      </div>
      <v-btn
        color="primary"
        prepend-icon="mdi-plus"
        class="justify-start"
        @click="newDialog = true"
      >
        {{ $t('lobby.new') }}
      </v-btn>
      <OpenFileButton
        variant="outlined"
        class="justify-start"
        @imported="onOpen"
      />
    </div>

    <section class="rg-start-events" :aria-label="$t('lobby.recent')">
      <h2 class="rg-start-title">{{ $t('lobby.recent') }}</h2>
      <v-alert
        v-if="updateState?.notStarted"
        type="error"
        variant="tonal"
        class="mx-4 mb-4"
        :text="
          $t('update.notStarted', {
            version: versionName(updateState.notStarted),
            running: versionName(serverVersion),
          })
        "
      />
      <v-alert
        v-if="info?.notOpened"
        type="error"
        variant="tonal"
        class="mx-4 mb-4"
        :text="$t(`errors.${info.notOpened.code}`, info.notOpened.params ?? {})"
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
      <template v-if="info">
        <RecentEvents
          v-if="info.events.length > 0"
          :events="info.events"
          @open="onOpen"
          @deleted="load"
        />
        <p v-else class="rg-empty">{{ $t('lobby.empty') }}</p>
      </template>
    </section>

    <div class="rg-start-version">
      <div class="rg-start-version-text">
        <VersionInfo v-if="updateState" v-model="updateState" />
      </div>
      <v-defaults-provider
        :defaults="{ VBtn: { variant: 'text', size: 'small' } }"
      >
        <LocaleMenu />
      </v-defaults-provider>
    </div>
  </div>

  <NewEventDialog
    v-model="newDialog"
    :create="(input) => switchEvent(() => createEvent(input), '/setup')"
  />
</template>

<style scoped>
.rg-waiting {
  max-width: 960px;
  margin-inline: auto;
}
.rg-start {
  display: grid;
  grid-template:
    'actions events' auto
    'version events' 1fr
    / 216px minmax(0, 1fr);
  min-height: 100dvh;
}
.rg-start-actions {
  grid-area: actions;
  display: flex;
  flex-direction: column;
  gap: 10px;
  padding: 20px 16px;
}
.rg-wordmark {
  margin-bottom: 10px;
  font-family: 'Barlow Condensed', sans-serif;
  font-size: 1.6rem;
  font-weight: 600;
  line-height: 1.2;
}
.rg-start-events {
  grid-area: events;
  border-inline-start: thin solid
    rgba(var(--v-border-color), var(--v-border-opacity));
}
.rg-start-title {
  margin: 0;
  padding: 24px 16px 16px;
  font-size: 1.1rem;
  font-weight: 600;
  line-height: 1.3;
}
.rg-start-version {
  grid-area: version;
  align-self: end;
  display: flex;
  align-items: end;
  padding: 16px;
}
.rg-start-version-text {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
}
@media (max-width: 599px) {
  .rg-start {
    grid-template:
      'actions' auto
      'events' auto
      'version' 1fr
      / minmax(0, 1fr);
  }
  .rg-start-events {
    border-inline-start: 0;
  }
}
</style>
