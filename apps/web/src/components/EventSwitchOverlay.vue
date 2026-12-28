<script setup lang="ts">
import { switching } from '../api/event';
</script>

<template>
  <v-overlay
    :model-value="!!switching"
    persistent
    class="align-center justify-center"
  >
    <v-card class="pa-6 d-flex align-center ga-4">
      <v-progress-circular indeterminate color="primary" />
      {{ switching }}
    </v-card>
  </v-overlay>
</template>
