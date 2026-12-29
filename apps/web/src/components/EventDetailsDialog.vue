<script setup lang="ts">
import { t } from '@rally-gate/ui';
import { ref } from 'vue';
import {
  fetchRallyInfo,
  saveRallyInfo,
  type RallyInfo,
} from '../api/rally-info';
import { isoDay, parseDay, required } from '../format';
import FormDialog from './FormDialog.vue';

/** Name, date and location of the open event. */
const dialog = ref(false);
const draft = ref<{ name: string; date: Date | null; location: string }>({
  name: '',
  date: null,
  location: '',
});

/** Loaded before it opens: FormDialog compares with what it opened with. */
async function open() {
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

defineExpose({ open });
</script>

<template>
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
