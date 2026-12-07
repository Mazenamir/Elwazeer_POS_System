const { queueSyncOperation } = require('../../database/sync.helpers');
const {
  MAX_SYNC_ATTEMPTS,
  state,
  invalidateCatalogCache,
  touchServerMutation,
  getLastServerMutationAt,
  isCircuitOpen,
  getCircuitBreakerState,
} = require('./sync.state');
const {
  pruneSyncedQueue,
  resolveSupplierForSync,
  resolveSupplierId,
} = require('./sync.utils');
const { applyOperation } = require('./apply');
const {
  exportCatalogForBranch,
  exportCatalogWithMeta,
} = require('./catalog/catalog.export');
const {
  importCatalogIntoBranch,
  pullCatalogFromCentral,
} = require('./catalog/catalog.import');
const {
  exportTransfersDelta,
  importTransfersDeltaIntoBranch,
  pullTransfersDeltaFromCentral,
  pushUrgentTransferQueue,
} = require('./transfers.sync');
const {
  repairAndReviveDeadLetterOperations,
  runSync,
  checkCentralConnectivity,
  wipeBranchLocalData,
  runSyncCycle,
  startBackgroundSyncWorker,
} = require('./worker.sync');
const {
  getSyncStatus,
  getSyncDiagnostics,
  configureSyncServer,
  getDeadLetterQueue,
  requeueDeadLetter,
} = require('./admin.sync');

module.exports = {
  queueSyncOperation,
  applyOperation,
  getSyncStatus,
  runSync,
  pruneSyncedQueue,
  exportCatalogForBranch,
  exportCatalogWithMeta,
  invalidateCatalogCache,
  importCatalogIntoBranch,
  pullCatalogFromCentral,
  exportTransfersDelta,
  importTransfersDeltaIntoBranch,
  pullTransfersDeltaFromCentral,
  pushUrgentTransferQueue,
  touchServerMutation,
  getLastServerMutationAt,
  isCircuitOpen,
  getCircuitBreakerState,
  checkCentralConnectivity,
  runSyncCycle,
  wipeBranchLocalData,
  startBackgroundSyncWorker,
  getSyncDiagnostics,
  configureSyncServer,
  getDeadLetterQueue,
  requeueDeadLetter,
  repairAndReviveDeadLetterOperations,
  isSyncActive: () => state.isSyncCycleActive,
  MAX_SYNC_ATTEMPTS,
  resolveSupplierForSync,
  resolveSupplierId,
};
