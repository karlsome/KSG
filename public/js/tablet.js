// ============================================================
// 🔐 AUTHENTICATION CHECK
// ============================================================

// Check if user is authenticated
(function checkAuthentication() {
  const authData = localStorage.getItem('tabletAuth');
  
  if (!authData) {
    // Not authenticated, redirect to login
    const urlParams = new URLSearchParams(window.location.search);
    const tabletName = urlParams.get('tabletName');
    
    if (tabletName) {
      window.location.href = `tablet-login.html?tabletName=${tabletName}`;
    } else {
      alert('タブレット名が指定されていません / Tablet name not specified');
    }
    return;
  }

  try {
    const auth = JSON.parse(authData);
    const authenticatedTablet = auth.tabletName || auth.tablet?.tabletName;
    
    // Get the tablet name from URL parameter
    const urlParams = new URLSearchParams(window.location.search);
    const urlTabletName = urlParams.get('tabletName');
    
    // 🔒 CRITICAL: Validate that URL tablet matches authenticated tablet
    // This prevents loading old auth data from localStorage when visiting a different tablet
    if (urlTabletName && authenticatedTablet && urlTabletName !== authenticatedTablet) {
      console.warn(`⚠️ Tablet mismatch! URL has "${urlTabletName}" but auth is for "${authenticatedTablet}"`);
      console.log('🔄 Clearing old auth and redirecting to login...');
      localStorage.removeItem('tabletAuth');
      window.location.href = `tablet-login.html?tabletName=${urlTabletName}`;
      return;
    }
    
    // Check if token is expired (12 hours)
    const loginTime = new Date(auth.loginTime);
    const now = new Date();
    const hoursSinceLogin = (now - loginTime) / (1000 * 60 * 60);
    
    if (hoursSinceLogin > 8760) {
      // Token expired, clear and redirect
      localStorage.removeItem('tabletAuth');
      if (authenticatedTablet) {
        window.location.href = `tablet-login.html?tabletName=${authenticatedTablet}`;
      } else {
        window.location.href = 'tablet-login.html';
      }
      return;
    }
    
    // Authentication valid, update UI with user info
    console.log('✅ Authenticated as:', auth.user.username);
    console.log('📱 Tablet:', auth.tablet.tabletName);
    
  } catch (err) {
    console.error('Error checking authentication:', err);
    localStorage.removeItem('tabletAuth');
    window.location.href = 'tablet-login.html';
  }
})();

// Manual logout — shows a confirmation dialog (user-initiated only)
function logoutTablet() {
  if (confirm('ログアウトしますか？ / Logout?')) {
    tabletDiag('logout_manual', {});
    const authData = localStorage.getItem('tabletAuth');
    let tabletName = null;
    if (authData) {
      const auth = JSON.parse(authData);
      tabletName = auth.tabletName || auth.tablet?.tabletName;
    }
    localStorage.removeItem('tabletAuth');

    if (tabletName) {
      window.location.href = `tablet-login.html?tabletName=${tabletName}`;
    } else {
      window.location.href = 'tablet-login.html';
    }
  }
}

// Forced logout — no confirmation, only called when token is genuinely expired
// or an admin has disabled the account. Never call this for network/server errors.
function forceLogoutTablet() {
  const authData = localStorage.getItem('tabletAuth');
  let tabletName = null;
  if (authData) {
    const auth = JSON.parse(authData);
    tabletName = auth.tabletName || auth.tablet?.tabletName;
  }
  localStorage.removeItem('tabletAuth');
  window.location.href = tabletName
    ? `tablet-login.html?tabletName=${tabletName}`
    : 'tablet-login.html';
}

// Key used to persist a failed submission so it can be retried after reload
const PENDING_SUBMISSION_KEY = 'tablet_pendingSubmission';

// ============================================================
// 🌐 WEBSOCKET CONNECTION
// ============================================================

// WebSocket connection to ksgServer
// SERVER_URL is now loaded from config.js as API_URL
const socket = io(API_URL);

// ============================================================
// 🩺 DIAGNOSTICS → server log (Render), for debugging 作業数 problems later
// ============================================================
// Sent over the socket so it needs no extra auth; socket.io buffers emits while
// offline and flushes on reconnect. Noisy events pass a throttle key so they log at
// most once per window, with a count of how many were suppressed.
const DIAG_THROTTLE_MS = 60 * 1000;
const DIAG_SNAPSHOT_MS = 60 * 1000;
const diagThrottle = new Map(); // key -> { lastSentAt, suppressed }
let diagLastVariablesAt = null; // when the last opcua_variables_update arrived
let diagLastProductionReading = null; // last raw reading of the production counter
let diagDisconnectedAt = null;

function diagTabletName() {
  try {
    const auth = JSON.parse(localStorage.getItem('tabletAuth') || 'null');
    return auth?.tablet?.tabletName || auth?.tabletName || '';
  } catch (e) {
    return '';
  }
}

function diagState() {
  const workCountInput = document.getElementById('workCount');
  return {
    start: seisanSuStartValue,
    current: currentSeisanSuValue,
    accum: accumulatedWorkCountBeforeReset,
    workCount: workCountInput ? workCountInput.value : null,
    pendingReset: pendingOpcReset
      ? { firstValue: pendingOpcReset.firstValue, readings: pendingOpcReset.readingKeys.size, heldMs: Date.now() - pendingOpcReset.firstSeenAt }
      : null,
    startTime: document.getElementById('startTime')?.value || '',
    prodVar: variableMappings.productionCount,
    kanbanVar: variableMappings.kanban,
    product: currentProductId || '',
    kanban: kenyokiRHKanbanValue,
    connected: socket.connected,
    lastVarsAgoS: diagLastVariablesAt ? Math.round((Date.now() - diagLastVariablesAt) / 1000) : null
  };
}

function tabletDiag(event, details = {}, throttleKey = null) {
  try {
    let suppressed = 0;
    if (throttleKey) {
      const now = Date.now();
      const entry = diagThrottle.get(throttleKey);
      if (entry && now - entry.lastSentAt < DIAG_THROTTLE_MS) {
        entry.suppressed += 1;
        return;
      }
      suppressed = entry ? entry.suppressed : 0;
      diagThrottle.set(throttleKey, { lastSentAt: now, suppressed: 0 });
    }
    socket.emit('tablet_diag', {
      event,
      tablet: diagTabletName(),
      at: new Date().toISOString(),
      details,
      suppressed,
      state: diagState()
    });
  } catch (e) {
    console.warn('tabletDiag failed:', e);
  }
}

let currentCompany = 'KSG'; // Default company
let currentFactory = ''; // Will be set from URL parameter
let currentEquipment = ''; // Will be set from tabletAuth data
let currentMasterRecordId = ''; // Store MongoDB _id of selected masterDB record
let currentProductId = ''; // Will be set from URL parameter or selection
let currentProductName = ''; // Store product name from masterDB
let currentProductLhRh = ''; // Store LH/RH from masterDB (no longer user-selectable)
let availableUsers = []; // Store available users
let kenyokiRHKanbanValue = null; // Store kenyokiRHKanban variable value
let currentNGGroup = null; // Store currently active NG group for this product
let seisanSuStartValue = null; // Starting value of seisanSu when work started
let currentSeisanSuValue = null; // Current seisanSu value
let accumulatedWorkCountBeforeReset = 0; // Accumulated work count preserved across OPC resets
let pendingOpcReset = null; // Unconfirmed counter drop: { firstValue, firstSeenAt, readingKeys }
let hasConfiguredProductionCounter = false; // Equipment config explicitly sets productionCountVariable
let hakoIresuValue = null; // Box quantity (収容数) from masterDB, shown in 合格数追加
let workTimerInterval = null; // Interval for updating work time
let workStartTime = null; // Timestamp when work started
let breakTimerInterval = null; // Interval for break timer
let breakStartTime = null; // Timestamp when break started
let troubleTimerInterval = null; // Interval for machine trouble timer
let troubleStartTime = null; // Timestamp when machine trouble started
let totalBreakHours = 0; // Total accumulated break time in hours
let totalTroubleHours = 0; // Total accumulated machine trouble time in hours
let currentTroubleOptions = []; // Trouble items assigned to this tablet
let currentTroubleName = ''; // Currently selected trouble name
let currentTroubleDetails = {}; // { [troubleName]: minutes }
let totalTroubleMinutes = 0; // Total accumulated trouble time in minutes

// 🆕 Equipment-specific OPC variable mappings (loaded dynamically)
let variableMappings = {
  kanban: '',                          // Clean default: Only set if equipment config has it
  productionCount: 'seisanSu',          // Default: For 作業数 calculation
  boxQuantity: 'hakoIresu'              // Default: For 合格数追加 display
};
let isManualProductSelectionMode = false; // Flag indicating equipment has no kanbanVariable
let equipmentProductsList = []; // Cached list of products for current equipment
let isEquipmentConfigLoaded = false; // Flag to track if config loaded
let isManualInputMode = false; // equipment.inputMode === 'manual' (検査台: no OPC, 品番 scan + 収容数 counting)
let manualWorkCount = 0; // 作業数 counted by hand / scans in manual input mode
const MANUAL_WORK_COUNT_KEY = 'tablet_manualWorkCount'; // tablet_ prefix → cleared on submit/reset
const IGNORED_KANBAN_NOISE_VALUES = new Set(['9999']);
const kanbanProductCache = new Map(); // entries: { product, cachedAt }
const KANBAN_CACHE_TTL_MS = 10 * 60 * 1000; // 10 minutes
const invalidKanbanCache = new Set();
let latestObservedKanbanValue = null;
let latestKanbanValidationRequestId = 0;
let tabletSessionSyncTimeout = null;
let tabletSessionSyncPromise = null;
let tabletSessionSyncQueuedOptions = null;
let tabletSessionHeartbeatInterval = null;
const TABLET_SESSION_HEARTBEAT_INTERVAL_MS = 15000;
let pendingKanbanConflict = null;
let ignoredIncomingKanbanForCurrentRecord = null;

function normalizeKanbanValue(rawValue) {
  if (rawValue === null || rawValue === undefined) {
    return null;
  }

  const stringValue = String(rawValue).replace(/\x00/g, '').trim();
  return stringValue ? stringValue : null;
}

function isIgnoredKanbanNoise(kanbanId) {
  const normalizedKanban = normalizeKanbanValue(kanbanId);
  return !!normalizedKanban && IGNORED_KANBAN_NOISE_VALUES.has(normalizedKanban);
}

function isUsableKanbanValue(kanbanId) {
  const normalizedKanban = normalizeKanbanValue(kanbanId);
  return !!normalizedKanban && !isIgnoredKanbanNoise(normalizedKanban);
}

function isProductNotFoundError(error) {
  return !!error && (error.isNotFound || error.status === 404);
}

function persistLastKnownKanban(kanbanId) {
  const normalizedKanban = normalizeKanbanValue(kanbanId);
  if (!isUsableKanbanValue(normalizedKanban)) {
    return null;
  }

  localStorage.setItem('tablet_lastKnownKanbanID', normalizedKanban);
  localStorage.setItem('tablet_kanbanID', normalizedKanban);
  return normalizedKanban;
}

function getLastKnownKanban() {
  const cachedKanban = normalizeKanbanValue(
    localStorage.getItem('tablet_lastKnownKanbanID') || localStorage.getItem('tablet_kanbanID')
  );

  return isUsableKanbanValue(cachedKanban) ? cachedKanban : null;
}

function getTabletSessionAuthContext() {
  try {
    const authData = localStorage.getItem('tabletAuth');
    if (!authData) return null;

    const auth = JSON.parse(authData);
    const token = auth?.token || '';
    const tabletName = auth?.tablet?.tabletName || auth?.tabletName || '';

    if (!token || !tabletName) {
      return null;
    }

    return { token, tabletName };
  } catch (error) {
    console.error('Failed to parse tablet auth context for session sync:', error);
    return null;
  }
}

function getTabletSelectedOperators() {
  const dropdownIds = ['poster1', 'poster2', 'poster3', 'poster4'];

  return dropdownIds
    .map(id => document.getElementById(id))
    .filter(select => select && select.value && select.selectedIndex > 0 && select.closest('.info-cell')?.style.display !== 'none')
    .map(select => select.value)
    .filter((value, index, values) => values.indexOf(value) === index)
    .slice(0, 4);
}

function hasUnsubmittedTabletData() {
  const startTimeValue = document.getElementById('startTime')?.value || '';
  return Boolean(workStartTime || startTimeValue);
}

function hasActiveTabletSession() {
  return hasUnsubmittedTabletData();
}

function getCurrentRecordKanban() {
  const currentKanban = normalizeKanbanValue(
    localStorage.getItem('tablet_kanbanID')
    || localStorage.getItem('tablet_lastKnownKanbanID')
    || kenyokiRHKanbanValue
  );

  return isUsableKanbanValue(currentKanban) ? currentKanban : null;
}

function closeKanbanConflictModal() {
  const modalOverlay = document.getElementById('kanbanConflictModalOverlay');
  if (modalOverlay) {
    modalOverlay.classList.remove('active');
  }
}

function resetKanbanConflictState(options = {}) {
  const { preserveIgnoredIncoming = false } = options;

  pendingKanbanConflict = null;
  if (!preserveIgnoredIncoming) {
    ignoredIncomingKanbanForCurrentRecord = null;
  }

  closeKanbanConflictModal();
}

function showKanbanConflictModal(conflict) {
  pendingKanbanConflict = conflict;

  const formatProductLabel = (productName, productId) => {
    const safeName = productName || '看板なし';
    return productId ? `${safeName} (${productId})` : safeName;
  };

  const previousKanban = document.getElementById('kanbanConflictPreviousKanban');
  const previousProduct = document.getElementById('kanbanConflictPreviousProduct');
  const incomingKanban = document.getElementById('kanbanConflictIncomingKanban');
  const incomingProduct = document.getElementById('kanbanConflictIncomingProduct');
  const modalOverlay = document.getElementById('kanbanConflictModalOverlay');

  if (previousKanban) {
    previousKanban.textContent = conflict.currentKanban || '-';
  }
  if (previousProduct) {
    previousProduct.textContent = formatProductLabel(conflict.currentProductName, conflict.currentProductId);
  }
  if (incomingKanban) {
    incomingKanban.textContent = conflict.incomingKanban || '-';
  }
  if (incomingProduct) {
    incomingProduct.textContent = formatProductLabel(conflict.incomingProductName, conflict.incomingProductId);
  }
  if (modalOverlay) {
    modalOverlay.classList.add('active');
  }
}

function continueEditingCurrentKanban() {
  if (pendingKanbanConflict?.incomingKanban) {
    ignoredIncomingKanbanForCurrentRecord = pendingKanbanConflict.incomingKanban;
  }

  const retainedKanban = pendingKanbanConflict?.currentKanban;
  resetKanbanConflictState({ preserveIgnoredIncoming: true });
  console.warn(`⚠️ Keeping current unsubmitted data on original kanban: ${retainedKanban || 'unknown'}`);
}

async function submitCurrentKanbanData() {
  const retainedKanban = pendingKanbanConflict?.currentKanban;
  resetKanbanConflictState();
  console.log(`📤 Submitting current tablet data for original kanban: ${retainedKanban || 'unknown'}`);
  await sendData();
}

function handleIncomingKanbanConflict(product, incomingKanban) {
  if (!hasUnsubmittedTabletData()) {
    resetKanbanConflictState();
    return false;
  }

  const currentKanban = getCurrentRecordKanban();
  if (!currentKanban || currentKanban === incomingKanban) {
    resetKanbanConflictState();
    return false;
  }

  if (ignoredIncomingKanbanForCurrentRecord === incomingKanban) {
    return true;
  }

  const nextConflict = {
    currentKanban,
    currentProductName: currentProductName || document.getElementById('productNameDisplay')?.textContent || '',
    currentProductId,
    incomingKanban,
    incomingProductName: product?.['製品名'] || '',
    incomingProductId: product?.品番 || ''
  };

  if (
    pendingKanbanConflict
    && pendingKanbanConflict.currentKanban === nextConflict.currentKanban
    && pendingKanbanConflict.incomingKanban === nextConflict.incomingKanban
  ) {
    showKanbanConflictModal(nextConflict);
    return true;
  }

  console.warn(`⚠️ Different valid kanban detected while current data is still unsubmitted: ${currentKanban} -> ${incomingKanban}`);
  showKanbanConflictModal(nextConflict);
  return true;
}

function buildTabletSessionPayload() {
  if (!hasActiveTabletSession()) {
    return null;
  }

  const startTimeValue = document.getElementById('startTime')?.value || '';
  const workCountValue = parseInt(document.getElementById('workCount')?.value, 10) || 0;
  const passCountValue = parseInt(document.getElementById('passCount')?.value, 10) || 0;
  const stopTimeValue = parseFloat(document.getElementById('stopTime')?.value) || 0;
  const manHoursValue = parseFloat(document.getElementById('manHours')?.value) || 0;
  const productNameDisplay = document.getElementById('productNameDisplay');
  const currentKanban = getCurrentRecordKanban()
    || normalizeKanbanValue(latestObservedKanbanValue)
    || normalizeKanbanValue(kenyokiRHKanbanValue);

  return {
    isStarted: Boolean(workStartTime && startTimeValue),
    startTime: startTimeValue,
    workStartTime: workStartTime ? workStartTime.toISOString() : null,
    breakActive: Boolean(breakStartTime),
    breakStartTime: breakStartTime ? breakStartTime.toISOString() : null,
    troubleActive: Boolean(troubleStartTime),
    troubleStartTime: troubleStartTime ? troubleStartTime.toISOString() : null,
    totalBreakHours,
    totalTroubleHours,
    stopTimeHours: stopTimeValue,
    manHours: manHoursValue,
    currentCount: workCountValue,
    goodCount: passCountValue,
    seisanSuStartValue,
    currentSeisanSuValue,
    operators: getTabletSelectedOperators(),
    kanbanId: currentKanban || '',
    productId: currentProductId || '',
    productName: currentProductName || productNameDisplay?.textContent || '',
    lhRh: currentProductLhRh || '',
    hakoIresu: hakoIresuValue || 0,
    remarks: document.getElementById('remarks')?.textContent || '',
    otherDetails: document.getElementById('otherDetails')?.textContent || ''
  };
}

