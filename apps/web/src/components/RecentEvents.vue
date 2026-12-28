<script setup lang="ts">
import {
  currentLocale,
  notify,
  t,
  useChoice,
  useConfirm,
} from '@rally-gate/ui';
import { deleteEvent, downloadUrl, type EventFile } from '../api/event';
import { serverNow } from '../api/time';
import { eventName, parseDay, RALLY_STATUS_DISPLAY } from '../format';
import { lastUsed } from '../last-used';
import StatusChip from './StatusChip.vue';

/** The events folder's files, last used first: a click opens one. */
defineProps<{ events: EventFile[] }>();
const emit = defineEmits<{ open: [file: string]; deleted: [] }>();
const confirm = useConfirm();
const choose = useChoice();

const nameOf = (event: EventFile) => event.name ?? eventName(event.file);

const dateAndPlace = ({ date, location }: EventFile) =>
  [
    parseDay(date)?.toLocaleDateString(currentLocale(), {
      day: '2-digit',
      month: '2-digit',
      year: 'numeric',
    }),
    location,
  ]
    .filter(Boolean)
    .join(' · ');

async function onDelete(event: EventFile) {
  const { file, backups } = event;
  const name = nameOf(event);
  const options = {
    title: t('events.deleteTitle', { name }),
    text: t(backups ? 'events.deleteTextBackups' : 'events.deleteText'),
    confirmText: t('events.delete'),
    color: 'error' as const,
  };
  const choice = backups
    ? await choose({
        ...options,
        alternativeText: t('events.deleteWithBackups'),
      })
    : (await confirm(options)) && 'confirm';
  if (!choice) return;
  await deleteEvent(file, choice === 'alternative');
  notify(t('events.deleted', { name }));
  emit('deleted');
}
</script>

<template>
  <ul class="rg-recent">
    <li v-for="event in events" :key="event.file">
      <!-- Beside the menu, not around it: a button can't hold another. -->
      <v-list-item
        class="rg-recent-open"
        role="button"
        @click="emit('open', event.file)"
      >
        <div class="rg-recent-row">
          <div class="rg-recent-event">
            <div class="font-weight-medium text-truncate">
              {{ nameOf(event) }}
            </div>
            <div class="text-body-medium text-medium-emphasis text-truncate">
              {{ dateAndPlace(event) }}
            </div>
          </div>
          <StatusChip
            v-if="event.status"
            :display="RALLY_STATUS_DISPLAY[event.status]"
          />
          <span class="rg-recent-used text-body-medium text-medium-emphasis">
            {{
              lastUsed(
                new Date(event.modifiedAt),
                new Date(serverNow),
                currentLocale(),
              )
            }}
          </span>
        </div>
      </v-list-item>
      <v-menu>
        <template #activator="{ props: menu }">
          <v-btn
            v-bind="menu"
            icon="mdi-dots-vertical"
            size="small"
            variant="text"
            class="mx-2"
            :aria-label="$t('common.moreFor', { name: nameOf(event) })"
          />
        </template>
        <v-list density="compact">
          <v-list-item
            prepend-icon="mdi-download"
            :title="$t('events.download')"
            :href="downloadUrl(event.file)"
            download
          />
          <v-list-item
            prepend-icon="mdi-delete-outline"
            :title="$t('events.delete')"
            base-color="error"
            @click="onDelete(event)"
          />
        </v-list>
      </v-menu>
    </li>
  </ul>
</template>

<style scoped>
.rg-recent {
  list-style: none;
  padding: 0;
}
.rg-recent > li {
  display: flex;
  align-items: center;
  border-top: thin solid rgba(var(--v-border-color), var(--v-border-opacity));
}
/* The one most likely wanted. */
.rg-recent > li:first-child {
  background: rgb(var(--v-theme-surface-bright));
}
.rg-recent-open {
  flex: 1;
  min-width: 0;
  padding-block: 12px;
}
/* The highlighted row hides Vuetify's own focus tint. */
.rg-recent-open:focus-visible {
  outline: 2px solid currentColor;
  outline-offset: -2px;
}
.rg-recent-row {
  display: flex;
  align-items: center;
  gap: 4px 12px;
}
.rg-recent-event {
  flex: 1;
  min-width: 0;
}
.rg-recent-used {
  min-width: 5.5rem;
  text-align: end;
}
@media (max-width: 599px) {
  .rg-recent-row {
    flex-wrap: wrap;
  }
  .rg-recent-event {
    flex-basis: 100%;
  }
  .rg-recent-used {
    text-align: start;
  }
}
</style>
