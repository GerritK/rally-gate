<script setup lang="ts">
import type { AvailableUpdate, UpdateState } from '@rally-gate/shared';
import { t, useConfirm } from '@rally-gate/ui';
import { computed, onMounted, ref } from 'vue';
import {
  fetchAvailableUpdate,
  followUpdate,
  goBack,
  startUpdate,
} from '../api/update';
import { serverVersion } from '../api/version';
import { eventName, versionName } from '../format';

/** A newer version to install, or the previous one to go back to. */
const state = defineModel<UpdateState>({ required: true });
const update = ref<AvailableUpdate | null>(null);
const confirm = useConfirm();

const progress = computed(() => state.value.progress);
const previous = computed(() => state.value.previous);

const follow = () => followUpdate((next) => (state.value = next));

onMounted(async () => {
  // Started in another tab, or before this page was reloaded.
  if (progress.value) return follow();
  update.value = await fetchAvailableUpdate();
});

async function onUpdate() {
  await startUpdate();
  await follow();
}

async function onBack() {
  if (!previous.value) return;
  const { version, events } = previous.value;
  const params = {
    version: versionName(version),
    running: versionName(serverVersion.value),
    events: events.map(eventName).join(', '),
  };
  const confirmed = await confirm({
    title: t('update.backTitle', params),
    text: t(
      events.length ? 'update.backTextEvents' : 'update.backText',
      params,
    ),
    confirmText: t('update.back', params),
  });
  if (!confirmed) return;
  await goBack();
  await follow();
}
</script>

<template>
  <v-card v-if="update || previous">
    <v-card-item>
      <v-card-title>
        {{
          update
            ? $t('update.available', { version: versionName(update.version) })
            : $t('app.version', { version: versionName(serverVersion) })
        }}
      </v-card-title>
      <v-card-subtitle v-if="update">
        {{ $t('update.running', { version: versionName(serverVersion) }) }}
      </v-card-subtitle>
    </v-card-item>
    <v-card-text v-if="update">
      <div
        v-if="update.changes.length > 0"
        class="rg-changes"
        role="region"
        tabindex="0"
        :aria-label="$t('update.changes')"
      >
        <ul class="pl-5">
          <li v-for="change in update.changes" :key="change">{{ change }}</li>
        </ul>
      </div>
      <p v-if="update.launcherTooOld" class="mt-4">
        {{ $t('update.byHand') }}
      </p>
      <v-alert
        v-if="state.error"
        type="error"
        variant="tonal"
        class="mt-4"
        :text="$t(`errors.${state.error.code}`, state.error.params ?? {})"
      />
    </v-card-text>
    <v-card-actions class="flex-wrap px-4 pb-4">
      <v-btn
        v-if="update?.launcherTooOld"
        variant="tonal"
        prepend-icon="mdi-open-in-new"
        :href="update.url"
        target="_blank"
        rel="noopener"
      >
        {{ $t('update.download') }}
      </v-btn>
      <v-btn
        v-else-if="update"
        variant="tonal"
        prepend-icon="mdi-update"
        @click="onUpdate"
      >
        {{ $t('update.start') }}
      </v-btn>
      <v-btn
        v-if="previous"
        variant="text"
        prepend-icon="mdi-history"
        @click="onBack"
      >
        {{ $t('update.back', { version: versionName(previous.version) }) }}
      </v-btn>
    </v-card-actions>
  </v-card>

  <v-overlay
    :model-value="!!progress"
    persistent
    class="align-center justify-center"
  >
    <v-card v-if="progress" class="pa-6" width="360" max-width="90vw">
      <p class="mb-4" role="status">
        {{
          $t(`update.steps.${progress.step}`, {
            version: versionName(progress.version),
          })
        }}
      </p>
      <!-- The theme's borders are opaque, and the track would follow them. -->
      <v-progress-linear
        color="primary"
        bg-opacity="0.25"
        height="8"
        rounded
        :aria-label="$t('update.progress')"
        :indeterminate="progress.step !== 'download'"
        :model-value="progress.percent"
      />
    </v-card>
  </v-overlay>
</template>

<style scoped>
.rg-changes {
  max-height: 14rem;
  overflow-y: auto;
}
</style>
