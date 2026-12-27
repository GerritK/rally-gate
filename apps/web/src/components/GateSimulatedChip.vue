<script setup lang="ts">
import type { Gate } from '../api/gates';

defineProps<{ gate: Gate }>();
</script>

<template>
  <!-- What a freshly installed gate runs until someone picks its decoder. -->
  <v-chip
    v-if="gate.capabilities === 'simulated'"
    v-tooltip:top="$t('gate.simulatedHint')"
    size="small"
    color="warning"
    prepend-icon="mdi-alert"
  >
    {{ $t('gate.simulated') }}
  </v-chip>
</template>