async function syncTabletSession(options = {}) {
  const authContext = getTabletSessionAuthContext();
  if (!authContext) {
    return;
  }

  const syncOptions = {
    clear: Boolean(options.clear)
  };

  if (tabletSessionSyncPromise) {
    tabletSessionSyncQueuedOptions = {
      clear: syncOptions.clear || tabletSessionSyncQueuedOptions?.clear || false
    };
    return tabletSessionSyncPromise;
  }

  const payload = syncOptions.clear ? { clear: true } : buildTabletSessionPayload();
  if (!payload) {
    return;
  }

  tabletSessionSyncPromise = (async () => {
    try {
      const response = await fetch(`${API_URL}/api/tablet/session`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${authContext.token}`,
          'X-Tablet-Name': encodeURIComponent(authContext.tabletName)
        },
        body: JSON.stringify(payload)
      });

      if (!response.ok) {
        const result = await response.json().catch(() => ({}));
        throw new Error(result.error || 'Tablet session sync failed');
      }
    } catch (error) {
      console.error('❌ Failed to sync tablet session:', error);
    } finally {
      tabletSessionSyncPromise = null;
      if (tabletSessionSyncQueuedOptions) {
        const queuedOptions = tabletSessionSyncQueuedOptions;
        tabletSessionSyncQueuedOptions = null;
        scheduleTabletSessionSync({
          clear: queuedOptions.clear,
          immediate: true
        });
      }
    }
  })();

  return tabletSessionSyncPromise;
}

function scheduleTabletSessionSync(options = {}) {
  const syncOptions = {
    clear: Boolean(options.clear),
    immediate: Boolean(options.immediate)
  };

  if (!syncOptions.clear && !hasActiveTabletSession()) {
    return;
  }

  if (tabletSessionSyncTimeout) {
    clearTimeout(tabletSessionSyncTimeout);
  }

  const delay = syncOptions.immediate ? 0 : 800;
  tabletSessionSyncTimeout = setTimeout(() => {
    tabletSessionSyncTimeout = null;
    syncTabletSession(syncOptions);
  }, delay);
}

function startTabletSessionHeartbeat() {
  if (tabletSessionHeartbeatInterval) {
    clearInterval(tabletSessionHeartbeatInterval);
  }

  tabletSessionHeartbeatInterval = setInterval(() => {
    if (hasActiveTabletSession()) {
      scheduleTabletSessionSync();
    }
  }, TABLET_SESSION_HEARTBEAT_INTERVAL_MS);
}

async function fetchProductByKanbanID(kanbanId) {
  const normalizedKanban = normalizeKanbanValue(kanbanId);
  if (!normalizedKanban) {
    return null;
  }

  const response = await fetch(`${API_URL}/api/tablet/product-by-kanban/${encodeURIComponent(normalizedKanban)}`);
  const data = await response.json();

  if (!response.ok || !data.success || !data.product) {
    const error = new Error(data.error || `Failed to load product for kanban ${normalizedKanban}`);
    error.status = response.status;
    error.kanbanId = normalizedKanban;
    error.isNotFound = response.status === 404 || data.error === 'Product not found';
    throw error;
  }

  return data.product;
}

async function fetchValidatedProductByKanban(kanbanId) {
  const normalizedKanban = normalizeKanbanValue(kanbanId);
  if (!normalizedKanban) {
    return null;
  }

  if (kanbanProductCache.has(normalizedKanban)) {
    const cached = kanbanProductCache.get(normalizedKanban);
    if (Date.now() - cached.cachedAt < KANBAN_CACHE_TTL_MS) {
      return cached.product;
    }
    kanbanProductCache.delete(normalizedKanban); // expired — re-fetch
  }

  if (isIgnoredKanbanNoise(normalizedKanban) || invalidKanbanCache.has(normalizedKanban)) {
    const error = new Error(`Product not found for kanban ${normalizedKanban}`);
    error.status = 404;
    error.kanbanId = normalizedKanban;
    error.isNotFound = true;
    throw error;
  }

  try {
    const product = await fetchProductByKanbanID(normalizedKanban);
    kanbanProductCache.set(normalizedKanban, { product, cachedAt: Date.now() });
    invalidKanbanCache.delete(normalizedKanban);
    return product;
  } catch (error) {
    if (isProductNotFoundError(error)) {
      invalidKanbanCache.add(normalizedKanban);
    }
    throw error;
  }
}

function applyProductContext(product, options = {}) {
  if (!product) {
    return;
  }

  const acceptedKanban = normalizeKanbanValue(options.kanbanId || product.kanbanID);
  currentMasterRecordId = product._id ? String(product._id) : (product.masterRecordId || '');
  currentProductId = product.品番 || '';
  currentProductName = product['製品名'] || '';

  if (isManualProductSelectionMode) {
    kenyokiRHKanbanValue = null;
    latestObservedKanbanValue = null;
    localStorage.removeItem('tablet_kanbanID');
    localStorage.removeItem('tablet_lastKnownKanbanID');
    if (acceptedKanban) {
      localStorage.setItem('tablet_manualKanbanId', acceptedKanban);
    } else {
      localStorage.removeItem('tablet_manualKanbanId');
    }
  } else {
    localStorage.removeItem('tablet_manualKanbanId');
    if (acceptedKanban) {
      kenyokiRHKanbanValue = acceptedKanban;
      persistLastKnownKanban(acceptedKanban);
    }
  }

  if (currentMasterRecordId) {
    localStorage.setItem('tablet_currentMasterRecordId', currentMasterRecordId);
  } else {
    localStorage.removeItem('tablet_currentMasterRecordId');
  }

  if (currentProductId) {
    localStorage.setItem('tablet_currentProductId', currentProductId);
  } else {
    localStorage.removeItem('tablet_currentProductId');
  }

  if (currentProductName) {
    localStorage.setItem('tablet_currentProductName', currentProductName);
  } else {
    localStorage.removeItem('tablet_currentProductName');
  }

  const productNameDisplay = document.getElementById('productNameDisplay');
  const kanbanIdDisplay = document.getElementById('kanbanIdDisplay');
  if (productNameDisplay) {
    productNameDisplay.textContent = options.preserveMissingTitle ? 'なし' : (currentProductName || 'なし');
  }
  if (kanbanIdDisplay) {
    kanbanIdDisplay.textContent = options.preserveMissingTitle ? '' : (acceptedKanban ? ', ' + acceptedKanban : '');
  }

  // Remarks are user-only; do not auto-fill from product data.

  currentProductLhRh = product['LH/RH'] || '';
  saveFieldToLocalStorage('lhRh', currentProductLhRh);

  const kensaMembers = product.kensaMembers || 2;
  console.log(`👥 KensaMembers: ${kensaMembers}`);
  localStorage.setItem('tablet_kensaMembers', kensaMembers.toString());
  updateKensaMembersDisplay(kensaMembers);
  setHakoIresuValue(product['収容数']);
  renderNGButtons(product.ngGroup || null);
  updateInlineInfo();
}

// Set box quantity (収容数 from masterDB) and update the 合格数追加 display
function setHakoIresuValue(value) {
  const parsed = parseFloat(value);
  hakoIresuValue = Number.isFinite(parsed) ? parsed : null;

  if (hakoIresuValue !== null) {
    localStorage.setItem('tablet_hakoIresu', hakoIresuValue.toString());
  } else {
    localStorage.removeItem('tablet_hakoIresu');
  }

  const inspectionAddInput = document.getElementById('inspectionAddValue');
  if (inspectionAddInput) {
    inspectionAddInput.value = hakoIresuValue !== null ? hakoIresuValue : '';
  }
  console.log(`📦 収容数 (hakoIresu) set to:`, hakoIresuValue);
  if (isManualInputMode) updateManualModeUI();
}

// Look up 収容数 for the current product in masterDB (used when no value is saved locally)
async function refreshHakoIresuFromMasterDB() {
  const lookupId = currentMasterRecordId || currentProductId;
  if (!lookupId) {
    setHakoIresuValue(null);
    return;
  }

  try {
    const response = await fetch(`${API_URL}/api/tablet/product/${encodeURIComponent(lookupId)}`);
    const data = await response.json();
    // Ignore the result if the product changed while the request was in flight
    if ((currentMasterRecordId || currentProductId) !== lookupId) {
      return;
    }
    if (data.success && data.product) {
      setHakoIresuValue(data.product['収容数']);
    } else {
      console.warn(`⚠️ Could not load 収容数 for "${lookupId}":`, data.error);
    }
  } catch (error) {
    console.error(`❌ Failed to load 収容数 for "${lookupId}":`, error);
  }
}

function clearCurrentProductContext() {
  currentMasterRecordId = '';
  currentProductId = '';
  currentProductName = '';
  currentProductLhRh = '';
  kenyokiRHKanbanValue = null;
  localStorage.removeItem('tablet_lhRh');
  localStorage.removeItem('tablet_currentMasterRecordId');
  localStorage.removeItem('tablet_currentProductName');
  localStorage.removeItem('tablet_currentProductId');
  localStorage.removeItem('tablet_manualKanbanId');
  localStorage.removeItem('tablet_kanbanID');
  localStorage.removeItem('tablet_lastKnownKanbanID');
  resetKanbanConflictState();

  const productNameDisplay = document.getElementById('productNameDisplay');
  const kanbanIdDisplay = document.getElementById('kanbanIdDisplay');
  if (productNameDisplay) {
    productNameDisplay.textContent = 'なし';
  }
  if (kanbanIdDisplay) {
    kanbanIdDisplay.textContent = '';
  }

  updateKensaMembersDisplay(2);
  setHakoIresuValue(null);
  renderNGButtons(null);
  updateInlineInfo();
}

async function resolveProductContextForSubmit() {
  if (isManualProductSelectionMode) {
    const lookupId = currentMasterRecordId || currentProductId;
    if (lookupId) {
      try {
        const response = await fetch(`${API_URL}/api/tablet/product/${encodeURIComponent(lookupId)}`);
        const data = await response.json();
        if (data.success && data.product) {
          return {
            kanbanId: normalizeKanbanValue(data.product.kanbanID) || localStorage.getItem('tablet_manualKanbanId') || '',
            product: data.product
          };
        }
      } catch (error) {
        console.error(`❌ Failed to resolve product by lookupId "${lookupId}" before submit:`, error);
      }
    }
    return {
      kanbanId: localStorage.getItem('tablet_manualKanbanId') || '',
      product: currentProductId ? {
        _id: currentMasterRecordId || '',
        masterRecordId: currentMasterRecordId || '',
        品番: currentProductId,
        製品名: currentProductName || document.getElementById('productNameDisplay')?.textContent || '',
        kanbanID: localStorage.getItem('tablet_manualKanbanId') || ''
      } : null
    };
  }

  const lockedKanban = hasUnsubmittedTabletData() ? getCurrentRecordKanban() : null;

  if (lockedKanban) {
    try {
      const product = await fetchValidatedProductByKanban(lockedKanban);
      return {
        kanbanId: normalizeKanbanValue(product.kanbanID) || lockedKanban,
        product
      };
    } catch (error) {
      console.error(`❌ Failed to resolve current record kanban "${lockedKanban}" before submit:`, error);
      return { kanbanId: lockedKanban, product: null };
    }
  }

  const observedKanban = normalizeKanbanValue(latestObservedKanbanValue);

  if (observedKanban) {
    if (isIgnoredKanbanNoise(observedKanban)) {
      console.warn(`⚠️ Submit ignoring noisy kanban value "${observedKanban}"`);
    } else {
      try {
        const product = await fetchValidatedProductByKanban(observedKanban);
        return {
          kanbanId: normalizeKanbanValue(product.kanbanID) || observedKanban,
          product
        };
      } catch (error) {
        if (isProductNotFoundError(error)) {
          console.warn(`⚠️ Submit ignoring kanban "${observedKanban}" because it does not exist in masterDB`);
        } else {
          console.error(`❌ Failed to validate kanban "${observedKanban}" before submit:`, error);
        }
      }
    }
  }

  const fallbackKanban = getLastKnownKanban() || (isUsableKanbanValue(kenyokiRHKanbanValue) ? normalizeKanbanValue(kenyokiRHKanbanValue) : null);
  if (fallbackKanban) {
    try {
      const product = await fetchValidatedProductByKanban(fallbackKanban);
      return {
        kanbanId: normalizeKanbanValue(product.kanbanID) || fallbackKanban,
        product
      };
    } catch (error) {
      console.error(`❌ Failed to resolve fallback kanban "${fallbackKanban}" before submit:`, error);
      return { kanbanId: fallbackKanban, product: null };
    }
  }

  // If no kanban is found/used (e.g. manual product mode fallback), resolve via currentProductId
  if (currentProductId) {
    try {
      const response = await fetch(`${API_URL}/api/tablet/product/${encodeURIComponent(currentProductId)}`);
      const data = await response.json();
      if (data.success && data.product) {
        return {
          kanbanId: normalizeKanbanValue(data.product.kanbanID) || '',
          product: data.product
        };
      }
    } catch (error) {
      console.error(`❌ Failed to resolve product by currentProductId "${currentProductId}" before submit:`, error);
    }
  }

  return { kanbanId: null, product: null };
}

async function hydrateInProgressProductContextFromFallback(options = {}) {
  const { preserveMissingTitle = false } = options;
  const workInProgress = !!document.getElementById('startTime')?.value;

  if (!workInProgress) {
    return false;
  }

  if (isManualProductSelectionMode) {
    const eqName = currentEquipment;
    const lookupId = currentMasterRecordId
      || localStorage.getItem('tablet_currentMasterRecordId')
      || (eqName ? localStorage.getItem(`tablet_manualProductId_${eqName}`) : null)
      || currentProductId
      || localStorage.getItem('tablet_currentProductId');
    if (!lookupId) {
      return false;
    }
    try {
      const response = await fetch(`${API_URL}/api/tablet/product/${encodeURIComponent(lookupId)}`);
      const data = await response.json();
      if (data.success && data.product) {
        applyProductContext(data.product, {
          kanbanId: data.product.kanbanID || localStorage.getItem('tablet_manualKanbanId') || '',
          preserveMissingTitle
        });
        console.log('♻️ Restored manual in-progress product context:', data.product);
        return true;
      }
    } catch (error) {
      console.error('❌ Failed to restore manual in-progress product context:', error);
      return false;
    }
    return false;
  }

  const fallbackKanban = getLastKnownKanban();
  if (!fallbackKanban) {
    return false;
  }

  try {
    const product = await fetchValidatedProductByKanban(fallbackKanban);
    applyProductContext(product, {
      kanbanId: normalizeKanbanValue(product.kanbanID) || fallbackKanban,
      preserveMissingTitle
    });
    console.log('♻️ Restored in-progress product context from fallback kanban:', fallbackKanban);
    return true;
  } catch (error) {
    console.error('❌ Failed to restore in-progress product context from fallback kanban:', error);
    return false;
  }
}

async function handleObservedKanbanValue(rawKanbanValue) {
  if (isManualProductSelectionMode) {
    return;
  }
  const requestId = ++latestKanbanValidationRequestId;
  const normalizedKanban = normalizeKanbanValue(rawKanbanValue);
  const workInProgress = hasUnsubmittedTabletData();
  const currentRecordKanban = workInProgress ? getCurrentRecordKanban() : null;

  if (ignoredIncomingKanbanForCurrentRecord && normalizedKanban !== ignoredIncomingKanbanForCurrentRecord) {
    ignoredIncomingKanbanForCurrentRecord = null;
  }

  if (pendingKanbanConflict && (!workInProgress || !normalizedKanban || normalizedKanban === currentRecordKanban)) {
    resetKanbanConflictState();
  }

  if (!normalizedKanban) {
    if (workInProgress) {
      console.warn('⚠️ Blank kanban signal during active work ignored; keeping last valid product context');
      if (!kenyokiRHKanbanValue) {
        await hydrateInProgressProductContextFromFallback();
      }
    } else {
      console.log('🧹 Clearing product info and NG buttons (kanban blank, not in progress)');
      clearCurrentProductContext();
    }

    if (requestId === latestKanbanValidationRequestId) {
      checkStartButtonState();
    }
    return;
  }

  if (isIgnoredKanbanNoise(normalizedKanban)) {
    if (workInProgress) {
      console.warn(`⚠️ Ignoring noisy kanban value "${normalizedKanban}" during active work; keeping current valid kanban`);
      if (!kenyokiRHKanbanValue) {
        await hydrateInProgressProductContextFromFallback();
      }
    } else {
      console.warn(`⚠️ Ignoring noisy kanban value "${normalizedKanban}" while idle`);
      clearCurrentProductContext();
    }

    if (requestId === latestKanbanValidationRequestId) {
      checkStartButtonState();
    }
    return;
  }

  try {
    const product = await fetchValidatedProductByKanban(normalizedKanban);
    if (requestId !== latestKanbanValidationRequestId) {
      return;
    }

    console.log(`✅ Kanban accepted from masterDB: ${normalizedKanban}`);
    const acceptedKanban = normalizeKanbanValue(product.kanbanID) || normalizedKanban;

    if (handleIncomingKanbanConflict(product, acceptedKanban)) {
      return;
    }

    applyProductContext(product, {
      kanbanId: acceptedKanban
    });
  } catch (error) {
    if (requestId !== latestKanbanValidationRequestId) {
      return;
    }

    if (isProductNotFoundError(error)) {
      if (workInProgress) {
        console.warn(`⚠️ Ignoring kanban "${normalizedKanban}" because it does not exist in masterDB; keeping current valid kanban`);
        if (!kenyokiRHKanbanValue) {
          await hydrateInProgressProductContextFromFallback();
        }
      } else {
        console.warn(`⚠️ Kanban "${normalizedKanban}" does not exist in masterDB; treating it as noise`);
        clearCurrentProductContext();
      }
    } else {
      console.error(`❌ Failed to validate kanban "${normalizedKanban}" against masterDB:`, error);
    }
  } finally {
    if (requestId === latestKanbanValidationRequestId) {
      checkStartButtonState();
    }
  }
}

// Restore seisanSuStartValue from localStorage on load
try {
  const saved = localStorage.getItem('seisanSuStartValue');
  if (saved !== null && saved !== 'null') {
    seisanSuStartValue = parseFloat(saved);
    console.log('📦 Restored seisanSuStartValue from localStorage:', seisanSuStartValue);
  }
} catch (e) {
  console.error('Failed to restore seisanSuStartValue:', e);
}

// Restore accumulatedWorkCountBeforeReset from localStorage on load
try {
  const savedAccum = localStorage.getItem('accumulatedWorkCountBeforeReset');
  if (savedAccum !== null && savedAccum !== 'null') {
    accumulatedWorkCountBeforeReset = parseInt(savedAccum) || 0;
    console.log('📦 Restored accumulatedWorkCountBeforeReset from localStorage:', accumulatedWorkCountBeforeReset);
  }
} catch (e) {
  console.error('Failed to restore accumulatedWorkCountBeforeReset:', e);
}

tabletDiag('page_load', {
  savedWorkStartTime: localStorage.getItem('workStartTime'),
  userAgent: navigator.userAgent
});

// Restore break/trouble hour accumulators from localStorage
try {
  const savedBreakHours = localStorage.getItem('tablet_totalBreakHours');
  if (savedBreakHours !== null) totalBreakHours = parseFloat(savedBreakHours) || 0;
  const savedTroubleHours = localStorage.getItem('tablet_totalTroubleHours');
  if (savedTroubleHours !== null) totalTroubleHours = parseFloat(savedTroubleHours) || 0;
} catch (e) {
  console.error('Failed to restore break/trouble hours:', e);
}

// ============================================================
// ⏱️ REAL-TIME WORK DURATION TRACKING
// ============================================================

// Start the work timer
function startWorkTimer(existingStartTime = null) {
  // Stop any existing timer
  stopWorkTimer();
  
  // Set work start time (use existing if provided, otherwise use current time)
  if (existingStartTime) {
    workStartTime = existingStartTime;
    console.log('⏱️ Work timer resumed from:', workStartTime.toLocaleTimeString());
  } else {
    workStartTime = new Date();
    console.log('⏱️ Work timer started at:', workStartTime.toLocaleTimeString());
  }
  
  // Update immediately
  updateWorkDuration();
  
  // Update every 10 seconds
  workTimerInterval = setInterval(updateWorkDuration, 10000);
}

// Stop the work timer
function stopWorkTimer() {
  if (workTimerInterval) {
    clearInterval(workTimerInterval);
    workTimerInterval = null;
    console.log('⏹️ Work timer stopped');
  }
}

// Update work duration fields (作業時間 and 工数)
function updateWorkDuration() {
  if (!workStartTime) {
    document.getElementById('workTime').value = '00:00';
    document.getElementById('manHours').value = '0';
    return;
  }
  
  const now = new Date();
  const elapsedMs = now - workStartTime;
  const elapsedMinutes = Math.floor(elapsedMs / 60000);
  
  // Calculate gross hours and minutes (for workTime display)
  const grossHours = Math.floor(elapsedMinutes / 60);
  const grossMinutes = elapsedMinutes % 60;
  
  // Format gross elapsed as HH:MM (for display)
  const timeString = `${String(grossHours).padStart(2, '0')}:${String(grossMinutes).padStart(2, '0')}`;
  document.getElementById('workTime').value = timeString;
  
  // Net man_hours = gross elapsed - break - trouble
  const grossDecimalHours = grossHours + grossMinutes / 60;
  const netDecimalHours = Math.max(0, grossDecimalHours - totalBreakHours - totalTroubleHours);
  document.getElementById('manHours').value = netDecimalHours.toFixed(2);
  
  console.log(`⏱️ Work duration: ${timeString} gross, net=${netDecimalHours.toFixed(2)}h (break=${totalBreakHours}h, trouble=${totalTroubleHours}h)`);
}

// ============================================================
// ⏸️ BREAK TIMER FUNCTIONALITY
// ============================================================

// Start break timer and show modal
function startBreakTimer() {
  if (breakTimerInterval !== null) return; // already running — ignore double-click
  stopBreakTimer(); // defensive clear
  
  // Set break start time
  breakStartTime = new Date();
  localStorage.setItem('breakStartTime', breakStartTime.getTime().toString());
  console.log('⏸️ Break timer started at:', breakStartTime.toLocaleTimeString());
  scheduleTabletSessionSync({ immediate: true });
  
  // Show modal
  const modalOverlay = document.getElementById('breakModalOverlay');
  if (modalOverlay) {
    modalOverlay.classList.add('active');
  }
  
  // Update immediately
  updateBreakTimer();
  
  // Update every second
  breakTimerInterval = setInterval(updateBreakTimer, 1000);

  // Lock defect counters while break is active
  updateDefectCounterState();
}

// Stop break timer
function stopBreakTimer() {
  if (breakTimerInterval) {
    clearInterval(breakTimerInterval);
    breakTimerInterval = null;
    console.log('⏹️ Break timer stopped');
  }
}

// Update break timer display
function updateBreakTimer() {
  if (!breakStartTime) {
    const timerDisplay = document.getElementById('breakTimer');
    if (timerDisplay) {
      timerDisplay.textContent = '00:00';
    }
    return;
  }
  
  const now = new Date();
  const elapsedMs = now - breakStartTime;
  const elapsedSeconds = Math.floor(elapsedMs / 1000);
  
  // Calculate minutes and seconds
  const minutes = Math.floor(elapsedSeconds / 60);
  const seconds = elapsedSeconds % 60;
  
  // Format as MM:SS
  const timeString = `${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`;
  
  const timerDisplay = document.getElementById('breakTimer');
  if (timerDisplay) {
    timerDisplay.textContent = timeString;
  }
}

// Complete break - close modal and update stopTime
function completeBreak() {
  if (!breakStartTime) {
    console.warn('⚠️ No break start time found');
    return;
  }
  
  // Calculate elapsed time
  const now = new Date();
  const elapsedMs = now - breakStartTime;
  const elapsedMinutes = Math.floor(elapsedMs / 60000);
  const elapsedSeconds = Math.floor((elapsedMs % 60000) / 1000);
  
  // Calculate decimal hours (more precise with seconds)
  const decimalHours = ((elapsedMinutes * 60 + elapsedSeconds) / 3600).toFixed(2);
  
  console.log(`⏸️ Break completed: ${elapsedMinutes}m ${elapsedSeconds}s = ${decimalHours}h`);
  
  // Get current stopTime value and add new break time
  const stopTimeInput = document.getElementById('stopTime');
  if (stopTimeInput) {
    const currentStopTime = parseFloat(stopTimeInput.value) || 0;
    const newStopTime = (currentStopTime + parseFloat(decimalHours)).toFixed(2);
    stopTimeInput.value = newStopTime;
    saveFieldToLocalStorage('stopTime', newStopTime);
    console.log(`✅ Updated stopTime: ${currentStopTime} + ${decimalHours} = ${newStopTime}h`);
  }
  
  // Track break hours separately
  totalBreakHours = parseFloat((totalBreakHours + parseFloat(decimalHours)).toFixed(2));
  localStorage.setItem('tablet_totalBreakHours', totalBreakHours.toString());
  console.log(`⏸️ totalBreakHours: ${totalBreakHours}h`);
  
  // Stop timer and close modal
  stopBreakTimer();
  breakStartTime = null;
  localStorage.removeItem('breakStartTime');
  
  const modalOverlay = document.getElementById('breakModalOverlay');
  if (modalOverlay) {
    modalOverlay.classList.remove('active');
  }
  
  // Reset timer display
  const timerDisplay = document.getElementById('breakTimer');
  if (timerDisplay) {
    timerDisplay.textContent = '00:00';
  }

  // Re-evaluate defect counter lock state
  updateDefectCounterState();
  scheduleTabletSessionSync({ immediate: true });
  
  console.log('✅ Break modal closed');
}

// ============================================================
// 🔧 MACHINE TROUBLE SELECTION & TIMER FUNCTIONALITY
// ============================================================

// Open trouble selection modal with options for this tablet
function openTroubleSelectModal() {
  // If options are not loaded, try to load from cache
  if (!currentTroubleOptions || currentTroubleOptions.length === 0) {
    const cached = localStorage.getItem('tablet_trouble_options');
    if (cached) {
      try { currentTroubleOptions = JSON.parse(cached); } catch (e) {}
    }
  }

  // If still no options defined, fallback directly to generic machine trouble
  if (!currentTroubleOptions || currentTroubleOptions.length === 0) {
    selectTroubleAndStart('機械トラブル');
    return;
  }

  const overlay = document.getElementById('troubleSelectModalOverlay');
  const grid = document.getElementById('troubleSelectGrid');
  if (!overlay || !grid) {
    selectTroubleAndStart('機械トラブル');
    return;
  }

  grid.innerHTML = currentTroubleOptions.map((item, idx) => {
    const name = typeof item === 'string' ? item : (item.name || '');
    const safeName = escapeHtml(name).replace(/'/g, "\\'");
    return `
      <button type="button" class="trouble-opt-button" onclick="selectTroubleAndStart('${safeName}')">
        <span class="trouble-opt-badge">${idx + 1}</span>
        <span style="word-break: break-word;">${escapeHtml(name)}</span>
      </button>
    `;
  }).join('');

  overlay.classList.add('active');
}

// Close trouble selection modal
function closeTroubleSelectModal() {
  const overlay = document.getElementById('troubleSelectModalOverlay');
  if (overlay) overlay.classList.remove('active');
}

// Select a specific trouble reason and start timer
function selectTroubleAndStart(troubleName) {
  closeTroubleSelectModal();
  currentTroubleName = troubleName || '機械トラブル';
  localStorage.setItem('tablet_currentTroubleName', currentTroubleName);

  const activeNameEl = document.getElementById('activeTroubleName');
  if (activeNameEl) {
    activeNameEl.textContent = currentTroubleName;
  }

  startTroubleTimer();
}

// Start machine trouble timer and show modal
function startTroubleTimer() {
  // Stop any existing trouble timer
  stopTroubleTimer();
  
  // Set trouble start time
  troubleStartTime = new Date();
  localStorage.setItem('troubleStartTime', troubleStartTime.getTime().toString());
  console.log(`🔧 Machine trouble timer started for [${currentTroubleName || '機械トラブル'}] at:`, troubleStartTime.toLocaleTimeString());
  scheduleTabletSessionSync({ immediate: true });
  
  // Ensure active trouble name is displayed
  const activeNameEl = document.getElementById('activeTroubleName');
  if (activeNameEl) {
    activeNameEl.textContent = currentTroubleName || localStorage.getItem('tablet_currentTroubleName') || '機械トラブル';
  }

  // Show modal
  const modalOverlay = document.getElementById('troubleModalOverlay');
  if (modalOverlay) {
    modalOverlay.classList.add('active');
  }
  
  // Update immediately
  updateTroubleTimer();
  
  // Update every second
  troubleTimerInterval = setInterval(updateTroubleTimer, 1000);

  // Lock defect counters while trouble is active
  updateDefectCounterState();
}

// Stop machine trouble timer
function stopTroubleTimer() {
  if (troubleTimerInterval) {
    clearInterval(troubleTimerInterval);
    troubleTimerInterval = null;
    console.log('⏹️ Machine trouble timer stopped');
  }
}

// Update machine trouble timer display
function updateTroubleTimer() {
  if (!troubleStartTime) {
    const timerDisplay = document.getElementById('troubleTimer');
    if (timerDisplay) {
      timerDisplay.textContent = '00:00';
    }
    return;
  }
  
  const now = new Date();
  const elapsedMs = now - troubleStartTime;
  const elapsedSeconds = Math.floor(elapsedMs / 1000);
  
  // Calculate minutes and seconds
  const minutes = Math.floor(elapsedSeconds / 60);
  const seconds = elapsedSeconds % 60;
  
  // Format as MM:SS
  const timeString = `${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`;
  
  const timerDisplay = document.getElementById('troubleTimer');
  if (timerDisplay) {
    timerDisplay.textContent = timeString;
  }
}

// Complete machine trouble - close modal and update trouble_details and trouble_time
function completeTrouble() {
  if (!troubleStartTime) {
    console.warn('⚠️ No machine trouble start time found');
    return;
  }
  
  // Calculate elapsed time
  const now = new Date();
  const elapsedMs = now - troubleStartTime;
  // Calculate elapsed minutes (at least 1 minute if > 0 seconds)
  const elapsedMinutes = Math.max(1, Math.round(elapsedMs / 60000));
  const decimalHours = (elapsedMinutes / 60).toFixed(2);
  
  const troubleKey = currentTroubleName || localStorage.getItem('tablet_currentTroubleName') || '機械トラブル';
  console.log(`🔧 Machine trouble completed for "${troubleKey}": ${elapsedMinutes}m (${decimalHours}h)`);
  
  // Accumulate minutes in currentTroubleDetails
  currentTroubleDetails[troubleKey] = (currentTroubleDetails[troubleKey] || 0) + elapsedMinutes;
  totalTroubleMinutes = Object.values(currentTroubleDetails).reduce((sum, v) => sum + (parseFloat(v) || 0), 0);
  
  localStorage.setItem('tablet_trouble_details', JSON.stringify(currentTroubleDetails));
  localStorage.setItem('tablet_totalTroubleMinutes', totalTroubleMinutes.toString());
  console.log(`🔧 Updated troubleDetails:`, currentTroubleDetails, `Total minutes: ${totalTroubleMinutes}m`);

  // Get current stopTime value and add new trouble time (in hours)
  const stopTimeInput = document.getElementById('stopTime');
  if (stopTimeInput) {
    const currentStopTime = parseFloat(stopTimeInput.value) || 0;
    const newStopTime = (currentStopTime + parseFloat(decimalHours)).toFixed(2);
    stopTimeInput.value = newStopTime;
    saveFieldToLocalStorage('stopTime', newStopTime);
    console.log(`✅ Updated stopTime: ${currentStopTime} + ${decimalHours} = ${newStopTime}h`);
  }
  
  // Track trouble hours separately
  totalTroubleHours = parseFloat((totalTroubleHours + parseFloat(decimalHours)).toFixed(2));
  localStorage.setItem('tablet_totalTroubleHours', totalTroubleHours.toString());
  console.log(`🔧 totalTroubleHours: ${totalTroubleHours}h`);
  
  // Stop timer and close modal
  stopTroubleTimer();
  troubleStartTime = null;
  currentTroubleName = '';
  localStorage.removeItem('troubleStartTime');
  localStorage.removeItem('tablet_currentTroubleName');
  
  const modalOverlay = document.getElementById('troubleModalOverlay');
  if (modalOverlay) {
    modalOverlay.classList.remove('active');
  }
  
  // Reset timer display
  const timerDisplay = document.getElementById('troubleTimer');
  if (timerDisplay) {
    timerDisplay.textContent = '00:00';
  }

  // Re-evaluate defect counter lock state
  updateDefectCounterState();
  scheduleTabletSessionSync({ immediate: true });
  
  console.log('✅ Machine trouble modal closed');
}

// ============================================================
// �🔹 LOCALSTORAGE PERSISTENCE
// ============================================================

// Save field value to localStorage
function saveFieldToLocalStorage(fieldId, value) {
  try {
    localStorage.setItem(`tablet_${fieldId}`, value);
  } catch (e) {
    console.error(`Failed to save ${fieldId}:`, e);
  }
}

// Restore all fields from localStorage
function restoreAllFields() {
  try {
    // Text inputs
    const textFields = ['startTime', 'stopTime', 'endTime', 'workTime', 'manHours', 'workCount', 'passCount'];
    textFields.forEach(fieldId => {
      const saved = localStorage.getItem(`tablet_${fieldId}`);
      if (saved !== null) {
        const field = document.getElementById(fieldId);
        if (field) {
          field.value = saved;
          console.log(`📦 Restored ${fieldId}:`, saved);
        }
      }
    });
    
    // Text content fields (using textContent instead of value)
    const textContentFields = ['otherDetails', 'remarks'];
    textContentFields.forEach(fieldId => {
      const saved = localStorage.getItem(`tablet_${fieldId}`);
      if (saved !== null) {
        const field = document.getElementById(fieldId);
        if (field) {
          field.textContent = saved;
          console.log(`📦 Restored ${fieldId}:`, saved);
        }
      }
    });
    
    // Dropdowns
    currentProductLhRh = localStorage.getItem('tablet_lhRh') || '';

    const dropdownFields = ['poster1', 'poster2', 'poster3'];
    dropdownFields.forEach(fieldId => {
      const saved = localStorage.getItem(`tablet_${fieldId}`);
      if (saved !== null) {
        const field = document.getElementById(fieldId);
        if (field) {
          field.value = saved;
          console.log(`📦 Restored ${fieldId}:`, saved);
        }
      }
    });
    
    // Defect counters
    const counterNumbers = document.querySelectorAll('.counter-number');
    counterNumbers.forEach((counter, index) => {
      const saved = localStorage.getItem(`tablet_defect_${index}`);
      if (saved !== null) {
        counter.textContent = saved;
      }
    });
    
    // Restore product name and kanban ID for inline info
    const savedProductName = localStorage.getItem('tablet_currentProductName');
    const savedProductId = localStorage.getItem('tablet_currentProductId');
    const savedMasterRecordId = localStorage.getItem('tablet_currentMasterRecordId');
    const savedManualKanbanId = localStorage.getItem('tablet_manualKanbanId');
    const productNameDisplay = document.getElementById('productNameDisplay');
    const kanbanIdDisplay = document.getElementById('kanbanIdDisplay');

    if (savedMasterRecordId) {
      currentMasterRecordId = savedMasterRecordId;
    }

    if (savedProductId) {
      currentProductId = savedProductId;
    }

    if (savedProductName) {
      currentProductName = savedProductName;
      if (productNameDisplay) {
        productNameDisplay.textContent = savedProductName;
      }
      console.log(`📦 Restored currentProductName:`, savedProductName);
    } else if (productNameDisplay) {
      productNameDisplay.textContent = 'なし';
    }
    
    // Restore kanban ID display
    if (isManualProductSelectionMode) {
      if (savedManualKanbanId) {
        if (kanbanIdDisplay) {
          kanbanIdDisplay.textContent = ', ' + savedManualKanbanId;
        }
        console.log(`📦 Restored manual kanbanID:`, savedManualKanbanId);
      }
    } else {
      const savedKanbanID = getLastKnownKanban();
      if (savedKanbanID) {
        if (kanbanIdDisplay) {
          kanbanIdDisplay.textContent = ', ' + savedKanbanID;
        }
        console.log(`📦 Restored kanbanID:`, savedKanbanID);
      } else if (kanbanIdDisplay) {
        kanbanIdDisplay.textContent = '';
      }
    }
    
    // Restore kensaMembers to show/hide poster cells correctly
    const savedKensaMembers = localStorage.getItem('tablet_kensaMembers');
    if (savedKensaMembers) {
      const kensaMembers = parseInt(savedKensaMembers, 10);
      updateKensaMembersDisplay(kensaMembers);
      console.log(`📦 Restored kensaMembers:`, kensaMembers);
    }

    // Restore box quantity (収容数) for 合格数追加; fetch from masterDB if not saved yet
    const savedHakoIresu = localStorage.getItem('tablet_hakoIresu');
    if (savedHakoIresu !== null) {
      setHakoIresuValue(savedHakoIresu);
    } else {
      void refreshHakoIresuFromMasterDB();
    }
    
    // Update calculated fields
    updateDefectSum();
    updateWorkCount();
    
    // Update inline values from restored fields (in case OPC data not yet available)
    const workCountInput = document.getElementById('workCount');
    const passCountInput = document.getElementById('passCount');
    const inlineWorkCount = document.getElementById('inlineWorkCount');
    const inlinePassCount = document.getElementById('inlinePassCount');
    if (inlineWorkCount && workCountInput) {
      inlineWorkCount.textContent = workCountInput.value || '0';
    }
    if (inlinePassCount && passCountInput) {
      inlinePassCount.textContent = passCountInput.value || '0';
    }
    
    // Restart work timer if start time exists
    const savedStartTime = localStorage.getItem('tablet_startTime');
    const savedWorkStartTime = localStorage.getItem('workStartTime');
    if (savedStartTime && savedWorkStartTime) {
      try {
        const restoredTime = new Date(parseInt(savedWorkStartTime));
        startWorkTimer(restoredTime);
        console.log('⏱️ Restored work timer from:', savedStartTime);
      } catch (e) {
        console.error('Failed to restore work timer:', e);
      }
    }
    
    // Restart break timer if active break exists
    const savedBreakStartTime = localStorage.getItem('breakStartTime');
    if (savedBreakStartTime) {
      try {
        breakStartTime = new Date(parseInt(savedBreakStartTime));
        console.log('⏸️ Restoring active break from:', breakStartTime.toLocaleTimeString());
        
        // Show modal
        const modalOverlay = document.getElementById('breakModalOverlay');
        if (modalOverlay) {
          modalOverlay.classList.add('active');
        }
        
        // Update immediately
        updateBreakTimer();
        
        // Update every second
        breakTimerInterval = setInterval(updateBreakTimer, 1000);
        
        console.log('✅ Break timer restored and modal reopened');
      } catch (e) {
        console.error('Failed to restore break timer:', e);
        localStorage.removeItem('breakStartTime');
      }
    }
    
    // Restore trouble details and total trouble minutes
    const savedTroubleDetails = localStorage.getItem('tablet_trouble_details');
    if (savedTroubleDetails) {
      try {
        currentTroubleDetails = JSON.parse(savedTroubleDetails);
        totalTroubleMinutes = Object.values(currentTroubleDetails).reduce((sum, v) => sum + (parseFloat(v) || 0), 0);
        console.log('📦 Restored troubleDetails:', currentTroubleDetails, `Total minutes: ${totalTroubleMinutes}m`);
      } catch (e) {
        console.error('Failed to parse saved troubleDetails:', e);
      }
    }
    const savedTroubleMinutes = localStorage.getItem('tablet_totalTroubleMinutes');
    if (savedTroubleMinutes) {
      totalTroubleMinutes = parseFloat(savedTroubleMinutes) || totalTroubleMinutes;
    }
    const savedTroubleHours = localStorage.getItem('tablet_totalTroubleHours');
    if (savedTroubleHours !== null) {
      totalTroubleHours = parseFloat(savedTroubleHours) || totalTroubleHours;
    }

    // Restart machine trouble timer if active trouble exists
    const savedTroubleStartTime = localStorage.getItem('troubleStartTime');
    if (savedTroubleStartTime) {
      try {
        troubleStartTime = new Date(parseInt(savedTroubleStartTime));
        currentTroubleName = localStorage.getItem('tablet_currentTroubleName') || '機械トラブル';
        const activeNameEl = document.getElementById('activeTroubleName');
        if (activeNameEl) {
          activeNameEl.textContent = currentTroubleName;
        }
        console.log(`🔧 Restoring active machine trouble [${currentTroubleName}] from:`, troubleStartTime.toLocaleTimeString());
        
        // Show modal
        const modalOverlay = document.getElementById('troubleModalOverlay');
        if (modalOverlay) {
          modalOverlay.classList.add('active');
        }
        
        // Update immediately
        updateTroubleTimer();
        
        // Update every second
        troubleTimerInterval = setInterval(updateTroubleTimer, 1000);
        
        console.log('✅ Machine trouble timer restored and modal reopened');
      } catch (e) {
        console.error('Failed to restore machine trouble timer:', e);
        localStorage.removeItem('troubleStartTime');
      }
    }
    
    console.log('✅ All fields restored from localStorage');
  } catch (e) {
    console.error('Failed to restore fields:', e);
  }

  // Restore defect counter lock state
  updateDefectCounterState();
  
  // Restore collapsed state of basic settings card
  restoreBasicSettingsState();
}

// ============================================================
// 📋 BASIC SETTINGS COLLAPSE/EXPAND
// ============================================================

// Toggle basic settings card collapse/expand
function toggleBasicSettings() {
  const card = document.getElementById('basicSettingsCard');
  if (!card) return;
  
  const isCollapsed = card.classList.contains('collapsed');
  
  if (isCollapsed) {
    // Expand
    card.classList.remove('collapsed');
    card.classList.remove('needs-attention');
    removeWaveAnimation(); // Stop wave animation when expanded
    localStorage.setItem('basicSettingsCollapsed', 'false');
    console.log('📋 Basic settings expanded');
  } else {
    // Collapse
    card.classList.add('collapsed');
    localStorage.setItem('basicSettingsCollapsed', 'true');
    console.log('📋 Basic settings collapsed');
    
    // Check if attention is needed
    checkBasicSettingsAttention();
  }
}

// Check if basic settings needs attention (missing poster1 or startTime)
function checkBasicSettingsAttention() {
  const card = document.getElementById('basicSettingsCard');
  if (!card) return;
  
  // Only check if card is collapsed
  if (!card.classList.contains('collapsed')) {
    card.classList.remove('needs-attention');
    removeWaveAnimation();
    return;
  }
  
  const poster1 = document.getElementById('poster1');
  const startTime = document.getElementById('startTime');
  
  const poster1Empty = !poster1 || poster1.value === '';
  const startTimeEmpty = !startTime || startTime.value === '';
  
  if (poster1Empty || startTimeEmpty) {
    card.classList.add('needs-attention');
    addWaveAnimation();
    console.log('⚠️ Basic settings needs attention:', { poster1Empty, startTimeEmpty });
  } else {
    card.classList.remove('needs-attention');
    removeWaveAnimation();
    console.log('✅ Basic settings complete');
  }
}

// Add wave animation to button and defect cards
function addWaveAnimation() {
  const buttonCard = document.getElementById('buttonCard');
  const defectCard = document.getElementById('defectCard');
  
  if (buttonCard) {
    buttonCard.classList.add('attention-wave', 'wave-delay');
  }
  if (defectCard) {
    defectCard.classList.add('attention-wave');
  }
  
  console.log('🌊 Wave animation added to cards');
}

// Remove wave animation from button and defect cards
function removeWaveAnimation() {
  const buttonCard = document.getElementById('buttonCard');
  const defectCard = document.getElementById('defectCard');
  
  if (buttonCard) {
    buttonCard.classList.remove('attention-wave', 'wave-delay');
  }
  if (defectCard) {
    defectCard.classList.remove('attention-wave');
  }
  
  console.log('🌊 Wave animation removed from cards');
}

// Restore collapsed state from localStorage
function restoreBasicSettingsState() {
  const card = document.getElementById('basicSettingsCard');
  if (!card) return;
  
  const isCollapsed = localStorage.getItem('basicSettingsCollapsed') === 'true';
  
  if (isCollapsed) {
    card.classList.add('collapsed');
    console.log('📋 Restored basic settings as collapsed');
    checkBasicSettingsAttention();
  } else {
    card.classList.remove('collapsed');
    console.log('📋 Restored basic settings as expanded');
  }
}

// Clear all localStorage data
function clearAllLocalStorage() {
  try {
    const keys = Object.keys(localStorage);
    keys.forEach(key => {
      // Never erase a pending (unsent) submission — it survives until successfully retried
      if (key === PENDING_SUBMISSION_KEY) return;
      if (key.startsWith('tablet_')) {
        localStorage.removeItem(key);
      }
    });
    localStorage.removeItem('seisanSuStartValue');
    localStorage.removeItem('breakStartTime');
    localStorage.removeItem('troubleStartTime');
    localStorage.removeItem('basicSettingsCollapsed');
    console.log('🗑️ Cleared all tablet localStorage data');
  } catch (e) {
    console.error('Failed to clear localStorage:', e);
  }
}

// ============================================================
//  TOKEN VALIDATION
// ============================================================

let tokenValidationInterval = null;

// Start periodic token validation
function startTokenValidation() {
  // Validate immediately
  validateToken();
  
  // Then validate every 5 minutes
  tokenValidationInterval = setInterval(validateToken, 5 * 60 * 1000);
  console.log('🔐 Started periodic token validation (every 5 minutes)');
}

// Stop token validation interval
function stopTokenValidation() {
  if (tokenValidationInterval) {
    clearInterval(tokenValidationInterval);
    tokenValidationInterval = null;
  }
}

// Validate token with server
async function validateToken() {
  try {
    const authData = localStorage.getItem('tabletAuth');
    if (!authData) {
      console.log('⚠️ No auth data found');
      return;
    }
    
    const auth = JSON.parse(authData);
    const token = auth.token;
    
    const response = await fetch(`${API_URL}/validateToken`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${token}`
      }
    });
    
    if (!response.ok) {
      const error = await response.json();
      console.warn('⚠️ Token validation response:', error);

      // Only force-logout when the token has genuinely expired.
      // Any other 401 (server restart, network blip, env change) should NOT log the
      // user out mid-shift — the tablet just continues and the user can keep working.
      if (error.reason === 'expired') {
        alert('セッションの有効期限が切れました。再ログインしてください。\nSession has expired. Please log in again.');
        stopTokenValidation();
        forceLogoutTablet();
      }
      return;
    }

    console.log('✅ Token validated successfully');
  } catch (error) {
    console.error('❌ Token validation error:', error);
  }
}

// ============================================================
// 🔹 INITIALIZATION - Parse URL Parameters & Load Data
// ============================================================

// Parse URL parameters
function getURLParameter(name) {
  const urlParams = new URLSearchParams(window.location.search);
  return urlParams.get(name);
}

// Initialize on page load
document.addEventListener('DOMContentLoaded', async () => {
  startTabletSessionHeartbeat();

  // Display current user info
  try {
    const authData = localStorage.getItem('tabletAuth');
    if (authData) {
      const auth = JSON.parse(authData);
      const usernameDisplay = document.getElementById('currentUsername');
      if (usernameDisplay) {
        usernameDisplay.textContent = `${auth.user.firstName || ''} ${auth.user.lastName || ''}`.trim() || auth.user.username;
      }
    }
  } catch (err) {
    console.error('Error displaying user info:', err);
  }
  
  // Get factory and equipment from URL parameter, or fall back to the stored tablet auth data
  const _storedAuth = localStorage.getItem('tabletAuth');
  const _storedTablet = _storedAuth ? JSON.parse(_storedAuth)?.tablet : null;
  currentFactory = getURLParameter('factory') || _storedTablet?.factoryLocation || 'KSG加工';
  currentEquipment = getURLParameter('equipment') || _storedTablet?.設備名 || '';
  console.log('🏭 Factory:', currentFactory, '| ⚙️ Equipment:', currentEquipment);
  
  // Get product ID from URL (optional)
  currentProductId = getURLParameter('product') || '';
  if (currentProductId) {
    console.log('📦 Product ID from URL:', currentProductId);
  }
  
  // 🆕 Load equipment configuration FIRST (to get variable mappings)
  await loadEquipmentConfig();
  
  // Load users for this factory
  await loadUsers();
  
  // Load product info to determine kensaMembers
  await loadProductInfo();

  // Load tablet-assigned trouble options
  await loadTabletTroubleOptions();
  
  // Restore all fields from localStorage
  restoreAllFields();

  // If a previous submission failed, offer to retry it before the user starts work
  await checkPendingSubmission();

  // If work was already in progress before refresh, rebuild product/NG context from fallback kanban
  const restoredStartTimeInput = document.getElementById('startTime');
  if (restoredStartTimeInput && restoredStartTimeInput.value) {
    await hydrateInProgressProductContextFromFallback();
  }
  
  // Update inline info after restoring fields
  updateInlineInfo();
  
  // If work has already started (startTime has value), show inline info and collapse basic settings
  const startTimeInput = document.getElementById('startTime');
  if (startTimeInput && startTimeInput.value) {
    const inlineInfo = document.querySelector('.inline-info');
    if (inlineInfo) {
      inlineInfo.classList.add('visible');
      console.log('📋 Work already started, showing inline info');
    }
    const basicSettingsCard = document.getElementById('basicSettingsCard');
    if (basicSettingsCard) {
      basicSettingsCard.classList.add('collapsed');
      console.log('📋 Work already started, collapsing basic settings card');
    }
  }
  
  // Add event listener for poster1 dropdown changes
  const poster1Select = document.getElementById('poster1');
  if (poster1Select) {
    poster1Select.addEventListener('change', () => {
      console.log('👤 Poster1 changed to:', poster1Select.value);
      saveFieldToLocalStorage('poster1', poster1Select.value);
      checkStartButtonState();
      checkBasicSettingsAttention(); // Check attention state
      if (hasActiveTabletSession()) {
        scheduleTabletSessionSync();
      }
    });
  }
  
  // Start periodic token validation (every 5 minutes)
  startTokenValidation();
  
  // Add change listeners for all dropdowns
  const dropdowns = ['poster1', 'poster2', 'poster3'];
  dropdowns.forEach(fieldId => {
    const field = document.getElementById(fieldId);
    if (field) {
      field.addEventListener('change', () => {
        saveFieldToLocalStorage(fieldId, field.value);
        if (fieldId === 'poster1') {
          checkBasicSettingsAttention(); // Check attention state when poster1 changes
        }
        // Update inline info when any dropdown changes
        updateInlineInfo();
        if (hasActiveTabletSession()) {
          scheduleTabletSessionSync();
        }
      });
    }
  });
  
  // Add change listeners for regular text inputs (input elements)
  const textInputs = ['workTime', 'manHours'];
  textInputs.forEach(fieldId => {
    const field = document.getElementById(fieldId);
    if (field) {
      field.addEventListener('input', () => {
        saveFieldToLocalStorage(fieldId, field.value);
        if (hasActiveTabletSession()) {
          scheduleTabletSessionSync();
        }
      });
    }
  });
  
  // Add change listeners for contentEditable fields (use textContent, not value)
  const contentEditableFields = ['otherDetails', 'remarks'];
  contentEditableFields.forEach(fieldId => {
    const field = document.getElementById(fieldId);
    if (field) {
      field.addEventListener('input', () => {
        saveFieldToLocalStorage(fieldId, field.textContent);
        if (hasActiveTabletSession()) {
          scheduleTabletSessionSync();
        }
      });
    }
  });

  if (hasActiveTabletSession()) {
    scheduleTabletSessionSync({ immediate: true });
  }
});

document.addEventListener('visibilitychange', () => {
  if (!document.hidden) {
    if (hasActiveTabletSession()) {
      scheduleTabletSessionSync({ immediate: true });
    }
    // Re-subscribe to OPC variables when tab becomes visible again.
    // Tablets (especially iPads) sleep the browser, which kills the WebSocket on the
    // server side. When the screen wakes the socket may have already reconnected
    // (triggering socket.on('connect')), OR it may look connected client-side while
    // the server has already dropped it ("zombie" connection). Emitting
    // subscribe_variables here covers both cases.
    if (isEquipmentConfigLoaded) {
      const authData = localStorage.getItem('tabletAuth');
      const token = authData ? JSON.parse(authData).token : null;
      if (socket.connected) {
        socket.emit('subscribe_variables', { company: currentCompany, token });
      } else {
        // Socket hasn't reconnected yet; socket.on('connect') will re-subscribe
        socket.connect();
      }
    }
  }
});

// ============================================================
// 🔹 FETCH USERS FROM API
// ============================================================

async function loadUsers() {
  try {
    const params = new URLSearchParams({ factory: currentFactory });
    if (currentEquipment) params.set('equipment', currentEquipment);
    const response = await fetch(`${API_URL}/api/tablet/users?${params.toString()}`);
    const data = await response.json();
    
    if (data.success) {
      availableUsers = data.users;
      console.log(`✅ Loaded ${data.count} users for factory: ${currentFactory}, equipment: ${currentEquipment}`, availableUsers);
      
      // Populate dropdowns
      populateUserDropdowns();
    } else {
      console.error('❌ Failed to load users:', data.error);
    }
  } catch (error) {
    console.error('❌ Error loading users:', error);
  }
}

// Populate all user dropdowns with fetched users
function populateUserDropdowns() {
  const dropdownIds = ['poster1', 'poster2', 'poster3'];
  
  dropdownIds.forEach(id => {
    const dropdown = document.getElementById(id);
    if (dropdown) {
      // Clear existing options except the first placeholder
      dropdown.innerHTML = '<option value="">選択してください</option>';
      
      // Add users as options
      availableUsers.forEach(user => {
        const option = document.createElement('option');
        option.value = user.fullName || user.username;
        // Display format: "lastName firstName" or username if names not available
        option.textContent = user.fullName || user.username;
        dropdown.appendChild(option);
      });
      
      console.log(`✅ Populated ${id} with ${availableUsers.length} users`);
    }
  });
}

// ============================================================
// 🔹 FETCH PRODUCT INFO & SET KENSA MEMBERS
// ============================================================

// Load equipment configuration (including OPC variable mappings)
async function loadEquipmentConfig() {
  const authData = localStorage.getItem('tabletAuth');
  if (!authData) {
    console.error('❌ No tablet auth data found');
    return;
  }
  
  try {
    const auth = JSON.parse(authData);
    const tabletName = auth.tablet?.tabletName || auth.tabletName;
    
    if (!tabletName) {
      console.error('❌ No tablet name found in auth data');
      return;
    }
    
    console.log(`📡 Loading equipment config for tablet: ${tabletName}...`);
    const response = await fetch(`${API_URL}/api/tablet/equipment-config/${encodeURIComponent(tabletName)}`);
    const data = await response.json();
    
    if (data.success) {
      const equipment = data.equipment;
      console.log('✅ Equipment config loaded:', equipment);
      isManualInputMode = equipment.inputMode === 'manual';
      
      // Update variable mappings with equipment-specific values
      if (isManualInputMode) {
        await setupManualInputMode(equipment);
      } else if (equipment.opcVariables) {
        const kanbanVar = equipment.opcVariables.kanbanVariable ? equipment.opcVariables.kanbanVariable.trim() : '';
        variableMappings = {
          kanban: kanbanVar,
          productionCount: equipment.opcVariables.productionCountVariable || 'seisanSu',
          boxQuantity: equipment.opcVariables.boxQuantityVariable || 'hakoIresu'
        };
        isManualProductSelectionMode = !kanbanVar;
        // Read the raw config — variableMappings falls back to 'seisanSu' even when unset
        hasConfiguredProductionCounter = Boolean(String(equipment.opcVariables.productionCountVariable ?? '').trim());
        tabletDiag('equipment_config', {
          equipment: equipment.設備名 || '',
          manualProductMode: isManualProductSelectionMode,
          hasConfiguredProductionCounter
        });

        console.log('');
        console.log('📋 OPC VARIABLE MAPPINGS FOR THIS TABLET');
        console.log('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━');
        console.log(`設備名 (Equipment): ${equipment.設備名 || 'N/A'}`);
        console.log('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━');
        console.log(`📊 製品看板変数 (Kanban Variable): ${variableMappings.kanban || '(None - Manual Product Selection Mode)'}`);
        console.log(`📈 生産数変数 (Production Count Variable): ${variableMappings.productionCount}`);
        console.log(`📦 箱入数変数 (Box Quantity Variable): ${variableMappings.boxQuantity}`);
        console.log('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━');
        console.log('');

        const changeProductBtn = document.getElementById('changeProductBtn');
        if (isManualProductSelectionMode) {
          if (changeProductBtn) {
            changeProductBtn.style.display = 'inline-block';
          }

          // Clear any stale OPC kanban references from previous sessions
          kenyokiRHKanbanValue = null;
          latestObservedKanbanValue = null;
          localStorage.removeItem('tablet_kanbanID');
          localStorage.removeItem('tablet_lastKnownKanbanID');

          // Fetch products assigned to this equipment (or factory)
          const eqName = equipment.設備名 || currentEquipment;
          const factory = equipment.工場 || currentFactory;
          const products = await loadProductsForEquipment(eqName, factory);
          
          // If work is already in progress, keep what was restored or active
          const workInProgress = !!document.getElementById('startTime')?.value;
          if (!workInProgress) {
            const savedManualId = (eqName ? localStorage.getItem(`tablet_manualProductId_${eqName}`) : null)
              || localStorage.getItem('tablet_currentMasterRecordId');
            const savedManualKanban = localStorage.getItem('tablet_manualKanbanId');

            const savedProduct = savedManualId
              ? (products.find(p => p._id && String(p._id) === savedManualId)
                 || products.find(p => p.品番 === savedManualId && (!savedManualKanban || p.kanbanID === savedManualKanban))
                 || (savedManualKanban ? products.find(p => p.kanbanID === savedManualKanban) : null)
                 || products.find(p => p.品番 === savedManualId))
              : null;

            if (savedProduct) {
              console.log('📦 Restored previously selected product for equipment:', savedProduct);
              applyProductContext(savedProduct, { kanbanId: savedProduct.kanbanID || savedManualKanban || '' });
            } else if (products.length === 1) {
              console.log('🎯 Single product line detected! Auto-selecting product:', products[0]);
              applyProductContext(products[0], { kanbanId: products[0].kanbanID || '' });
              if (eqName) {
                localStorage.setItem(`tablet_manualProductId_${eqName}`, products[0]._id ? String(products[0]._id) : products[0].品番);
              }
            } else {
              console.log('📦 No product selected yet. Prompting selection modal...');
              clearCurrentProductContext();
              if (products.length > 1) {
                openProductSelectModal();
              }
            }
          }
        } else {
          if (changeProductBtn) {
            changeProductBtn.style.display = 'none';
          }
        }
      }
    } else {
      console.warn('⚠️ Failed to load equipment config:', data.error);
      console.log('ℹ️ Using default variable mappings');
    }
    
  } catch (error) {
    console.error('❌ Error loading equipment config:', error);
    console.log('ℹ️ Using default variable mappings');
  } finally {
    // ✅ NOW subscribe to OPC variables with correct mappings loaded
    isEquipmentConfigLoaded = true;
    if (socket.connected) {
      console.log('📡 Subscribing to OPC variables with equipment-specific mappings...');
      const authData = localStorage.getItem('tabletAuth');
      const token = authData ? JSON.parse(authData).token : null;
      socket.emit('subscribe_variables', { company: currentCompany, token });
    }
  }
}

// Helper function to load products matching equipment
async function loadProductsForEquipment(equipmentName, factory, options = {}) {
  try {
    const encodedEq = encodeURIComponent(equipmentName || '');
    const encodedFactory = encodeURIComponent(factory || '');
    const scopeParam = options.scope ? `&scope=${encodeURIComponent(options.scope)}` : '';
    const response = await fetch(`${API_URL}/api/tablet/products-by-equipment/${encodedEq}?factory=${encodedFactory}${scopeParam}`);
    const data = await response.json();
    if (data.success && Array.isArray(data.products)) {
      equipmentProductsList = data.products;
      console.log(`📦 Loaded ${equipmentProductsList.length} products for equipment:`, equipmentProductsList);
      return equipmentProductsList;
    }
  } catch (error) {
    console.error('❌ Error loading products for equipment:', error);
  }
  return [];
}

// Product Selector Modal Management
function populateProductSelectDropdown() {
  const dropdown = document.getElementById('productSelectFilterDropdown');
  if (!dropdown) return;

  // Extract unique sorted 製品名 values
  const sourceList = getProductSelectSourceList();
  const productNames = [...new Set(sourceList.map(p => p.製品名).filter(Boolean))].sort((a, b) => a.localeCompare(b, 'ja'));

  dropdown.innerHTML = `
    <option value="">📦 すべての製品名を表示 / Show All (${sourceList.length}件)</option>
    ${productNames.map(name => {
      const count = sourceList.filter(p => p.製品名 === name).length;
      return `<option value="${escapeHtml(name)}">${escapeHtml(name)} (${count}品番)</option>`;
    }).join('')}
  `;
}

// Products the picker currently offers (all, or a subset such as duplicate 品番 matches)
let productSelectSourceList = null;

function getProductSelectSourceList() {
  return productSelectSourceList || equipmentProductsList;
}

function filterProductSelectByDropdown() {
  applyProductSelectFilters();
}

// Combine the 製品名 dropdown and the 品番/製品名 search box
function applyProductSelectFilters() {
  const selectedName = document.getElementById('productSelectFilterDropdown')?.value || '';
  const query = (document.getElementById('productSelectSearchInput')?.value || '').trim().toLowerCase();
  const filtered = getProductSelectSourceList().filter(p => {
    if (selectedName && p.製品名 !== selectedName) return false;
    if (!query) return true;
    return String(p.品番 || '').toLowerCase().includes(query)
      || String(p.製品名 || '').toLowerCase().includes(query);
  });
  renderProductSelectGrid(filtered);
}

function renderProductSelectGrid(productsToRender) {
  const grid = document.getElementById('productSelectGrid');
  if (!grid) return;

  if (!productsToRender || productsToRender.length === 0) {
    grid.innerHTML = '<div style="text-align: center; padding: 24px; color: #94a3b8; font-weight: 600; grid-column: 1 / -1;">該当する製品が見つかりません / No products found</div>';
    return;
  }

  const activeManualKanban = localStorage.getItem('tablet_manualKanbanId');

  grid.innerHTML = productsToRender.map(p => {
    const cardId = p._id ? String(p._id) : p.品番;
    const isSelected = (currentMasterRecordId && p._id && String(p._id) === currentMasterRecordId)
      || (!currentMasterRecordId && p.品番 === currentProductId && (!activeManualKanban || p.kanbanID === activeManualKanban));

    return `
      <div class="product-select-card ${isSelected ? 'selected' : ''}" onclick="selectProductFromModal('${encodeURIComponent(cardId)}')">
        <div class="product-select-card-hinban">${escapeHtml(p.品番 || '')}</div>
        <div class="product-select-card-name">${escapeHtml(p.製品名 || '')}</div>
        <div class="product-select-card-meta">
          ${p['LH/RH'] ? `<span class="product-select-card-badge">${escapeHtml(p['LH/RH'])}</span>` : ''}
          ${p.設備 ? `<span class="product-select-card-badge">${escapeHtml(p.設備)}</span>` : ''}
          ${p.kanbanID ? `<span class="product-select-card-badge">KB: ${escapeHtml(p.kanbanID)}</span>` : ''}
        </div>
      </div>
    `;
  }).join('');
}

// options.products: offer only these (e.g. several products share a scanned 品番)
function openProductSelectModal(options = {}) {
  if (isManualProductLocked()) {
    showScanAlert('warn', '製品は変更できません', '別の製品にするには、データ送信またはリセットしてください。');
    return;
  }
  productSelectSourceList = Array.isArray(options.products) ? options.products : null;

  const modal = document.getElementById('productSelectModalOverlay');
  const dropdown = document.getElementById('productSelectFilterDropdown');
  const searchInput = document.getElementById('productSelectSearchInput');
  const title = document.getElementById('productSelectModalTitle');
  const subtitle = document.getElementById('productSelectModalSubtitle');
  if (title) title.textContent = options.title || '📦 対象製品を選択してください';
  if (subtitle) {
    subtitle.textContent = options.subtitle || (isManualInputMode
      ? '品番をスキャンするか、製品を選択してください。'
      : 'この設備にはかんばん変数が設定されていないため、製品を手動選択します。');
  }
  populateProductSelectDropdown();
  if (dropdown) dropdown.value = '';
  if (searchInput) searchInput.value = '';
  renderProductSelectGrid(getProductSelectSourceList());
  if (modal) {
    modal.classList.add('active');
  }
}

function closeProductSelectModal() {
  const modal = document.getElementById('productSelectModalOverlay');
  if (modal) {
    modal.classList.remove('active');
  }
  productSelectSourceList = null;
}

function selectProductFromModal(encodedCardId) {
  const targetId = decodeURIComponent(encodedCardId);
  const selected = equipmentProductsList.find(p => (p._id && String(p._id) === targetId) || p.品番 === targetId);
  if (!selected) return;
  if (isManualProductLocked()) {
    closeProductSelectModal();
    showScanAlert('warn', '製品は変更できません', '別の製品にするには、データ送信またはリセットしてください。');
    return;
  }

  console.log('👉 Operator manually selected product:', selected);
  applyProductContext(selected, {
    kanbanId: selected.kanbanID || ''
  });

  // Save manual selection to localStorage for this equipment (use _id if available)
  if (currentEquipment) {
    localStorage.setItem(`tablet_manualProductId_${currentEquipment}`, selected._id ? String(selected._id) : selected.品番);
  }

  closeProductSelectModal();
  checkStartButtonState();
  updateManualModeUI();
}

function escapeHtml(str) {
  if (!str) return '';
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#039;');
}

async function loadProductInfo() {
  if (isManualProductSelectionMode) {
    console.log('📦 Manual product selection mode is active.');
    return;
  }
  // Product will be loaded when kanban value comes in
  console.log('👁️ Waiting for OPC kanban value to load product info...');
}

// Load trouble options assigned to this tablet from server
async function loadTabletTroubleOptions() {
  try {
    const authData = localStorage.getItem('tabletAuth');
    const auth = authData ? JSON.parse(authData) : {};
    const tabletName = auth.tabletName || auth.tablet?.tabletName || getURLParameter('tabletName') || '';
    const dbName = auth.dbName || 'KSG';

    // Load from cache first for immediate responsiveness
    const cached = localStorage.getItem('tablet_trouble_options');
    if (cached) {
      try {
        currentTroubleOptions = JSON.parse(cached);
      } catch (e) {}
    }

    if (tabletName) {
      const res = await fetch(`${API_URL}/getTabletTroubleOptions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ dbName, tabletName })
      });
      if (res.ok) {
        const data = await res.json();
        currentTroubleOptions = data.items || [];
        localStorage.setItem('tablet_trouble_options', JSON.stringify(currentTroubleOptions));
        console.log('🔧 Loaded trouble options for tablet:', tabletName, currentTroubleOptions);
      }
    }
  } catch (e) {
    console.warn('⚠️ Could not load tablet trouble options:', e.message);
  }
}

// Load product info by kanbanID (called when kenyokiRHKanban value updates)
async function loadProductByKanbanID(kanbanId) {
  const normalizedKanban = normalizeKanbanValue(kanbanId);
  if (!normalizedKanban) {
    console.warn('⚠️ No kanbanID provided');
    return;
  }
  
  try {
    console.log(`📦 Fetching product for kanbanID: ${normalizedKanban}`);
    const product = await fetchValidatedProductByKanban(normalizedKanban);
    console.log('✅ Loaded product info:', product);
    applyProductContext(product, {
      kanbanId: normalizeKanbanValue(product.kanbanID) || normalizedKanban
    });
  } catch (error) {
    console.error('❌ Error loading product info:', error);
    clearCurrentProductContext();
  }
}

async function loadProductInfoOld() {
  if (!currentProductId) {
    console.warn('⚠️ No product ID specified');
    return;
  }
  
  try {
    const response = await fetch(`${API_URL}/api/tablet/product/${encodeURIComponent(currentProductId)}`);
    const data = await response.json();
    
    if (data.success) {
      const product = data.product;
      console.log('✅ Loaded product info:', product);
      
      // Set product name in header
      if (product['製品名']) {
        const productNameDisplay = document.getElementById('productNameDisplay');
        if (productNameDisplay) {
          productNameDisplay.textContent = product['製品名'];
          console.log(`✅ Set product name to: ${product['製品名']}`);
        }
      }
      
      // Set kensaMembers (default to 2 if not specified)
      const kensaMembers = product.kensaMembers || 2;
      console.log(`👥 KensaMembers: ${kensaMembers}`);
      
      // Save kensaMembers to localStorage for persistence
      localStorage.setItem('tablet_kensaMembers', kensaMembers.toString());
      
      // Show/hide columns based on kensaMembers
      updateKensaMembersDisplay(kensaMembers);
    } else {
      console.error('❌ Failed to load product:', data.error);
      // Default to 2 members if product not found
      updateKensaMembersDisplay(2);
    }
  } catch (error) {
    console.error('❌ Error loading product info:', error);
    // Default to 2 members on error
    updateKensaMembersDisplay(2);
  }
}

// Show/hide columns based on kensaMembers count
function updateKensaMembersDisplay(kensaMembers) {
  // Elements to control:
  // - poster1: visible if kensaMembers >= 1
  // - poster2: visible if kensaMembers >= 2
  // - poster3: visible if kensaMembers >= 3
  
  const elementsToControl = [
    { id: 'poster1', minMembers: 1, header: 'header-poster1', cell: 'cell-poster1' },
    { id: 'poster2', minMembers: 2, header: 'header-poster2', cell: 'cell-poster2' },
    { id: 'poster3', minMembers: 3, header: 'header-poster3', cell: 'cell-poster3' }
  ];
  
  elementsToControl.forEach(element => {
    const headerEl = document.getElementById(element.header);
    const cellEl = document.getElementById(element.cell);
    
    if (headerEl && cellEl) {
      if (kensaMembers >= element.minMembers) {
        headerEl.style.display = '';
        cellEl.style.display = '';
        console.log(`✅ Showing ${element.id} (kensaMembers: ${kensaMembers} >= ${element.minMembers})`);
      } else {
        headerEl.style.display = 'none';
        cellEl.style.display = 'none';
        console.log(`❌ Hiding ${element.id} (kensaMembers: ${kensaMembers} < ${element.minMembers})`);
      }
    }
  });
}

// ============================================================
// 🔹 UPDATE INLINE INFO (ボタン card header)
// ============================================================
function updateInlineInfo() {
  // Update product name
  const inlineProductName = document.getElementById('inlineProductName');
  if (inlineProductName) {
    inlineProductName.textContent = currentProductName || 'なし';
  }
  
  // Update Kanban ID
  const inlineKanbanId = document.getElementById('inlineKanbanId');
  const kanbanIdDisplay = document.getElementById('kanbanIdDisplay');
  if (inlineKanbanId) {
    // Get kanban value from the display (remove comma prefix if present)
    let kanbanValue = kanbanIdDisplay ? kanbanIdDisplay.textContent.replace(/^,\s*/, '') : '';
    inlineKanbanId.textContent = kanbanValue || 'なし';
  }
  
  // Update Posters (dynamic - show only those with values)
  const inlinePosters = document.getElementById('inlinePosters');
  if (inlinePosters) {
    const poster1 = document.getElementById('poster1');
    const poster2 = document.getElementById('poster2');
    const poster3 = document.getElementById('poster3');
    
    const posters = [];
    if (poster1 && poster1.value && poster1.selectedIndex > 0) {
      posters.push(poster1.options[poster1.selectedIndex].text);
    }
    if (poster2 && poster2.value && poster2.selectedIndex > 0 && poster2.closest('.info-cell')?.style.display !== 'none') {
      posters.push(poster2.options[poster2.selectedIndex].text);
    }
    if (poster3 && poster3.value && poster3.selectedIndex > 0 && poster3.closest('.info-cell')?.style.display !== 'none') {
      posters.push(poster3.options[poster3.selectedIndex].text);
    }
    
    inlinePosters.textContent = posters.length > 0 ? posters.join(', ') : '-';
  }
  
  console.log('📋 Updated inline info in ボタン card header');
}

// ============================================================
// 🔹 CONNECTION STATUS & WEBSOCKET
// ============================================================

// Update connection status indicator
function updateConnectionStatus(status) {
  const statusElement = document.getElementById('connectionStatus');
  statusElement.className = 'connection-status ' + status;
}

// Connection status
socket.on('connect', () => {
  console.log('✅ Connected to ksgServer');
  tabletDiag('socket_connect', {
    offlineS: diagDisconnectedAt ? Math.round((Date.now() - diagDisconnectedAt) / 1000) : null,
    configLoaded: isEquipmentConfigLoaded
  });
  diagDisconnectedAt = null;
  updateConnectionStatus('connected');
  // Subscribe to OPC variables only if equipment config is already loaded
  // Otherwise, loadEquipmentConfig() will subscribe after loading
  if (isEquipmentConfigLoaded) {
    console.log('🔄 Reconnected - subscribing to OPC variables');
    const authData = localStorage.getItem('tabletAuth');
    const token = authData ? JSON.parse(authData).token : null;
    socket.emit('subscribe_variables', { company: currentCompany, token });
  }
});

socket.on('disconnect', (reason) => {
  console.log('❌ Disconnected from ksgServer');
  diagDisconnectedAt = Date.now();
  tabletDiag('socket_disconnect', { reason }); // buffered, sent on reconnect
  updateConnectionStatus('disconnected');
});

socket.on('connect_error', (error) => {
  console.error('Connection error:', error);
  tabletDiag('socket_connect_error', { message: error?.message || String(error) }, 'connect_error');
  updateConnectionStatus('disconnected');
});

// 🩺 Count snapshot once a minute while work is running (start time set)
setInterval(() => {
  if (!document.getElementById('startTime')?.value) return;
  tabletDiag('count_snapshot', { lastReading: diagLastProductionReading });
}, DIAG_SNAPSHOT_MS);

// Periodic re-subscription every 5 minutes to recover from "zombie" connections
// where the client-side socket reports connected but the server has dropped the room.
setInterval(() => {
  if (isEquipmentConfigLoaded && socket.connected) {
    const authData = localStorage.getItem('tabletAuth');
    const token = authData ? JSON.parse(authData).token : null;
    socket.emit('subscribe_variables', { company: currentCompany, token });
  }
}, 5 * 60 * 1000);

// Listen for authentication errors from server
socket.on('auth_error', (data) => {
  console.error('🚫 Authentication error:', data.error);
  tabletDiag('auth_error', { error: data.error, forceLogout: Boolean(data.forceLogout) });
  if (data.forceLogout) {
    // Admin explicitly disabled this account — forced logout is appropriate
    alert('アカウントが無効化されました / Account has been disabled');
    forceLogoutTablet();
  }
});

// Calculate and update work count display
function updateWorkCount() {
  const workCountInput = document.getElementById('workCount');
  if (!workCountInput) return;
  
  if (isManualInputMode) {
    // 検査台: 作業数 is whatever was counted by scans / buttons
    workCountInput.value = Math.max(0, manualWorkCount);
    saveFieldToLocalStorage('workCount', workCountInput.value);
  } else if (seisanSuStartValue !== null && currentSeisanSuValue !== null) {
    // Only calculate if we have a starting value and current value
    const currentDelta = currentSeisanSuValue - seisanSuStartValue;
    const workCount = accumulatedWorkCountBeforeReset + Math.max(0, currentDelta);
    workCountInput.value = Math.max(0, workCount); // Don't allow negative values
    saveFieldToLocalStorage('workCount', workCountInput.value);
    console.log(`🔢 Work count: accumulated(${accumulatedWorkCountBeforeReset}) + (${currentSeisanSuValue} - ${seisanSuStartValue}) = ${workCount}`);
  } else {
    // Even with no OPC data, show accumulated count if we have one
    if (accumulatedWorkCountBeforeReset > 0) {
      workCountInput.value = accumulatedWorkCountBeforeReset;
      saveFieldToLocalStorage('workCount', workCountInput.value);
      console.log(`🔢 Work count: accumulated(${accumulatedWorkCountBeforeReset}) (no current OPC data)`);
    } else {
      workCountInput.value = 0;
      saveFieldToLocalStorage('workCount', '0');
      console.log('🔢 Work count: 0 (no starting value set)');
    }
  }
  
  // Update inline work count in defect card header
  const inlineWorkCount = document.getElementById('inlineWorkCount');
  if (inlineWorkCount) {
    if (inlineWorkCount.textContent !== workCountInput.value) {
      inlineWorkCount.textContent = workCountInput.value;
      if (typeof triggerValuePop === 'function') triggerValuePop(inlineWorkCount);
    }
  }
  
  // Update pass count whenever work count changes
  updatePassCount();
}

// A drop below seisanSuStartValue is only treated as a real counter reset (e.g. after
// a die/mold changeover) once it has held for several distinct readings and some time.
// A single 0 / glitch reading would otherwise re-baseline to 0 and inflate the count.
const OPC_RESET_CONFIRM_READINGS = 3;
const OPC_RESET_CONFIRM_MS = 20000;

function clearPendingOpcReset() {
  pendingOpcReset = null;
}

// Apply one production-count reading from OPC.
// - Bad quality: ignored.
// - Stale / non-Good: may set the baseline or move the count forward, never down or reset.
// - Good & fresh below the start value: pending reset, committed only after confirmation.
function handleProductionCountReading(varName, reading) {
  const rawValue = reading?.value;
  if (rawValue === null || rawValue === undefined) return;

  const value = parseFloat(rawValue);
  if (!Number.isFinite(value)) return;

  const diagReading = {
    value,
    quality: reading.quality,
    isStale: reading.isStale,
    dataAge: reading.dataAge,
    timestamp: reading.timestamp
  };
  const isFirstReading = diagLastProductionReading === null;
  const valueChanged = !isFirstReading && diagLastProductionReading.value !== value;
  const qualityChanged = !isFirstReading
    && (diagLastProductionReading.quality !== reading.quality || diagLastProductionReading.isStale !== reading.isStale);
  diagLastProductionReading = diagReading;
  if (isFirstReading) {
    tabletDiag('opc_first_reading', { varName, ...diagReading });
  } else if (qualityChanged) {
    tabletDiag('opc_quality_change', { varName, ...diagReading }, 'opc_quality_change');
  }

  if (reading.quality === 'Bad') {
    console.warn(`⚠️ ${varName} reading ignored (quality Bad):`, value);
    tabletDiag('opc_reading_ignored_bad', { varName, ...diagReading }, 'opc_ignored_bad');
    return;
  }

  const isTrusted = reading.quality === 'Good' && !reading.isStale;
  const isBelowStart = seisanSuStartValue !== null && value < seisanSuStartValue;

  if (!isBelowStart) {
    if (pendingOpcReset) {
      console.log(`✅ ${varName} recovered to ${value} — pending counter reset cancelled`);
      tabletDiag('opc_reset_cancelled', { varName, ...diagReading });
      clearPendingOpcReset();
    }
    if (valueChanged && seisanSuStartValue !== null) {
      // Moving count while work is running — throttled so it shows the trend only
      tabletDiag('opc_count_moving', { varName, ...diagReading }, 'opc_count_moving');
    }
    currentSeisanSuValue = value;
    console.log(`📊 ${varName} value updated:`, currentSeisanSuValue);
    updateWorkCount();
    return;
  }

  if (!isTrusted) {
    console.warn(`⚠️ ${varName} reading ${value} below start ${seisanSuStartValue} ignored (quality ${reading.quality}, stale ${reading.isStale})`);
    // Key suspect for a 作業数 stuck at 0: an untrusted drop below start is never re-baselined
    tabletDiag('opc_below_start_ignored_untrusted', { varName, ...diagReading }, 'opc_below_start_untrusted');
    return;
  }

  // Trusted reading below the start value: hold the count at the last good value
  // until the drop is confirmed.
  const readingKey = `${reading.timestamp ?? ''}|${value}`;
  if (!pendingOpcReset) {
    pendingOpcReset = {
      firstValue: value,
      firstSeenAt: Date.now(),
      readingKeys: new Set([readingKey])
    };
    console.warn(`⚠️ ${varName} dropped below start (${value} < ${seisanSuStartValue}) — waiting to confirm counter reset`);
    tabletDiag('opc_reset_pending', { varName, ...diagReading });
    return;
  }

  pendingOpcReset.readingKeys.add(readingKey);
  const heldMs = Date.now() - pendingOpcReset.firstSeenAt;
  if (pendingOpcReset.readingKeys.size < OPC_RESET_CONFIRM_READINGS || heldMs < OPC_RESET_CONFIRM_MS) {
    return;
  }

  // Confirmed counter reset
  const resetStartValue = pendingOpcReset.firstValue;
  clearPendingOpcReset();
  console.warn(`⚠️ ${varName} counter reset confirmed (${value} < ${seisanSuStartValue}, reset began at ${resetStartValue})`);
  tabletDiag('opc_reset_confirmed', {
    varName,
    ...diagReading,
    resetStartValue,
    hasUnsubmittedData: hasUnsubmittedTabletData()
  });

  if (hasUnsubmittedTabletData()) {
    // Work count we had BEFORE the reset, from the last good value
    const previousDelta = currentSeisanSuValue !== null
      ? Math.max(0, currentSeisanSuValue - seisanSuStartValue)
      : 0;
    accumulatedWorkCountBeforeReset += previousDelta;
    localStorage.setItem('accumulatedWorkCountBeforeReset', accumulatedWorkCountBeforeReset);
    console.log(`📦 Preserved accumulated work count: ${accumulatedWorkCountBeforeReset} (added ${previousDelta})`);

    // Re-baseline to where the counter restarted, so pieces made since then are kept
    seisanSuStartValue = resetStartValue;
    localStorage.setItem('seisanSuStartValue', seisanSuStartValue);
    currentSeisanSuValue = value;
    updateWorkCount();

    showOpcResetModal(accumulatedWorkCountBeforeReset);
  } else {
    // No active session — safe to silently re-baseline
    seisanSuStartValue = resetStartValue;
    localStorage.setItem('seisanSuStartValue', seisanSuStartValue);
    currentSeisanSuValue = value;
    updateWorkCount();
  }
}

// Listen for real-time variable updates (pushed from server when data changes)
socket.on('opcua_variables_update', (data) => {
  console.log('📊 Received real-time variable updates:', data);
  console.log('🔍 Available variables:', Object.keys(data.variables));
  console.log('🔍 tesgt variable details:', data.variables.tesgt);
  diagLastVariablesAt = Date.now();
  updateUIWithVariables(data.variables);
});

// Listen for immediate variable configuration updates
socket.on('variable-updated', (data) => {
  console.log('🔄 Variable configuration updated:', data);
  console.log('🔄 Requesting fresh variable data...');
  // Request fresh variable data immediately
  socket.emit('requestVariables', { company: 'KSG' });
});

// Update UI with variable data
function updateUIWithVariables(variables) {
  // 検査台 tablets have no OPC: ignore any broadcast variables
  if (isManualInputMode) return;
  console.log('🎯 Updating UI with variables:', variables);
  
  // 🆕 Use dynamic variable names from equipment config
  const kanbanVarName = variableMappings.kanban;
  const productionVarName = variableMappings.productionCount;
  
  // Check kanban variable for start button validation AND product loading (if configured)
  if (kanbanVarName) {
    const observedKanbanValue = variables[kanbanVarName] !== undefined
      ? normalizeKanbanValue(variables[kanbanVarName].value)
      : null;

    if (observedKanbanValue !== latestObservedKanbanValue) {
      latestObservedKanbanValue = observedKanbanValue;
      console.log(`📊 ${kanbanVarName} raw value updated:`, observedKanbanValue);
      void handleObservedKanbanValue(observedKanbanValue);
    }
  }
  
  // Track production count variable for work count calculation.
  // Only update when a valid value is present — keep the last known value otherwise
  // so a temporary OPC gap doesn't zero-out the work counter.
  if (variables[productionVarName] !== undefined) {
    const hadSeisanSuValue = currentSeisanSuValue !== null;
    handleProductionCountReading(productionVarName, variables[productionVarName]);
    // First counter value unlocks 開始 on manual-product tablets
    if (!hadSeisanSuValue && currentSeisanSuValue !== null) {
      checkStartButtonState();
    }
  } else {
    console.warn(`⚠️ ${productionVarName} variable not found in update, keeping last value`);
    tabletDiag('opc_production_var_missing', {
      varName: productionVarName,
      available: Object.keys(variables).length
    }, 'opc_production_var_missing');
  }
  
  // 合格数追加 (box quantity) now comes from masterDB 収容数, not OPC — see setHakoIresuValue()

  // You can add more variable mappings here
  // Example: if (variables.otherVar) { document.getElementById('someField').value = variables.otherVar.value; }
}

// Reset functions for each card
function resetBasicSettings() {
  if (confirm('基本設定をリセットしますか？')) {
    resetKanbanConflictState();
    if (isManualInputMode) resetManualInputState();
    
    // Reset all user dropdowns to first option (placeholder)
    const dropdownIds = ['poster1', 'poster2', 'poster3'];
    dropdownIds.forEach(id => {
      const dropdown = document.getElementById(id);
      if (dropdown) {
        dropdown.selectedIndex = 0;
      }
    });
    
    document.getElementById('workTime').value = '00:00';
    document.getElementById('manHours').value = '';
    document.getElementById('startTime').value = '';
    document.getElementById('stopTime').value = '00:00';
    document.getElementById('endTime').value = '';
    document.getElementById('passCount').value = '0';
    console.log('Basic settings reset');
    tabletDiag('basic_settings_reset', {});
    
    // Stop work timer
    stopWorkTimer();
    workStartTime = null;
    localStorage.removeItem('workStartTime');
    document.getElementById('workTime').value = '00:00';
    document.getElementById('manHours').value = '0';
    console.log('⏹️ Work timer cleared');
    
    // Reset seisanSu starting value and accumulated count
    seisanSuStartValue = null;
    localStorage.removeItem('seisanSuStartValue');
    accumulatedWorkCountBeforeReset = 0;
    clearPendingOpcReset();
    localStorage.removeItem('accumulatedWorkCountBeforeReset');
    console.log('🔄 Reset seisanSu starting value and accumulated count');
    updateWorkCount(); // Update to show 0
    
    // Reset defect counters
    document.querySelectorAll('.counter-number').forEach(counter => {
      counter.textContent = '0';
    });
    document.getElementById('otherDetails').value = '';
    updateDefectSum(); // Update sum after reset
    console.log('🔄 Reset defect counters');
    
    // Clear all localStorage
    clearAllLocalStorage();
    scheduleTabletSessionSync({ clear: true, immediate: true });
    
    // Re-check start button state after reset
    checkStartButtonState();
    
    // Expand basic settings card if collapsed (must happen BEFORE attention check)
    const basicSettingsCard = document.getElementById('basicSettingsCard');
    if (basicSettingsCard && basicSettingsCard.classList.contains('collapsed')) {
      basicSettingsCard.classList.remove('collapsed');
    }
    
    // Check basic settings attention state after reset (card is now expanded, so no wave)
    checkBasicSettingsAttention();
    
    // Hide inline info in ボタン card
    const inlineInfo = document.querySelector('.inline-info');
    if (inlineInfo) {
      inlineInfo.classList.remove('visible');
    }
  }
}

function resetButtonData() {
  if (confirm('ボタンデータをリセットしますか？')) {
    // Reset any button-related data if needed
    console.log('Button data reset');
  }
}

function resetDefectCounters() {
  if (document.getElementById('defectCard')?.classList.contains('defect-locked')) return;
  if (confirm('不良カウンターをリセットしますか？')) {
    document.querySelectorAll('.counter-number').forEach(counter => {
      counter.textContent = '0';
    });
    // Clear NG counter localStorage entries
    Object.keys(localStorage).filter(k => k.startsWith('tablet_ng_')).forEach(k => localStorage.removeItem(k));
    
    // Clear both text fields
    const otherDetails = document.getElementById('otherDetails');
    const remarks = document.getElementById('remarks');
    if (otherDetails) {
      otherDetails.textContent = '';
      localStorage.setItem('tablet_otherDetails', '');
    }
    if (remarks) {
      remarks.textContent = '';
      localStorage.setItem('tablet_remarks', '');
    }
    
    console.log('Defect counters reset');
    updateDefectSum(); // Update sum after reset
  }
}

// Check if start button should be enabled
function checkStartButtonState() {
  const startButton = document.getElementById('startWorkButton');
  const sendButton = document.getElementById('sendDataButton');
  const poster1Select = document.getElementById('poster1');
  const startTimeInput = document.getElementById('startTime');
  
  if (!startButton || !poster1Select || !startTimeInput) {
    return;
  }

  if (sendButton) {
    if (startTimeInput.value !== '') {
      sendButton.classList.add('submit-ready');
    } else {
      sendButton.classList.remove('submit-ready');
    }
  }
  
  // Button is enabled ONLY when:
  // 1. If kanban is configured -> valid kanban value received
  //    If manual product mode -> valid product selected (currentProductId)
  // 2. poster1 is selected
  // 3. startTime is empty (no value yet)
  const hasValidProduct = isManualProductSelectionMode
    ? Boolean(currentProductId)
    : isUsableKanbanValue(kenyokiRHKanbanValue);
  // Manual-product tablets can otherwise press 開始 before the first OPC counter value
  // arrives, leaving no start value to count from. Kanban tablets already wait for OPC.
  const waitingForProductionCounter = isManualProductSelectionMode
    && hasConfiguredProductionCounter
    && currentSeisanSuValue === null;
  const hasPoster1 = poster1Select.value !== '';
  const startTimeEmpty = startTimeInput.value === '';

  // 品番 is known but nobody picked a worker yet → turn 投稿員_1 red so they fill it in
  const needsWorker = hasValidProduct && !hasPoster1 && startTimeEmpty;
  poster1Select.classList.toggle('needs-worker', needsWorker);
  document.getElementById('header-poster1')?.classList.toggle('needs-worker', needsWorker);
  
  console.log('🔍 Start button conditions:', {
    hasValidProduct,
    isManualProductSelectionMode,
    currentProductId,
    hasPoster1,
    startTimeEmpty,
    waitingForProductionCounter,
    kanbanValue: kenyokiRHKanbanValue,
    poster1Value: poster1Select.value
  });

  if (hasValidProduct && !waitingForProductionCounter && hasPoster1 && startTimeEmpty) {
    // Enable button
    startButton.classList.remove('disabled');
    startButton.classList.add('start-ready');
    // Unlock scroll when button is enabled (user can now press start)
    document.body.classList.remove('scroll-locked');
    console.log('✅ Start button ENABLED, scroll unlocked');
  } else {
    // Disable button
    startButton.classList.add('disabled');
    startButton.classList.remove('start-ready');

    // Lock scroll when button is disabled
    if (startTimeEmpty) {
      // Work not started yet - lock at top
      document.body.classList.add('scroll-locked');
      window.scrollTo(0, 0);
      console.log('🔒 Start button DISABLED, scroll locked at TOP');
    } else {
      // Work already started - lock at bottom
      document.body.classList.add('scroll-locked');
      window.scrollTo(0, document.body.scrollHeight);
      console.log('🔒 Start button DISABLED (work started), scroll locked at BOTTOM');
    }
  }

  // Update defect counter lock state whenever kanban/poster1 changes
  updateDefectCounterState();
}

// Start work button clicked
function startWork() {
  const startTimeInput = document.getElementById('startTime');
  const startButton = document.getElementById('startWorkButton');
  
  // Double check conditions
  if (startButton.classList.contains('disabled')) {
    console.warn('⚠️ Start button is disabled');
    return;
  }
  
  // Record current time in HH:mm format
  const now = new Date();
  const hours = String(now.getHours()).padStart(2, '0');
  const minutes = String(now.getMinutes()).padStart(2, '0');
  const timeString = `${hours}:${minutes}`;
  
  startTimeInput.value = timeString;
  console.log('⏰ Work started at:', timeString);
  
  // Save start time to localStorage
  saveFieldToLocalStorage('startTime', timeString);
  
  // Start the work duration timer
  startWorkTimer();
  localStorage.setItem('workStartTime', workStartTime.getTime().toString());
  
  // Capture current seisanSu value as starting point
  if (currentSeisanSuValue !== null) {
    seisanSuStartValue = currentSeisanSuValue;
    clearPendingOpcReset();
    localStorage.setItem('seisanSuStartValue', seisanSuStartValue);
    console.log('📍 Starting seisanSu value captured:', seisanSuStartValue);
    updateWorkCount(); // Initial update to show 0
  } else {
    console.warn('⚠️ No seisanSu value available to set as starting point');
  }
  tabletDiag('work_start', {
    startCaptured: seisanSuStartValue !== null,
    lastReading: diagLastProductionReading
  });
  
  // Grey out button after recording time
  checkStartButtonState();
  
  // Collapse/hide the basic settings card
  const basicSettingsCard = document.getElementById('basicSettingsCard');
  if (basicSettingsCard) {
    basicSettingsCard.classList.add('collapsed');
    console.log('📋 Basic settings card collapsed');
  }
  
  // Show inline info in button card header
  const inlineInfo = document.querySelector('.inline-info');
  if (inlineInfo) {
    updateInlineInfo();
    inlineInfo.classList.add('visible');
    console.log('📋 Inline info now visible');
  }
  
  // Scroll to bottom then lock
  setTimeout(() => {
    window.scrollTo({
      top: document.body.scrollHeight,
      behavior: 'smooth'
    });
    // Lock scroll at bottom after scrolling completes
    setTimeout(() => {
      document.body.classList.add('scroll-locked');
      console.log('📜 Auto-scrolled to bottom and locked');
    }, 500);
  }, 100);
  
  // Check basic settings attention state (startTime is now filled)
  checkBasicSettingsAttention();
  scheduleTabletSessionSync({ immediate: true });
}

// Placeholder functions for buttons
// Validates required fields (highlighting missing ones). Returns null if invalid.
function validateSubmitRequiredFields() {
    // ✅ VALIDATION: Check required fields
    const startTimeInput = document.getElementById('startTime');
    const poster1Select = document.getElementById('poster1');
    
    const startTimeValue = startTimeInput?.value || '';
    const poster1Value = poster1Select?.value || '';
    
    const missingFields = [];
    
    // Check 開始時間 (Start Time)
    if (!startTimeValue) {
      missingFields.push('開始時間 / Start Time');
      if (startTimeInput) {
        startTimeInput.style.border = '3px solid red';
        startTimeInput.style.boxShadow = '0 0 10px rgba(255, 0, 0, 0.5)';
      }
    } else {
      // Remove red border if value exists
      if (startTimeInput) {
        startTimeInput.style.border = '';
        startTimeInput.style.boxShadow = '';
      }
    }
    
    // Check 技能員① (Poster 1)
    if (!poster1Value) {
      missingFields.push('技能員① / Inspector 1');
      if (poster1Select) {
        poster1Select.style.border = '3px solid red';
        poster1Select.style.boxShadow = '0 0 10px rgba(255, 0, 0, 0.5)';
      }
    } else {
      // Remove red border if value exists
      if (poster1Select) {
        poster1Select.style.border = '';
        poster1Select.style.boxShadow = '';
      }
    }

    // if (missingFields.length > 0) {
    //   console.warn('⚠️ Validation failed - missing required fields:', missingFields);
    // } else {
    //   console.log('✅ Validation passed - all required fields are filled');
    // }
    
    // If there are missing fields, show alert and stop submission
    if (missingFields.length > 0) {
      const message = `以下の項目を入力してください:\n\nPlease fill in the following fields:\n\n${missingFields.map(f => `• ${f}`).join('\n')}`;
      alert(message);
      console.warn('⚠️ Validation failed - missing required fields:', missingFields);
      return null; // Stop submission
    }

    return { startTimeValue, poster1Value };
}

// 送信 button: validate, then show the confirmation modal (nothing is sent yet).
// Every submit path (送信 button, kanban conflict, OPC reset modal) goes through here.
async function sendData() {
  console.log('📤 Send data clicked');
  if (!validateSubmitRequiredFields()) return;
  openSubmitConfirmModal();
}

// ============================================================
// ✅ SUBMIT CONFIRMATION MODAL
// ============================================================
// OPC can fail and stop counting, so before every submit the operator confirms
// 作業数 against the machine and can correct it. The edit only lives in this modal;
// 合格数 is recalculated from it. The original OPC value is sent for admin audit.

let submitConfirmState = null; // { opcWorkCount, workCount, editing }

// Sum of defects that count against 合格数 (same rule as updateDefectSum)
function getSubmitCountUpDefectTotal() {
  let total = 0;
  document.querySelectorAll('.counter-item').forEach(item => {
    const button = item.querySelector('.counter-button');
    const counterNumber = item.querySelector('.counter-number');
    if (!counterNumber) return;
    if (!button || button.getAttribute('data-count-up') !== 'false') {
      total += parseInt(counterNumber.textContent) || 0;
    }
  });
  return total;
}

function getSubmitDefectBreakdown() {
  const list = [];
  document.querySelectorAll('.counter-item').forEach(item => {
    const button = item.querySelector('.counter-button');
    const counterNumber = item.querySelector('.counter-number');
    if (!button || !counterNumber) return;
    const count = parseInt(counterNumber.textContent) || 0;
    if (count > 0) {
      list.push({
        name: button.getAttribute('data-defect') || '',
        count,
        countUp: button.getAttribute('data-count-up') !== 'false'
      });
    }
  });
  return list;
}

function formatSubmitHours(hours) {
  const value = Number(hours) || 0;
  return `${value.toFixed(2)} h`;
}

function renderSubmitConfirmDetails() {
  const details = document.getElementById('submitConfirmDetails');
  if (!details) return;

  updateWorkDuration();
  const now = new Date();
  const endPreview = document.getElementById('endTime')?.value
    || `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`;
  const operators = ['poster1', 'poster2']
    .map(id => document.getElementById(id)?.value || '')
    .filter(Boolean)
    .join(' / ');
  const defects = getSubmitDefectBreakdown();
  const defectHtml = defects.length > 0
    ? `<div class="submit-confirm-defects">${defects.map(d =>
        `<span class="submit-confirm-defect-chip${d.countUp ? '' : ' no-count'}">${escapeHtml(d.name)}: ${d.count}</span>`
      ).join('')}</div>`
    : '—';

  const rows = [
    ['品番', currentProductId],
    ['製品名', currentProductName],
    ['看板', isManualProductSelectionMode ? (localStorage.getItem('tablet_manualKanbanId') || '') : (getCurrentRecordKanban() || '')],
    ['技能員', operators],
    ['開始 → 終了', `${document.getElementById('startTime')?.value || '—'} → ${endPreview}`],
    ['休憩 / トラブル', `${formatSubmitHours(totalBreakHours)} / ${formatSubmitHours(totalTroubleHours)}`],
    ['工数', formatSubmitHours(document.getElementById('manHours')?.value)],
    ['収容数', hakoIresuValue || '—']
  ].map(([label, value]) => `<dt>${label}</dt><dd>${escapeHtml(String(value || '—'))}</dd>`);

  rows.push(`<dt>不良内訳</dt><dd>${defectHtml}</dd>`);

  const otherDetails = document.getElementById('otherDetails')?.textContent?.trim();
  const remarks = document.getElementById('remarks')?.textContent?.trim();
  if (otherDetails) rows.push(`<dt>その他詳細</dt><dd>${escapeHtml(otherDetails)}</dd>`);
  if (remarks) rows.push(`<dt>備考</dt><dd>${escapeHtml(remarks)}</dd>`);

  details.innerHTML = rows.join('');
}

// Recalculate 不良 / 合格数 from the confirmed 作業数 and refresh the count boxes
function renderSubmitConfirmCounts() {
  if (!submitConfirmState) return;
  const { opcWorkCount, workCount, editing } = submitConfirmState;
  const defectTotal = getSubmitCountUpDefectTotal();
  const passCount = Math.max(0, workCount - defectTotal);
  const isEdited = workCount !== opcWorkCount;

  document.getElementById('submitConfirmWorkValue').textContent = workCount.toLocaleString();
  document.getElementById('submitConfirmDefectValue').textContent = defectTotal.toLocaleString();
  document.getElementById('submitConfirmPassValue').textContent = passCount.toLocaleString();

  document.getElementById('submitConfirmWorkValue').style.display = editing ? 'none' : '';
  document.getElementById('submitConfirmWorkInput').style.display = editing ? '' : 'none';
  document.getElementById('submitConfirmWorkBox').classList.toggle('edited', isEdited || editing);

  const editBtn = document.getElementById('submitConfirmEditBtn');
  if (editing) {
    editBtn.textContent = '保存';
    editBtn.classList.remove('revert');
  } else if (isEdited) {
    editBtn.textContent = '元に戻す';
    editBtn.classList.add('revert');
  } else {
    editBtn.textContent = '編集';
    editBtn.classList.remove('revert');
  }

  document.getElementById('submitConfirmOpcNote').textContent = (isEdited || editing)
    ? `${isManualInputMode ? 'カウント値' : '機械 (OPC) の値'}: ${opcWorkCount.toLocaleString()}`
    : '';

  const errorEl = document.getElementById('submitConfirmError');
  const invalid = !(workCount > 0);
  errorEl.textContent = invalid ? '作業数は 1 以上にしてください' : '';
  document.getElementById('submitConfirmSendBtn').disabled = invalid || editing;
}

function openSubmitConfirmModal() {
  const opcWorkCount = Math.max(0, parseInt(document.getElementById('workCount')?.value, 10) || 0);
  submitConfirmState = { opcWorkCount, workCount: opcWorkCount, editing: opcWorkCount === 0 };

  const input = document.getElementById('submitConfirmWorkInput');
  input.value = opcWorkCount > 0 ? String(opcWorkCount) : '';
  input.oninput = () => {
    submitConfirmState.workCount = Math.max(0, parseInt(input.value, 10) || 0);
    renderSubmitConfirmCounts();
  };
  input.onkeydown = (e) => {
    if (e.key === 'Enter') toggleSubmitConfirmEdit();
  };

  const subtitle = document.getElementById('submitConfirmSubtitle');
  if (subtitle) {
    subtitle.textContent = isManualInputMode
      ? '作業数が実際の数量と一致しているか確認してください。違う場合は「編集」で修正できます。'
      : '作業数が機械の数値と一致しているか確認してください。違う場合は「編集」で修正できます。';
  }
  renderSubmitConfirmDetails();
  renderSubmitConfirmCounts();
  document.getElementById('submitConfirmModalOverlay').classList.add('active');
  if (submitConfirmState.editing) setTimeout(() => input.focus(), 50);
  console.log('🧾 Submit confirmation opened — OPC 作業数:', opcWorkCount);
  // 作業数 0 used to block submit; now the operator must type it in the modal
  tabletDiag(opcWorkCount === 0 ? 'submit_confirm_zero_count' : 'submit_confirm_open', {
    workCount: opcWorkCount, inputMode: isManualInputMode ? 'manual' : 'opc', lastReading: diagLastProductionReading
  });
}

function closeSubmitConfirmModal() {
  document.getElementById('submitConfirmModalOverlay')?.classList.remove('active');
  submitConfirmState = null;
}

// 編集 → open input / OK → apply / 元に戻す → back to the OPC value
function toggleSubmitConfirmEdit() {
  if (!submitConfirmState) return;
  const input = document.getElementById('submitConfirmWorkInput');

  if (submitConfirmState.editing) {
    submitConfirmState.workCount = Math.max(0, parseInt(input.value, 10) || 0);
    if (!(submitConfirmState.workCount > 0)) {
      renderSubmitConfirmCounts();
      input.focus();
      return; // stay in edit mode until > 0
    }
    submitConfirmState.editing = false;
  } else if (submitConfirmState.workCount !== submitConfirmState.opcWorkCount) {
    submitConfirmState.workCount = submitConfirmState.opcWorkCount;
    input.value = String(submitConfirmState.opcWorkCount);
  } else {
    submitConfirmState.editing = true;
    input.value = submitConfirmState.workCount > 0 ? String(submitConfirmState.workCount) : '';
    setTimeout(() => { input.focus(); input.select(); }, 50);
  }
  renderSubmitConfirmCounts();
}

async function confirmAndSendData() {
  if (!submitConfirmState || submitConfirmState.editing) return;
  const { opcWorkCount, workCount } = submitConfirmState;
  if (!(workCount > 0)) {
    renderSubmitConfirmCounts();
    return;
  }

  const confirmedCounts = {
    workCount,
    passCount: Math.max(0, workCount - getSubmitCountUpDefectTotal()),
    opcWorkCount,
    // Only an OPC value corrected by hand counts as 手動修正; 検査台 counts are always manual
    workCountManual: !isManualInputMode && workCount !== opcWorkCount
  };
  closeSubmitConfirmModal();
  await submitTabletData(confirmedCounts);
}

// Actually send to the server, using the counts confirmed in the modal.
async function submitTabletData(confirmedCounts) {
  try {
    const validated = validateSubmitRequiredFields();
    if (!validated) return;
    const { startTimeValue, poster1Value } = validated;
    const workCountValue = confirmedCounts.workCount;
    if (confirmedCounts.workCountManual) {
      console.warn(`✏️ 作業数 manually edited at submit: OPC ${confirmedCounts.opcWorkCount} → ${workCountValue}`);
      tabletDiag('submit_work_count_edited', { opcWorkCount: confirmedCounts.opcWorkCount, workCount: workCountValue });
    }

    // Auto-set end time to current time
    const endTimeInput = document.getElementById('endTime');
    if (endTimeInput && !endTimeInput.value) {
      const nowEnd = new Date();
      const endHH = String(nowEnd.getHours()).padStart(2, '0');
      const endMM = String(nowEnd.getMinutes()).padStart(2, '0');
      endTimeInput.value = `${endHH}:${endMM}`;
      saveFieldToLocalStorage('endTime', endTimeInput.value);
      console.log('⏰ End time auto-set:', endTimeInput.value);
    }
    
    // Force recalculate work duration so manHours is up to date
    updateWorkDuration();

    const { kanbanId: resolvedKanbanID, product: resolvedProduct } = await resolveProductContextForSubmit();
    let resolvedProductId = resolvedProduct?.品番 || currentProductId || '';
    let resolvedProductName = resolvedProduct?.['製品名'] || currentProductName || '';
    let resolvedKanban = resolvedProduct?.kanbanID || resolvedKanbanID || localStorage.getItem('tablet_manualKanbanId') || '';
    let resolvedMasterRecordId = resolvedProduct?._id ? String(resolvedProduct._id) : (resolvedProduct?.masterRecordId || currentMasterRecordId || '');

    if (resolvedProduct) {
      currentProductId = resolvedProductId;
      currentProductName = resolvedProductName;
      currentMasterRecordId = resolvedMasterRecordId;
      if (resolvedProductName) {
        localStorage.setItem('tablet_currentProductName', resolvedProductName);
      }
      if (resolvedProductId) {
        localStorage.setItem('tablet_currentProductId', resolvedProductId);
      }
      if (resolvedMasterRecordId) {
        localStorage.setItem('tablet_currentMasterRecordId', resolvedMasterRecordId);
      }
      if (!isManualProductSelectionMode) {
        persistLastKnownKanban(resolvedProduct.kanbanID || resolvedKanbanID);
      }
      console.log('✅ Resolved product data from master before submit:', {
        kanbanID: resolvedKanban,
        品番: resolvedProductId,
        製品名: resolvedProductName,
        masterRecordId: resolvedMasterRecordId
      });
    }

    // Gather all defect data with proper names
    const defectButtons = document.querySelectorAll('.counter-button');
    const defectNumbers = document.querySelectorAll('.counter-number');
    const defectData = {};
    
    defectButtons.forEach((button, index) => {
      const defectName = button.getAttribute('data-defect');
      const count = parseInt(defectNumbers[index].textContent) || 0;
      defectData[defectName] = count;
    });
    
    // Prepare submission data
    const submissionData = {
      工場: currentFactory || '',
      品番: resolvedProductId,
      製品名: resolvedProductName,
      kanbanID: resolvedKanban,
      masterRecordId: resolvedMasterRecordId,
      ngGroupId: resolvedProduct?.ngGroupId || '',
      hakoIresu: hakoIresuValue || 0,
      'LH/RH': resolvedProduct?.['LH/RH'] ?? currentProductLhRh ?? '',
      '技能員①': poster1Value,
      '技能員②': document.getElementById('poster2')?.value || '',
      良品数: confirmedCounts.passCount,
      工数: parseFloat(document.getElementById('manHours')?.value) || 0,
      ...defectData,
      その他詳細: document.getElementById('otherDetails')?.textContent || '',
      開始時間: startTimeValue,
      終了時間: endTimeInput?.value || '',
      休憩時間: totalBreakHours || 0,
      trouble_time: totalTroubleMinutes || 0,
      trouble_details: currentTroubleDetails || {},
      機械トラブル時間: totalTroubleHours || 0,
      備考: document.getElementById('remarks')?.textContent || '',
      '工数（除外工数）': 0,
      // Audit only — server stores these for the admin page, not Google Sheets
      opcWorkCount: confirmedCounts.opcWorkCount,
      workCountManual: confirmedCounts.workCountManual,
      inputMode: isManualInputMode ? 'manual' : 'opc'
    };
    
    console.log('📊 Submitting data:', submissionData);
    tabletDiag('submit_attempt', { workCount: workCountValue });
    
    // Persist the submission to localStorage BEFORE sending.
    // If anything goes wrong (network, server error, browser crash), the data
    // survives and will be offered for retry on the next page load.
    localStorage.setItem(PENDING_SUBMISSION_KEY, JSON.stringify({
      data: submissionData,
      savedAt: new Date().toISOString()
    }));

    // Update 作業数 display on uploading modal
    const uploadingWorkCountEl = document.getElementById('uploadingWorkCount');
    if (uploadingWorkCountEl) {
      uploadingWorkCountEl.textContent = Number(workCountValue).toLocaleString();
    }

    // Show uploading modal
    const uploadingModal = document.getElementById('uploadingModalOverlay');
    if (uploadingModal) {
      uploadingModal.classList.add('active');
    }

    // Get auth token
    const authData = localStorage.getItem('tabletAuth');
    if (!authData) {
      if (uploadingModal) uploadingModal.classList.remove('active');
      alert('認証情報が見つかりません。\nAuth info missing — data has been saved and can be retried after logging back in.\n送信データは保存されました。再ログイン後に再送信できます。');
      return;
    }
    const auth = JSON.parse(authData);
    const token = auth.token;
    const tabletName = auth.tablet?.tabletName || auth.tabletName || '';

    // Submit to server with Authorization header
    const response = await fetch(`${API_URL}/api/tablet/submit`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${token}`,
        'X-Tablet-Name': encodeURIComponent(tabletName)
      },
      body: JSON.stringify(submissionData)
    });

    const result = await response.json();

    if (!response.ok) {
      // Auth errors: do NOT log out — data is already saved as pending.
      // User can reload and retry without losing anything.
      if (response.status === 401 || response.status === 403) {
        throw new Error('認証エラー。送信データは保存されました。再読み込みして再試行してください。\nAuth error — data saved. Reload to retry.');
      }
      throw new Error(result.error || 'Submission failed');
    }

    if (result.success) {
      // Success — safe to remove the pending copy
      localStorage.removeItem(PENDING_SUBMISSION_KEY);

      if (uploadingModal) uploadingModal.classList.remove('active');
      console.log('✅ Data submitted successfully:', result);
      tabletDiag('submit_success', { workCount: workCountValue });
      alert('データが正常に送信されました！');

      clearAllFields();
      window.location.reload();
    } else {
      throw new Error(result.error || 'Submission failed');
    }

  } catch (error) {
    const uploadingModal = document.getElementById('uploadingModalOverlay');
    if (uploadingModal) uploadingModal.classList.remove('active');

    console.error('❌ Error submitting data:', error);
    tabletDiag('submit_failed', { message: error?.message || String(error) });
    alert('データ送信エラー:\n' + error.message + '\n\n送信データは保存されました。再読み込みして再試行できます。\nData has been saved — reload to retry.');
  }
}

// Helper function to clear all fields after submission
function clearAllFields() {
  resetKanbanConflictState();
  if (isManualInputMode) resetManualInputState();
  const startTimeInput = document.getElementById('startTime');
  if (startTimeInput) {
    startTimeInput.value = ''; // Clear start time
    
    // Stop work timer
    stopWorkTimer();
    workStartTime = null;
    localStorage.removeItem('workStartTime');
    document.getElementById('workTime').value = '00:00';
    document.getElementById('manHours').value = '0';
    console.log('⏹️ Work timer cleared');
    
    // Reset seisanSu starting value and accumulated count
    seisanSuStartValue = null;
    localStorage.removeItem('seisanSuStartValue');
    accumulatedWorkCountBeforeReset = 0;
    clearPendingOpcReset();
    localStorage.removeItem('accumulatedWorkCountBeforeReset');
    console.log('🔄 Reset seisanSu starting value and accumulated count');
    updateWorkCount(); // Update to show 0
    
    // Reset defect counters
    document.querySelectorAll('.counter-number').forEach(counter => {
      counter.textContent = '0';
    });
    
    // Clear both text fields
    const otherDetails = document.getElementById('otherDetails');
    const remarks = document.getElementById('remarks');
    if (otherDetails) {
      otherDetails.textContent = '';
      localStorage.setItem('tablet_otherDetails', '');
    }
    if (remarks) {
      remarks.textContent = '';
      localStorage.setItem('tablet_remarks', '');
    }
    
    updateDefectSum(); // Update sum after reset
    console.log('🔄 Reset defect counters');
    
    // Reset stopTime, endTime, poster1, poster2
    const stopTimeEl = document.getElementById('stopTime');
    if (stopTimeEl) { stopTimeEl.value = ''; }
    const endTimeEl = document.getElementById('endTime');
    if (endTimeEl) { endTimeEl.value = ''; }
    const poster1El = document.getElementById('poster1');
    if (poster1El) { poster1El.value = ''; }
    const poster2El = document.getElementById('poster2');
    if (poster2El) { poster2El.value = ''; }
    console.log('🔄 Reset stopTime, endTime, poster1, poster2');
    
    // Reset break/trouble hour accumulators
    totalBreakHours = 0;
    totalTroubleHours = 0;
    totalTroubleMinutes = 0;
    currentTroubleDetails = {};
    currentTroubleName = '';
    localStorage.removeItem('tablet_totalBreakHours');
    localStorage.removeItem('tablet_totalTroubleHours');
    localStorage.removeItem('tablet_totalTroubleMinutes');
    localStorage.removeItem('tablet_trouble_details');
    localStorage.removeItem('tablet_currentTroubleName');
    console.log('🔄 Reset break/trouble time accumulators');
    
    // Clear all localStorage
    clearAllLocalStorage();
    
    checkStartButtonState(); // Re-check button state
    checkBasicSettingsAttention(); // Check attention state after clearing
  }
}

// On page load, check if a previous submission failed and offer to retry it.
async function checkPendingSubmission() {
  const raw = localStorage.getItem(PENDING_SUBMISSION_KEY);
  if (!raw) return;

  let pending;
  try {
    pending = JSON.parse(raw);
  } catch (e) {
    localStorage.removeItem(PENDING_SUBMISSION_KEY);
    return;
  }

  const savedAt = new Date(pending.savedAt).toLocaleString('ja-JP');
  const retry = confirm(
    `前回の送信が失敗しました (${savedAt})\n` +
    `保存されたデータを再送信しますか？\n\n` +
    `Previous submission failed at ${savedAt}.\n` +
    `Retry sending the saved data?`
  );

  if (retry) {
    await resubmitPendingData(pending.data);
  } else {
    const discard = confirm(
      '送信データを破棄しますか？\n破棄すると元に戻せません。\n\n' +
      'Discard the unsent data?\nThis cannot be undone.'
    );
    if (discard) {
      localStorage.removeItem(PENDING_SUBMISSION_KEY);
    }
    // If user cancels discard, data stays — offered again on next reload
  }
}

async function resubmitPendingData(submissionData) {
  const authData = localStorage.getItem('tabletAuth');
  if (!authData) {
    alert('再送信するにはログインが必要です。\nPlease log in to retry the submission.');
    return;
  }

  const auth = JSON.parse(authData);
  const tabletName = auth.tablet?.tabletName || auth.tabletName || '';

  const uploadingModal = document.getElementById('uploadingModalOverlay');
  const uploadingWorkCountEl = document.getElementById('uploadingWorkCount');
  if (uploadingWorkCountEl) {
    const rawCount = submissionData?.作業数 || document.getElementById('workCount')?.value || 0;
    uploadingWorkCountEl.textContent = Number(rawCount).toLocaleString();
  }
  if (uploadingModal) uploadingModal.classList.add('active');

  try {
    const response = await fetch(`${API_URL}/api/tablet/submit`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${auth.token}`,
        'X-Tablet-Name': encodeURIComponent(tabletName)
      },
      body: JSON.stringify(submissionData)
    });

    const result = await response.json();
    if (response.ok && result.success) {
      localStorage.removeItem(PENDING_SUBMISSION_KEY);
      if (uploadingModal) uploadingModal.classList.remove('active');
      alert('再送信が成功しました！\nData resubmitted successfully!');
    } else {
      if (uploadingModal) uploadingModal.classList.remove('active');
      alert(
        '再送信に失敗しました。後で再試行してください。\n' +
        'Retry failed — data is still saved for the next attempt.\n\n' +
        (result.error || '')
      );
    }
  } catch (error) {
    if (uploadingModal) uploadingModal.classList.remove('active');
    alert('再送信エラー: ' + error.message + '\n\nデータは保存されたままです。\nData is still saved.');
  }
}

function setWorkStartTime() {
  console.log('Work start time clicked');
}

function pauseWork() {
  console.log('⏸️ Pause work clicked - starting break timer');
  startBreakTimer();
}

function setWorkStopTime() {
  console.log('Work stop time clicked');
}

function setWorkEndTime() {
  console.log('🔧 Machine trouble clicked - opening trouble selection');
  openTroubleSelectModal();
}

function addInspectionCount() {
  console.log('Add inspection count clicked');
}

function completeInspection() {
  console.log('Complete inspection clicked');
}

function sendInspectionData() {
  console.log('Send inspection data clicked');
}

function editRemarks() {
  const remarksDisplay = document.getElementById('remarks');
  const otherDetails = document.getElementById('otherDetails');
  
  if (!remarksDisplay || !otherDetails) return;
  const editButton = document.getElementById('editRemarksButton');
  
  // Toggle contentEditable for both fields
  if (remarksDisplay.contentEditable === 'true') {
    // Currently editing - save and disable edit mode
    remarksDisplay.contentEditable = 'false';
    remarksDisplay.style.background = '#f9f9f9';
    remarksDisplay.style.cursor = 'default';
    
    otherDetails.contentEditable = 'false';
    otherDetails.style.background = '#f9f9f9';
    otherDetails.style.cursor = 'default';

    if (editButton) {
      editButton.textContent = '編集';
      editButton.classList.remove('saving');
    }
    
    // Save to localStorage
    localStorage.setItem('tablet_remarks', remarksDisplay.textContent);
    localStorage.setItem('tablet_otherDetails', otherDetails.textContent);
    
    console.log('✅ Remarks saved:', {
      remarks: remarksDisplay.textContent,
      otherDetails: otherDetails.textContent
    });
  } else {
    // Enable edit mode for both fields
    remarksDisplay.contentEditable = 'true';
    remarksDisplay.style.background = '#fff';
    remarksDisplay.style.cursor = 'text';
    
    otherDetails.contentEditable = 'true';
    otherDetails.style.background = '#fff';
    otherDetails.style.cursor = 'text';

    if (editButton) {
      editButton.textContent = '保存';
      editButton.classList.add('saving');
    }
    
    otherDetails.focus();
    console.log('✏️ Remarks edit mode enabled');
  }
}

function viewInspectionList() {
  console.log('View inspection list clicked');
}

// Calculate total defects and update display
function updateDefectSum() {
  const counterItems = document.querySelectorAll('.counter-item');
  let total = 0;
  counterItems.forEach(item => {
    const button = item.querySelector('.counter-button');
    const counterNumber = item.querySelector('.counter-number');
    if (!counterNumber) return;
    // Only add to total if countUp is not explicitly set to 'false'
    const countUp = !button || button.getAttribute('data-count-up') !== 'false';
    if (countUp) {
      total += parseInt(counterNumber.textContent) || 0;
    }
  });
  
  const defectSumDisplay = document.getElementById('defectSum');
  if (defectSumDisplay) {
    if (defectSumDisplay.textContent !== String(total)) {
      defectSumDisplay.textContent = total;
      if (typeof triggerValuePop === 'function') triggerValuePop(defectSumDisplay);
    }
  }
  
  console.log('🔴 Total defects (countUp only):', total);
  
  // Update counter colors based on values
  updateDefectCounterColors();
  
  // Update pass count whenever defects change
  updatePassCount();
}

// Update counter display colors: black if 0, red if > 0
function updateDefectCounterColors() {
  const counterDisplays = document.querySelectorAll('.counter-display');
  counterDisplays.forEach(display => {
    const counterNumber = display.querySelector('.counter-number');
    if (counterNumber) {
      const value = parseInt(counterNumber.textContent) || 0;
      display.style.color = value > 0 ? '#c62828' : '#424242';
    }
  });
}

// Lock/unlock defect counters based on conditions
function updateDefectCounterState() {
  const defectCard = document.getElementById('defectCard');
  if (!defectCard) return;

  const poster1 = document.getElementById('poster1');
  const poster1Empty = !poster1 || poster1.value === '';

  const noProductOrKanban = isManualProductSelectionMode
    ? !currentProductId
    : !isUsableKanbanValue(kenyokiRHKanbanValue);
  const breakActive = breakStartTime !== null;
  const troubleActive = troubleStartTime !== null;

  if (noProductOrKanban || poster1Empty || breakActive || troubleActive) {
    defectCard.classList.add('defect-locked');
    console.log('🔒 Defect counters locked:', { noProductOrKanban, isManualProductSelectionMode, currentProductId, poster1Empty, breakActive, troubleActive });
  } else {
    defectCard.classList.remove('defect-locked');
    console.log('🔓 Defect counters unlocked');
  }
}

// Calculate and update pass count: workCount - defects
function updatePassCount() {
  const workCountInput = document.getElementById('workCount');
  const passCountInput = document.getElementById('passCount');
  const defectSumDisplay = document.getElementById('defectSum');
  
  if (!workCountInput || !passCountInput || !defectSumDisplay) return;
  
  const workCount = parseInt(workCountInput.value) || 0;
  const defects = parseInt(defectSumDisplay.textContent) || 0;
  const passCount = Math.max(0, workCount - defects); // Don't allow negative
  
  passCountInput.value = passCount;
  saveFieldToLocalStorage('passCount', passCount);
  console.log(`✅ Pass count: ${workCount} - ${defects} = ${passCount}`);
  
  // Update inline pass count in defect card header
  const inlinePassCount = document.getElementById('inlinePassCount');
  if (inlinePassCount) {
    if (inlinePassCount.textContent !== String(passCount)) {
      inlinePassCount.textContent = passCount;
      if (typeof triggerValuePop === 'function') triggerValuePop(inlinePassCount);
    }
  }

  if (hasActiveTabletSession()) {
    scheduleTabletSessionSync();
  }
}

// ============================================================
// 🔹 DYNAMIC NG BUTTONS
// ============================================================

// Color helper utilities
function _hexToRgb(hex) {
  const h = (hex || '#f44336').replace('#', '');
  if (h.length !== 6) return { r: 244, g: 67, b: 54 };
  return {
    r: parseInt(h.substring(0, 2), 16),
    g: parseInt(h.substring(2, 4), 16),
    b: parseInt(h.substring(4, 6), 16)
  };
}
function _mixWithWhite(hex, ratio) {
  const { r, g, b } = _hexToRgb(hex);
  return `rgb(${Math.round(r * ratio + 255 * (1 - ratio))},${Math.round(g * ratio + 255 * (1 - ratio))},${Math.round(b * ratio + 255 * (1 - ratio))})`;
}
function _darkenColor(hex, ratio) {
  const { r, g, b } = _hexToRgb(hex);
  return `rgb(${Math.round(r * ratio)},${Math.round(g * ratio)},${Math.round(b * ratio)})`;
}

// Render NG buttons dynamically from the product's assigned NG group
function renderNGButtons(ngGroup) {
  currentNGGroup = ngGroup;
  const container = document.getElementById('ngButtonsContainer');
  if (!container) return;

  if (!ngGroup || !ngGroup.items || ngGroup.items.length === 0) {
    container.innerHTML = '<p style="color:#bdbdbd;font-size:13px;padding:8px;grid-column:1/-1;">不良グループが割り当てられていません</p>';
    updateDefectSum();
    return;
  }

  container.innerHTML = ngGroup.items.map((item, index) => {
    const color = item.color || '#f44336';
    const countUp = item.countUp !== false;
    const defectName = item.name || `NG_${index}`;
    const savedCount = localStorage.getItem(`tablet_ng_${defectName}`) || '0';

    const bgColor  = _mixWithWhite(color, 0.18);
    const bdColor  = _mixWithWhite(color, 0.50);
    const txtColor = _darkenColor(color, 0.65);

    return `
      <div class="counter-item">
        <div class="counter-display">
          <span class="counter-number">${savedCount}</span>
        </div>
        <div class="counter-button"
             data-defect="${defectName.replace(/"/g, '&quot;')}"
             data-count-up="${countUp}"
             style="background:${bgColor};border-color:${bdColor};color:${txtColor};">
          ${defectName}
        </div>
      </div>
    `;
  }).join('');

  attachNGButtonListeners();
  updateDefectSum();
  console.log(`🔴 Rendered ${ngGroup.items.length} NG buttons (group: ${ngGroup.groupName})`);
}

// Attach click handlers to dynamically rendered NG buttons
function attachNGButtonListeners() {
  const container = document.getElementById('ngButtonsContainer');
  if (!container) return;

  container.querySelectorAll('.counter-button').forEach(button => {
    // Compute hover background (slightly more saturated than normal)
    const normalBg = button.style.background;
    const hoverBg  = button.style.borderColor || normalBg;

    button.addEventListener('mouseenter', () => { button.style.background = hoverBg; });
    button.addEventListener('mouseleave', () => { button.style.background = normalBg; });
    button.addEventListener('mousedown',  () => { button.style.background = hoverBg; });

    button.addEventListener('click', function () {
      if (document.getElementById('defectCard')?.classList.contains('defect-locked')) return;
      const counterDisplay = this.previousElementSibling;
      const counterNumber = counterDisplay.querySelector('.counter-number');
      const currentCount = parseInt(counterNumber.textContent);
      counterNumber.textContent = currentCount + 1;
      const defectName = this.getAttribute('data-defect');
      localStorage.setItem(`tablet_ng_${defectName}`, currentCount + 1);
      updateDefectSum();
    });
  });

  container.querySelectorAll('.counter-display').forEach(display => {
    display.addEventListener('click', function () {
      if (document.getElementById('defectCard')?.classList.contains('defect-locked')) return;
      const counterNumber = this.querySelector('.counter-number');
      const currentCount = parseInt(counterNumber.textContent);
      if (currentCount > 0) {
        counterNumber.textContent = currentCount - 1;
        const button = this.nextElementSibling;
        const defectName = button?.getAttribute('data-defect');
        if (defectName) localStorage.setItem(`tablet_ng_${defectName}`, currentCount - 1);
        updateDefectSum();
      }
    });
  });
}

// Trigger a CSS animation to draw the eye to updated numbers
function triggerValuePop(element) {
  if (!element) return;
  element.classList.remove('value-changed');
  void element.offsetWidth; // trigger reflow
  element.classList.add('value-changed');
  setTimeout(() => {
    if (element) element.classList.remove('value-changed');
  }, 400);
}

// ============================================================
// 🔄 OPC RESET DETECTION MODAL
// ============================================================

function showOpcResetModal(preservedCount) {
  const overlay = document.getElementById('opcResetModalOverlay');
  if (!overlay) return;

  // Update the displayed preserved count
  const countDisplay = document.getElementById('opcResetPreservedCount');
  if (countDisplay) {
    countDisplay.textContent = preservedCount;
  }

  overlay.classList.add('active');
  console.log('🔔 Showing OPC reset modal — preserved count:', preservedCount);
}

function hideOpcResetModal() {
  const overlay = document.getElementById('opcResetModalOverlay');
  if (overlay) {
    overlay.classList.remove('active');
  }
}

// User chose to submit current data immediately
async function opcResetSubmitData() {
  hideOpcResetModal();
  await sendData();
}

// User chose to continue working — accumulated count is already preserved
function opcResetContinueWorking() {
  hideOpcResetModal();
  console.log('✅ User chose to continue working after OPC reset — accumulated count preserved:', accumulatedWorkCountBeforeReset);
}

// ============================================================
// 🧾 MANUAL INPUT MODE (検査台 — no OPC)
// ============================================================
// Equipment with inputMode 'manual' is an inspection table: no OPC counter, no kanban.
// - Product: picked from all factory products, or by scanning a 品番 QR (USB scanner = keyboard + Enter).
// - Locked once chosen; only データ送信 or 全リセット unlocks it.
// - 作業数: each further scan of the same 品番 (after 作業開始) adds 収容数; ± adjusts by hand.
// Rules are expected to change — see docs/manual-inspection-tablet-plan.md.

async function setupManualInputMode(equipment) {
  variableMappings = { kanban: '', productionCount: '', boxQuantity: '' };
  isManualProductSelectionMode = true; // reuse the manual product-selection path (restore, submit lookup)
  hasConfiguredProductionCounter = false;

  kenyokiRHKanbanValue = null;
  latestObservedKanbanValue = null;
  localStorage.removeItem('tablet_kanbanID');
  localStorage.removeItem('tablet_lastKnownKanbanID');

  manualWorkCount = Math.max(0, parseInt(localStorage.getItem(MANUAL_WORK_COUNT_KEY), 10) || 0);
  document.body.classList.add('manual-input-mode');
  const changeProductBtn = document.getElementById('changeProductBtn');
  if (changeProductBtn) changeProductBtn.style.display = 'inline-block';

  const eqName = equipment.設備名 || currentEquipment;
  const factory = currentFactory || (Array.isArray(equipment.工場) ? equipment.工場[0] : equipment.工場) || '';
  const products = await loadProductsForEquipment(eqName, factory, { scope: 'factory' });
  console.log(`🧾 Manual input mode (検査台) — ${products.length} products available`);

  // Restore the product locked before a reload (cleared on submit / reset)
  const savedId = eqName ? localStorage.getItem(`tablet_manualProductId_${eqName}`) : null;
  const savedProduct = savedId ? products.find(p => p._id && String(p._id) === savedId) : null;
  if (savedProduct) {
    applyProductContext(savedProduct, { kanbanId: savedProduct.kanbanID || '' });
    console.log('🔒 Restored locked product:', savedProduct.品番);
  } else {
    clearCurrentProductContext();
  }
  updateManualModeUI();
}

function isManualProductLocked() {
  return isManualInputMode && Boolean(currentProductId);
}

function updateManualModeUI() {
  if (!isManualInputMode) return;
  const header = document.getElementById('inspectionAddHeader');
  if (header) header.textContent = '作業数追加';

  const boxBtn = document.getElementById('manualAddBoxBtn');
  if (boxBtn) {
    boxBtn.textContent = hakoIresuValue ? `+${hakoIresuValue}` : '+収容数';
  }

  const changeProductBtn = document.getElementById('changeProductBtn');
  if (changeProductBtn) {
    const locked = isManualProductLocked();
    changeProductBtn.textContent = locked ? '🔒 製品固定中' : '📦 製品選択 / 品番スキャン';
    changeProductBtn.classList.toggle('locked', locked);
  }
  updateManualQrStatus();
}

// Called from 全リセット and after a successful submit
function resetManualInputState() {
  manualWorkCount = 0;
  localStorage.removeItem(MANUAL_WORK_COUNT_KEY);
  if (currentEquipment) localStorage.removeItem(`tablet_manualProductId_${currentEquipment}`);
  localStorage.removeItem(QR_LOADED_KEY);
  localStorage.removeItem(QR_USED_KEY);
  clearCurrentProductContext();
  updateWorkCount();
  updateManualModeUI();
  checkStartButtonState();
}

function hasManualWorkStarted() {
  return Boolean(document.getElementById('startTime')?.value);
}

// Returns true if the count changed
function addManualWorkCount(delta) {
  if (!isManualInputMode) return false;
  if (!currentProductId) {
    showScanAlert('warn', '製品が選択されていません', '品番をスキャンするか、製品を選択してください。');
    return false;
  }
  if (!hasManualWorkStarted()) {
    showScanAlert('warn', '作業開始を押してください', '作業開始後にカウントできます。');
    return false;
  }
  const next = Math.max(0, manualWorkCount + delta);
  if (next === manualWorkCount) return false;
  manualWorkCount = next;
  localStorage.setItem(MANUAL_WORK_COUNT_KEY, String(manualWorkCount));
  updateWorkCount();
  scheduleTabletSessionSync();
  console.log(`🧾 Manual 作業数 ${delta > 0 ? '+' : ''}${delta} → ${manualWorkCount}`);
  return true;
}

function addManualBoxCount({ silent = false } = {}) {
  if (!hakoIresuValue) {
    showScanAlert('warn', '収容数が登録されていません', 'この製品には収容数がありません。「±」で数量を入力してください。');
    return false;
  }
  const added = addManualWorkCount(hakoIresuValue);
  if (added && !silent) showScanToast(`+${hakoIresuValue}  (作業数 ${manualWorkCount.toLocaleString()})`);
  return added;
}

// ± adjust dialog
function openManualAdjustModal() {
  if (!currentProductId || !hasManualWorkStarted()) {
    addManualWorkCount(0); // shows the right warning
    return;
  }
  document.getElementById('manualAdjustCurrent').textContent = manualWorkCount.toLocaleString();
  document.getElementById('manualAdjustError').textContent = '';
  const input = document.getElementById('manualAdjustInput');
  input.value = '';
  document.getElementById('manualAdjustModalOverlay').classList.add('active');
  setTimeout(() => input.focus(), 50);
}

function closeManualAdjustModal() {
  document.getElementById('manualAdjustModalOverlay')?.classList.remove('active');
}

function applyManualAdjust(sign) {
  const amount = parseInt(document.getElementById('manualAdjustInput').value, 10);
  const errorEl = document.getElementById('manualAdjustError');
  if (!(amount > 0)) {
    errorEl.textContent = '1 以上の数量を入力してください';
    return;
  }
  if (sign < 0 && amount > manualWorkCount) {
    errorEl.textContent = `現在の作業数 (${manualWorkCount}) より多くは減らせません`;
    return;
  }
  closeManualAdjustModal();
  if (addManualWorkCount(sign * amount)) {
    showScanToast(`${sign > 0 ? '+' : '−'}${amount}  (作業数 ${manualWorkCount.toLocaleString()})`);
  }
}

// Full-screen scan error / warning (tap 閉じる to dismiss)
function showScanAlert(type, title, detail = '') {
  const box = document.getElementById('scanAlertBox');
  if (!box) return;
  if (typeof closeScanInfo === 'function') closeScanInfo();
  box.className = `scan-alert ${type === 'error' ? 'error' : 'warn'}`;
  document.getElementById('scanAlertTitle').textContent = title;
  document.getElementById('scanAlertDetail').textContent = detail;
  document.getElementById('scanAlertOverlay').classList.add('active');
  if (type === 'error') playScanErrorBeep();
}

function closeScanAlert() {
  document.getElementById('scanAlertOverlay')?.classList.remove('active');
}

let scanToastTimer = null;
function showScanToast(text) {
  const toast = document.getElementById('scanToast');
  if (!toast) return;
  toast.textContent = text;
  toast.classList.add('show');
  clearTimeout(scanToastTimer);
  scanToastTimer = setTimeout(() => toast.classList.remove('show'), 1500);
}

// Scan success beep (same sound as nodaSystem's scan beep). Tablets block audio until the
// page has been touched once, so prime it silently on the first tap.
const scanSuccessAudio = typeof Audio !== 'undefined' ? new Audio('sounds/scan-success.mp3') : null;
if (scanSuccessAudio) {
  scanSuccessAudio.preload = 'auto';
  const primeScanAudio = () => {
    scanSuccessAudio.muted = true;
    scanSuccessAudio.play().then(() => {
      scanSuccessAudio.pause();
      scanSuccessAudio.currentTime = 0;
      scanSuccessAudio.muted = false;
    }).catch(() => { scanSuccessAudio.muted = false; });
  };
  document.addEventListener('pointerdown', primeScanAudio, { once: true, capture: true });
}

function playScanSuccessSound() {
  if (!scanSuccessAudio) return;
  try {
    scanSuccessAudio.muted = false;
    scanSuccessAudio.currentTime = 0;
    scanSuccessAudio.play().catch(() => {});
  } catch (e) { /* ignore */ }
}

function playScanErrorBeep() {
  try {
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    if (!AudioCtx) return;
    const ctx = new AudioCtx();
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = 'square';
    osc.frequency.value = 440;
    gain.gain.value = 0.15;
    osc.connect(gain);
    gain.connect(ctx.destination);
    osc.start();
    osc.stop(ctx.currentTime + 0.35);
    osc.onended = () => ctx.close();
  } catch (e) {
    // sound is optional
  }
}

function isTabletBlockingOverlayOpen() {
  return Boolean(document.querySelector('[class*="modal-overlay"].active, .scan-alert-overlay.active'));
}

// A scan is either the bare 品番 or a longer kanban QR that contains it, e.g. 入庫かんばん
// "KSK01@H2611K36086716267-37100-00      YH3R601...". Exact match wins; otherwise take the
// longest known 品番 found inside the scanned text (no word boundary: the QR runs the
// issue number straight into the 品番).
function resolveScannedHinban(code, hinbans) {
  const list = [...new Set((hinbans || []).map(h => String(h || '').trim()).filter(Boolean))];
  if (list.includes(code)) return code;
  const contained = list.filter(h => h.length >= 3 && code.includes(h));
  if (contained.length === 0) return '';
  const longest = Math.max(...contained.map(h => h.length));
  const best = contained.filter(h => h.length === longest);
  return best.length === 1 ? best[0] : '';
}

// What to show in scan error messages: the 品番, never the whole QR text.
// Known 品番 first; else pull a 品番-shaped piece (#####-##### with optional -XX suffix
// that isn't the QR's "-00" padding) out of a long QR; a short scan is shown as-is.
function getScanDisplayHinban(code) {
  const known = resolveScannedHinban(code, equipmentProductsList.map(p => p.品番));
  if (known) return known;
  if (code.length <= 20) return code;
  const match = code.match(/\d{5}-\d{5}(?:-(?!00\b)[A-Z0-9]{1,3})?/);
  return match ? match[0] : '不明';
}

// ---- Kanban QR 読込 / 完了 (load → exit) ----------------------------------------
// Each kanban QR is scanned twice: 1st scan = 読込 (check it is the right 品番, then the
// kanban goes into the box), 2nd scan of the SAME QR = 完了 (adds 収容数). A counted QR
// can't be counted again this session. Bare 品番 labels still count on a single scan.
// tablet_ prefix → cleared on submit / reset.
const QR_LOADED_KEY = 'tablet_qrLoaded';
const QR_USED_KEY = 'tablet_qrUsed';

function getLoadedQr() {
  try { return JSON.parse(localStorage.getItem(QR_LOADED_KEY) || 'null'); } catch { return null; }
}

function setLoadedQr(value) {
  if (value) localStorage.setItem(QR_LOADED_KEY, JSON.stringify(value));
  else localStorage.removeItem(QR_LOADED_KEY);
  updateManualQrStatus();
}

function getUsedQrs() {
  try {
    const list = JSON.parse(localStorage.getItem(QR_USED_KEY) || '[]');
    return Array.isArray(list) ? list : [];
  } catch { return []; }
}

function addUsedQr(code) {
  const list = getUsedQrs();
  if (!list.includes(code)) list.push(code);
  localStorage.setItem(QR_USED_KEY, JSON.stringify(list));
}

function updateManualQrStatus() {
  const box = document.getElementById('manualQrStatus');
  const text = document.getElementById('manualQrStatusText');
  if (!box || !text) return;
  const loaded = getLoadedQr();
  box.classList.toggle('active', Boolean(loaded));
  text.textContent = loaded ? 'QR読込中' : '';
}

let scanInfoTimer = null;
function showScanInfo(type, title, detail = '') {
  const overlay = document.getElementById('scanInfoOverlay');
  if (!overlay) return;
  document.getElementById('scanInfoBox').className = `scan-info ${type}`;
  document.getElementById('scanInfoTitle').textContent = title;
  document.getElementById('scanInfoDetail').textContent = detail;
  overlay.classList.add('active');
  clearTimeout(scanInfoTimer);
  scanInfoTimer = setTimeout(closeScanInfo, 2000);
}

function closeScanInfo() {
  clearTimeout(scanInfoTimer);
  document.getElementById('scanInfoOverlay')?.classList.remove('active');
}

function handleKanbanQrScan(code, hinban) {
  if (getUsedQrs().includes(code)) {
    showScanAlert('error', 'このQRはカウント済みです', `品番: ${hinban}\nこのかんばんは既に完了スキャンされています。`);
    return;
  }

  const loaded = getLoadedQr();
  if (!loaded) {
    setLoadedQr({ code, hinban, at: new Date().toISOString() });
    playScanSuccessSound();
    showScanInfo('load', `品番 ${hinban} が有効になりました`);
    return;
  }

  if (loaded.code !== code) {
    showScanAlert('warn', '別のQRが読込中です', `読込中の品番: ${loaded.hinban}\n先に読込中のかんばんをもう一度スキャンしてください。`);
    return;
  }

  // Same QR again → 完了. Only clear it if the count actually went up
  // (addManualBoxCount warns when work hasn't started / no 収容数).
  if (!addManualBoxCount({ silent: true })) return;
  addUsedQr(code);
  setLoadedQr(null);
  playScanSuccessSound();
  showScanInfo('unload', 'QR完了', `品番: ${hinban}\n+${hakoIresuValue}（作業数 ${manualWorkCount.toLocaleString()}）`);
}

// One scanned 品番 or kanban QR (from the USB scanner)
function handleManualScan(rawCode) {
  if (!isManualInputMode) return;
  const code = String(rawCode || '').trim();
  if (!code) return;
  console.log('📷 Scanned:', code);

  if (isTabletBlockingOverlayOpen()) {
    console.log('📷 Scan ignored — a dialog is open');
    return;
  }

  // 1st scan: choose the product
  if (!currentProductId) {
    const hinban = resolveScannedHinban(code, equipmentProductsList.map(p => p.品番));
    const matches = hinban ? equipmentProductsList.filter(p => String(p.品番 || '').trim() === hinban) : [];
    if (matches.length === 0) {
      showScanAlert('error', '製品が見つかりません', `品番: ${getScanDisplayHinban(code)}`);
      return;
    }
    if (matches.length > 1) {
      openProductSelectModal({
        products: matches,
        title: `📦 品番 ${hinban} の製品が複数あります`,
        subtitle: '該当する製品を選択してください。'
      });
      return;
    }
    const product = matches[0];
    applyProductContext(product, { kanbanId: product.kanbanID || '' });
    if (currentEquipment) {
      localStorage.setItem(`tablet_manualProductId_${currentEquipment}`, product._id ? String(product._id) : product.品番);
    }
    checkStartButtonState();
    updateManualModeUI();
    playScanSuccessSound();
    if (code !== hinban) {
      // Kanban QR: selecting the product is also this kanban's 読込
      setLoadedQr({ code, hinban, at: new Date().toISOString() });
      showScanInfo('load', `品番 ${product.品番} が有効になりました`);
    } else {
      showScanToast(`品番 ${product.品番} を選択しました`);
    }
    return;
  }

  // Later scans: same 品番 adds 収容数, a different one is an error
  const current = String(currentProductId).trim();
  const scannedHinban = resolveScannedHinban(code, [current, ...equipmentProductsList.map(p => p.品番)]);
  if (scannedHinban !== current) {
    showScanAlert('error', '品番が違います', `スキャンした品番: ${getScanDisplayHinban(code)}\n現在の品番: ${currentProductId}`);
    return;
  }
  if (code !== current) {
    handleKanbanQrScan(code, current);
    return;
  }
  if (addManualBoxCount()) playScanSuccessSound();
}

// USB barcode scanner = keystrokes ending with Enter. Listen page-wide so no field needs
// focus; leave real text fields (inputs, 備考) alone so typing still works.
// No speed requirement (scanners on tablets can be slow); the buffer only resets after a pause.
// With Japanese IME on, e.key is 'Process', so fall back to the physical key (e.code).
const SCAN_RESET_AFTER_MS = 1000;
const SCAN_MIN_LENGTH = 2;
let scanBuffer = '';
let scanLastKeyAt = 0;

const SCAN_CODE_CHARS = {
  Minus: ['-', '_'], Equal: ['=', '+'], Period: ['.', '>'], Comma: [',', '<'], Slash: ['/', '?'],
  Semicolon: [';', ':'], Quote: ["'", '"'], BracketLeft: ['[', '{'], BracketRight: [']', '}'],
  Backslash: ['\\', '|'], IntlYen: ['¥', '|'], IntlRo: ['\\', '_'], Space: [' ', ' '],
  NumpadSubtract: ['-', '-'], NumpadAdd: ['+', '+'], NumpadDecimal: ['.', '.'], NumpadDivide: ['/', '/'], NumpadMultiply: ['*', '*']
};

function getScanCharFromKeyEvent(e) {
  if (e.key && e.key.length === 1) return e.key;
  const code = e.code || '';
  if (/^Key[A-Z]$/.test(code)) {
    const letter = code.slice(3);
    return e.shiftKey ? letter : letter.toLowerCase();
  }
  if (/^Digit[0-9]$/.test(code)) return code.slice(5);
  if (/^Numpad[0-9]$/.test(code)) return code.slice(6);
  if (SCAN_CODE_CHARS[code]) return SCAN_CODE_CHARS[code][e.shiftKey ? 1 : 0];
  return '';
}

document.addEventListener('keydown', (e) => {
  if (!isManualInputMode) return;
  const target = e.target;
  const isTextEntry = target && (
    target.isContentEditable
    || target.contentEditable === 'true'
    || target.tagName === 'TEXTAREA'
    || (target.tagName === 'INPUT' && !target.readOnly && !['checkbox', 'radio', 'button', 'submit'].includes(target.type))
  );
  if (isTextEntry) {
    console.log(`📷 key "${e.key}" ignored — typing in a text field (${target.id || target.tagName})`);
    return;
  }
  if (e.ctrlKey || e.metaKey || e.altKey) return;

  const now = Date.now();
  if (now - scanLastKeyAt > SCAN_RESET_AFTER_MS) scanBuffer = '';

  if (e.key === 'Enter' || e.code === 'Enter' || e.code === 'NumpadEnter' || e.keyCode === 13) {
    const code = scanBuffer;
    scanBuffer = '';
    console.log(`📷 Enter — buffer "${code}"`);
    if (code.length >= SCAN_MIN_LENGTH) {
      e.preventDefault(); // don't "press" whatever button has focus
      handleManualScan(code);
    }
    return;
  }

  const ch = getScanCharFromKeyEvent(e);
  if (!ch) return;
  scanBuffer += ch;
  scanLastKeyAt = now;
  e.preventDefault(); // keep scanner keystrokes out of focused selects / buttons / IME
}, true);
