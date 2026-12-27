<script setup lang="ts">
import { GATE_UPDATE_TIMEOUT_MS } from '@rally-gate/shared';
import { notify, useConfirm } from '@rally-gate/ui';
import { onUnmounted, ref, watch } from 'vue';
import { useI18n } from 'vue-i18n';

/** `version`: what the gate runs now; undefined while it doesn't answer. */
const props = defineProps<{ version?: string }>();

const { t, te } = useI18n();
const confirm = useConfirm();
const input = ref<HTMLInputElement>();
const sending = ref(false);
/** The version the update started from, while it installs. */
const from = ref<string>();
let givenUp: ReturnType<typeof setTimeout> | undefined;

// The page belongs to the version that served it.
watch(
  () => props.version,
  (version) => {
    if (from.value && version && version !== from.value) location.reload();
  },
);

async function send() {
  const file = input.value?.files?.[0];
  // Else picking the same file again fires no change event.
  const clear = () => input.value && (input.value.value = '');
  if (
    !file ||
    !(await confirm({
      title: t('update.title'),
      text: t('update.text', { file: file.name }),
      confirmText: t('update.confirm'),
    }))
  ) {
    clear();
    return;
  }
  sending.value = true;
  try {
    const response = await fetch('/api/update', {
      method: 'POST',
      headers: { 'Content-Type': 'application/octet-stream' },
      body: file,
    }).catch(() => null);
    if (!response) {
      notify(t('gateConfig.unreachable'), true);
      return;
    }
    const { error, detail } = await response.json();
    if (error) {
      notify(
        te(`update.error.${error}`)
          ? t(`update.error.${error}`)
          : t('update.notStarted', { detail: detail ?? error }),
        true,
      );
      return;
    }
    const version = props.version;
    from.value = version;
    givenUp = setTimeout(() => {
      from.value = undefined;
      notify(t('update.kept', { version }), true);
    }, GATE_UPDATE_TIMEOUT_MS);
  } catch {
    notify(t('ui.somethingWentWrong'), true);
  } finally {
    sending.value = false;
    clear();
  }
}

onUnmounted(() => clearTimeout(givenUp));
</script>

<template>
  <span v-if="from" class="text-caption px-2" role="status">
    <v-progress-circular indeterminate size="16" width="2" class="mr-2" />
    {{ t('update.installing') }}
  </span>
  <v-btn
    v-else
    variant="text"
    prepend-icon="mdi-update"
    :loading="sending"
    @click="input?.click()"
  >
    {{ t('update.button') }}
  </v-btn>
  <input ref="input" type="file" accept=".rgu" hidden @change="send" />
</template>
