<script setup lang="ts">
import { t } from '@rally-gate/ui';
import { useTemplateRef } from 'vue';
import { closeEvent, downloadUrl } from '../api/event';
import EventDetailsDialog from './EventDetailsDialog.vue';

/** The open event's name in the app bar, and what concerns the event as a
 *  whole behind it. For the organiser. */
const props = defineProps<{
  name: string;
  /** Null when config fixes the event: nothing to download or close then. */
  file: string | null;
}>();

const details = useTemplateRef('details');
</script>

<template>
  <v-menu>
    <template #activator="{ props: menu }">
      <v-btn
        v-bind="menu"
        variant="text"
        append-icon="mdi-chevron-down"
        class="rg-event-menu"
      >
        <span class="text-truncate">{{ props.name }}</span>
      </v-btn>
    </template>
    <v-list density="comfortable">
      <v-list-item
        prepend-icon="mdi-pencil-outline"
        :title="t('events.details')"
        @click="details?.open()"
      />
      <template v-if="props.file">
        <v-list-item
          prepend-icon="mdi-download"
          :title="t('events.downloadCopy')"
          :href="downloadUrl(props.file)"
          download
        />
        <v-divider class="my-2" />
        <v-list-item
          prepend-icon="mdi-close"
          :title="t('events.close')"
          @click="closeEvent(props.name)"
        />
      </template>
    </v-list>
  </v-menu>

  <EventDetailsDialog ref="details" />
</template>

<style scoped>
.rg-event-menu {
  max-width: 100%;
  padding-inline: 8px;
  font: inherit;
  letter-spacing: inherit;
}
.rg-event-menu :deep(.v-btn__content) {
  min-width: 0;
}
</style>
