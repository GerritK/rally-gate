<script setup lang="ts">
import type { AvailableUpdate, UpdateState } from '@rally-gate/shared';
import { t, useConfirm } from '@rally-gate/ui';
import { computed, onMounted, ref } from 'vue';
import { useDisplay } from 'vuetify';
import {
  fetchAvailableUpdate,
  followUpdate,
  goBack,
  startUpdate,
} from '../api/update';
import { serverVersion } from '../api/version';
import { eventName, versionName } from '../format';

/** The running version, with the way back to the previous one, and a newer one
 *  to install. */
const state = defineModel<UpdateState>({ required: true });
const update = ref<AvailableUpdate | null>(null);
const dialog = ref(false);
const confirm = useConfirm();
const { smAndDown } = useDisplay();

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
  <div class="text-body-small text-medium-emphasis">
    {{ $t('app.version', { version: versionName(serverVersion) }) }}
  </div>
  <v-btn
    v-if="previous"
    variant="text"
    size="x-small"
    class="rg-version-line text-medium-emphasis"
    @click="onBack"
  >
    {{ $t('update.back', { version: versionName(previous.version) }) }}
  </v-btn>
  <!-- Its place is kept: GitHub answers late, and nothing may move then. -->
  <div class="rg-version-update">
    <v-btn
      v-if="update"
      variant="text"
      color="info"
      prepend-icon="mdi-update"
      class="rg-version-line"
      @click="dialog = true"
    >
      {{
        $t('update.availableShort', { version: versionName(update.version) })
      }}
    </v-btn>
  </div>

  <v-dialog
    v-if="update"
    v-model="dialog"
    max-width="600"
    scrollable
    :fullscreen="smAndDown"
    :aria-label="
      $t('update.available', { version: versionName(update.version) })
    "
  >
    <v-card
      :title="$t('update.available', { version: versionName(update.version) })"
      :subtitle="$t('update.running', { version: versionName(serverVersion) })"
    >
      <v-card-text
        tabindex="0"
        role="region"
        :aria-label="$t('update.changes')"
      >
        <v-alert
          v-if="state.error"
          type="error"
          variant="tonal"
          class="mb-4"
          :text="$t(`errors.${state.error.code}`, state.error.params ?? {})"
        />
        <p v-if="update.launcherTooOld" class="mb-4">
          {{ $t('update.byHand') }}
        </p>
        <ul class="pl-5">
          <li v-for="change in update.changes" :key="change">{{ change }}</li>
        </ul>
      </v-card-text>
      <v-card-actions>
        <v-spacer />
        <v-btn variant="text" @click="dialog = false">
          {{ $t('common.cancel') }}
        </v-btn>
        <v-btn
          v-if="update.launcherTooOld"
          color="primary"
          prepend-icon="mdi-open-in-new"
          :href="update.url"
          target="_blank"
          rel="noopener"
        >
          {{ $t('update.download') }}
        </v-btn>
        <v-btn
          v-else
          color="primary"
          prepend-icon="mdi-update"
          @click="onUpdate"
        >
          {{ $t('update.start') }}
        </v-btn>
      </v-card-actions>
    </v-card>
  </v-dialog>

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
/* In line with the text above, not indented by the buttons' padding. */
.rg-version-line {
  align-self: flex-start;
  margin-inline-start: -8px;
  padding-inline: 8px;
}
.rg-version-update {
  min-height: 36px;
}
</style>
