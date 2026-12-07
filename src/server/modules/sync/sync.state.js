const MAX_SYNC_ATTEMPTS = 5;
const CATALOG_PULL_INTERVAL_MS = 30 * 1000;
const CATALOG_SNAPSHOT_CACHE_TTL_MS = 5 * 1000;
const DEAD_LETTER_REPAIR_INTERVAL_MS = 60 * 1000;
const BACKOFF_STEPS_MS = [10000, 20000, 40000, 60000];

const inFlightSyncOpIds = new Set();

const state = {
  lastServerMutationAt: null,
  hasRepairedLegacyImages: false,
  lastTransfersDeltaAt: null,
  isUrgentTransferPushActive: false,
  isTransfersDeltaActive: false,
  lastSeenServerMutationAt: null,
  lastCatalogEtag: null,
  catalogSnapshotCache: null,
  lastDeadLetterRepairAt: 0,
  syncIntervalHandle: null,
  transfersDeltaIntervalHandle: null,
  isSyncCycleActive: false,
  pendingFollowUpSync: false,
  lastCatalogPull: 0,
  lastImageSync: 0,
  lastCatalogImportedAt: null,
  consecutiveConnectivityFailures: 0,
  nextAllowedConnectivityAttemptAt: 0,
  cachedCentralConnectivity: {
    checked_at: 0,
    online: false,
    reason: null,
    message: '',
    latency_ms: null,
    server_db_ms: null,
    last_mutation_at: null,
  },
};

function invalidateCatalogCache() {
  state.catalogSnapshotCache = null;
}

function touchServerMutation() {
  state.lastServerMutationAt = new Date().toISOString();
  state.catalogSnapshotCache = null;
  return state.lastServerMutationAt;
}

function getLastServerMutationAt() {
  return state.lastServerMutationAt;
}

function recordConnectivitySuccess() {
  state.consecutiveConnectivityFailures = 0;
  state.nextAllowedConnectivityAttemptAt = 0;
}

function recordConnectivityFailure() {
  state.consecutiveConnectivityFailures += 1;
  const idx = Math.min(state.consecutiveConnectivityFailures - 1, BACKOFF_STEPS_MS.length - 1);
  state.nextAllowedConnectivityAttemptAt = Date.now() + BACKOFF_STEPS_MS[idx];
}

function isCircuitOpen() {
  return state.consecutiveConnectivityFailures > 0 && Date.now() < state.nextAllowedConnectivityAttemptAt;
}

function getCircuitBreakerState() {
  const open = isCircuitOpen();
  return {
    open,
    consecutive_failures: state.consecutiveConnectivityFailures,
    next_retry_in_ms: open ? Math.max(0, state.nextAllowedConnectivityAttemptAt - Date.now()) : 0,
  };
}

module.exports = {
  MAX_SYNC_ATTEMPTS,
  CATALOG_PULL_INTERVAL_MS,
  CATALOG_SNAPSHOT_CACHE_TTL_MS,
  DEAD_LETTER_REPAIR_INTERVAL_MS,
  BACKOFF_STEPS_MS,
  inFlightSyncOpIds,
  state,
  invalidateCatalogCache,
  touchServerMutation,
  getLastServerMutationAt,
  recordConnectivitySuccess,
  recordConnectivityFailure,
  isCircuitOpen,
  getCircuitBreakerState,
};
