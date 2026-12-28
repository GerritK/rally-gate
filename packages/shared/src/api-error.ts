/**
 * Why rally-server refused a request. Each value is a message key
 * (`errors.<value>`) in `apps/web`, which shows that text instead of the
 * English `message` — that one is for logs, curl and the seed script.
 */
export enum ApiErrorCode {
  ENTRY_NOT_FOUND = 'entryNotFound',
  START_NUMBER_TAKEN = 'startNumberTaken',
  ENTRY_OUT_OF_EVENT = 'entryOutOfEvent',
  CLASS_NOT_FOUND = 'classNotFound',
  CLASS_EXISTS = 'classExists',
  STAGE_NOT_FOUND = 'stageNotFound',
  STAGE_EXISTS = 'stageExists',
  STAGE_NUMBER_TAKEN = 'stageNumberTaken',
  STAGE_STARTED_NO_EDIT = 'stageStartedNoEdit',
  STAGE_STARTED_NO_DELETE = 'stageStartedNoDelete',
  STAGE_NOT_STARTED = 'stageNotStarted',
  STAGE_CLOSED = 'stageClosed',
  /** `params.conflictingStageIds`: activating with `force` closes them. */
  OTHER_STAGE_ACTIVE = 'otherStageActive',
  START_ORDER_FROZEN = 'startOrderFrozen',
  COMBINED_GATE_CLASH = 'combinedGateClash',
  INVALID_GATE_ID = 'invalidGateId',
  GATE_IN_STARTED_STAGE = 'gateInStartedStage',
  /** `params.assignmentCount`: deleting with `force` removes them too. */
  GATE_HAS_ASSIGNMENTS = 'gateHasAssignments',
  CLOSE_STAGE_BEFORE_POWER_OFF = 'closeStageBeforePowerOff',
  /** Accepted or rejected meanwhile, or the server restarted. */
  GATE_NOT_WAITING = 'gateNotWaiting',
  /** No address or no key yet: the gate never logged in to this server. */
  GATE_NOT_CONFIGURABLE = 'gateNotConfigurable',
  CLOSE_STAGE_BEFORE_UPDATE = 'closeStageBeforeUpdate',
  /** `params.gate`: one of the stage's gates, for 5 minutes at most. */
  GATE_UPDATING = 'gateUpdating',
  /** A development build, or nothing for this gate's board. */
  NO_UPDATE_FILE = 'noUpdateFile',
  STAGE_RUN_NOT_FOUND = 'stageRunNotFound',
  FINISH_NOT_AFTER_START = 'finishNotAfterStart',
  INVALID_TIME = 'invalidTime',
  ATTEMPT_ALREADY_COUNTS = 'attemptAlreadyCounts',
  /** `params.blockingAttempt`: the attempt to void first. */
  OTHER_ATTEMPT_COUNTS = 'otherAttemptCounts',
  RUN_NOT_FINISHABLE = 'runNotFinishable',
  RUN_STARTS_IN_FUTURE = 'runStartsInFuture',
  /** DNF only on an open run: not finished, voided or DNF already. */
  RUN_NOT_DNFABLE = 'runNotDnfable',
  /** DNF, DNS and their undo stop when the stage closes. */
  STAGE_ALREADY_CLOSED = 'stageAlreadyClosed',
  DNS_ON_SHAKEDOWN = 'dnsOnShakedown',
  /** Countdowns run only on an active stage. */
  STAGE_NOT_ACTIVE = 'stageNotActive',
  NOT_MANUAL_START = 'notManualStart',
  ENTRY_ALREADY_STARTING = 'entryAlreadyStarting',
  COUNTDOWN_NOT_CANCELLABLE = 'countdownNotCancellable',
  /** Timetable stages only: Delay and New slot. */
  NOT_TIMETABLE_START = 'notTimetableStart',
  /** First start and interval are what a posted list shows: unfreeze first. */
  TIMETABLE_FROZEN = 'timetableFrozen',
  NO_FIRST_START = 'noFirstStart',
  SLOTS_ON_SHAKEDOWN = 'slotsOnShakedown',
  /** The car left on its slot: a new slot would rewrite its start time. */
  SLOT_ALREADY_LEFT = 'slotAlreadyLeft',
  NO_JUMP_START = 'noJumpStart',
  PASSING_NOT_WAITING = 'passingNotWaiting',
  PASSING_NOT_TIMEABLE = 'passingNotTimeable',
  PENALTY_NOT_FOUND = 'penaltyNotFound',
  PENALTY_TYPE_NOT_FOUND = 'penaltyTypeNotFound',
  PENALTY_TYPE_EXISTS = 'penaltyTypeExists',
  PENALTY_TIERS_INVALID = 'penaltyTiersInvalid',
  TYPED_PENALTY_HAS_SECONDS = 'typedPenaltyHasSeconds',
  FREE_PENALTY_INCOMPLETE = 'freePenaltyIncomplete',
  EVENT_NAME_UNUSABLE = 'eventNameUnusable',
  EVENT_FILE_EXISTS = 'eventFileExists',
  EVENT_FILE_NOT_FOUND = 'eventFileNotFound',
  EVENT_FIXED_BY_CONFIG = 'eventFixedByConfig',
  CLOSE_STAGE_BEFORE_SWITCH = 'closeStageBeforeSwitch',
  EVENT_IS_OPEN = 'eventIsOpen',
  /** `params.version`: the one that last opened the file. */
  EVENT_NEEDS_NEWER_VERSION = 'eventNeedsNewerVersion',
  /** `params.copy`: the copy from before that version, which opens here. */
  EVENT_NEEDS_NEWER_VERSION_OR_COPY = 'eventNeedsNewerVersionOrCopy',
  /** `params.reason`: the copy before a new version opens it. */
  EVENT_COPY_FAILED = 'eventCopyFailed',
  NO_EVENT_OPEN = 'noEventOpen',
  /** `params.maxMb`. */
  IMPORT_TOO_LARGE = 'importTooLarge',
  IMPORT_NOT_AN_EVENT = 'importNotAnEvent',
  KNOWN_HARDWARE_STANDALONE_ONLY = 'knownHardwareStandaloneOnly',
  LOCKED_WHILE_RUNNING = 'lockedWhileRunning',
  LOCKED_WHILE_CLOSED = 'lockedWhileClosed',
  START_RALLY_FIRST = 'startRallyFirst',
  /** `params.status`: the rally's current one. */
  RALLY_STATUS_INVALID = 'rallyStatusInvalid',
  /** `params.count`: cars still on stage. */
  CARS_ON_STAGE = 'carsOnStage',
  LOGIN_REQUIRED = 'loginRequired',
  ROLE_NOT_ALLOWED = 'roleNotAllowed',
  STAGE_NOT_YOURS = 'stageNotYours',
  INVITATION_INVALID = 'invitationInvalid',
  PASSWORD_WRONG = 'passwordWrong',
  /** `params.seconds`: until the address may try again. */
  TOO_MANY_ATTEMPTS = 'tooManyAttempts',
  SETUP_LINK_INVALID = 'setupLinkInvalid',
  INVITATION_NOT_FOUND = 'invitationNotFound',
  DEVICE_NOT_FOUND = 'deviceNotFound',
  FOREIGN_ORIGIN = 'foreignOrigin',
  /** `params.file`: the event the lobby would continue with. */
  UPDATE_WHILE_RUNNING = 'updateWhileRunning',
  UPDATE_WHILE_STAGE_ACTIVE = 'updateWhileStageActive',
  UPDATE_NOT_AVAILABLE = 'updateNotAvailable',
  UPDATE_DOWNLOAD_FAILED = 'updateDownloadFailed',
  /** The file doesn't match the signed `release.json`. */
  UPDATE_NOT_GENUINE = 'updateNotGenuine',
  /** `params.reason`: unpacking or writing to disk. */
  UPDATE_INSTALL_FAILED = 'updateInstallFailed',
}

/**
 * The body of every refusal the server raises itself. Validation-pipe 400s
 * and 500s carry no `code`; they show their `message` as it is.
 */
export interface ApiErrorBody {
  code: ApiErrorCode;
  message: string;
  /** Named values for the translated text, and data a page acts on. */
  params?: Record<string, unknown>;
}
