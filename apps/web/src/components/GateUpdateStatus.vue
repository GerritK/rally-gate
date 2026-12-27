<script setup lang="ts">
import { gateUpdateVerdict, type GateUpdates } from '@rally-gate/shared';
import { REPO_URL } from '@rally-gate/ui';
import { computed } from 'vue';
import type { Gate } from '../api/gates';

/** One line: how this gate's update is going, or why it can't take one here. */
const props = defineProps<{ gate: Gate; updates: GateUpdates | null }>();

const RUN = {
  waiting: { icon: 'mdi-timer-sand', color: undefined },
  sending: { icon: 'mdi-upload', color: 'info' },
  restarting: { icon: 'mdi-restart', color: 'info' },
  updated: { icon: 'mdi-check', color: 'success' },
  failed: { icon: 'mdi-alert', color: 'error' },
  skipped: { icon: 'mdi-minus-circle-outline', color: undefined },
} as const;

const line = computed(() => {
  const offer = props.updates?.offer;
  if (!offer) return null;
  const verdict = gateUpdateVerdict(props.gate, offer);
  const run = props.updates?.gates.find((g) => g.gateId === props.gate.id);
  // A gate that failed and got there after all only needs its version.
  if (run && (verdict !== 'upToDate' || run.status === 'updated')) {
    return {
      ...RUN[run.status],
      key: run.error
        ? `gateUpdate.error.${run.error}`
        : `gateUpdate.${run.status}`,
    };
  }
  if (verdict === 'update' || verdict === 'upToDate') return null;
  return {
    icon: 'mdi-information-outline',
    color: undefined,
    key: `gateUpdate.${verdict}`,
    command:
      verdict === 'needsInstaller'
        ? `curl -fsSL ${REPO_URL}/releases/download/${offer.version}/install-gate-pi.sh | bash`
        : undefined,
  };
});
</script>

<template>
  <div v-if="line" class="text-caption text-wrap mt-1 rg-update" role="status">
    <v-icon :icon="line.icon" :color="line.color" size="small" />
    {{ $t(line.key, { version: updates?.offer?.version }) }}
    <code v-if="line.command" class="d-block">{{ line.command }}</code>
  </div>
</template>

<style scoped>
.rg-update {
  max-width: 360px;
}
.rg-update code {
  overflow-wrap: anywhere;
  user-select: all;
}
</style>
