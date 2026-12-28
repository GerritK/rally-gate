<script setup lang="ts">
import { t } from '@rally-gate/ui';
import { ref } from 'vue';
import { closeEvent, downloadUrl } from '../api/event';
import {
  fetchRallyInfo,
  saveRallyInfo,
  type RallyInfo,
} from '../api/rally-info';
import { isoDay, parseDay, required } from '../format';
import FormDialog from './FormDialog.vue';

/** The open event's name in the app bar, and what concerns the event as a
 *  whole behind it. For the organiser. */
const props = defineProps<{
  name: string;
  /** Null when config fixes the event: nothing to download or close then. */
  file: string | null;
}>();

const dialog = ref(false);
const draft = ref<{ name: string; date: Date | null; location: string }>({
  name: '',
  date: null,
  location: '',
});

/** Loaded before it opens: FormDialog compares with what it opened with. */
async function onDetails() {
  const info = await fetchRallyInfo();
  draft.value = {
    name: info?.name ?? '',
    date: parseDay(info?.date),
    location: info?.location ?? '',
  };
  dialog.value = true;
}

const save = (): Promise<RallyInfo> => {
  const { name, date, location } = draft.value;
  return saveRallyInfo({ name, date: date && isoDay(date), location });
};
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
        @click="onDetails"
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

  <FormDialog
    v-model="dialog"
    :title="t('events.details')"
    :form="draft"
    :save="save"
    :saved="t('setup.rallySaved')"
  >
    <v-text-field
      v-model="draft.name"
      :label="t('setup.rallyName')"
      :rules="[required]"
      autofocus
    />
    <v-date-input
      v-model="draft.date"
      :label="t('setup.dateOptional')"
      clearable
    />
    <v-text-field
      v-model="draft.location"
      :label="t('setup.locationOptional')"
    />
  </FormDialog>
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
