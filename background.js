importScripts('domains.js');

const { findMatchingDomain } = TihieDomains;

const OFFSCREEN_PATH = 'offscreen.html';
const DEFAULT_TITLE = 'Тихие диалоги';
const COMPRESSOR_TITLE = 'Компрессор включён. Откройте, чтобы изменить громкость';
const VOLUME_TITLE = 'Меняется громкость. Компрессор выключен';
const MAX_VOLUME = 3;

const AUTO_DOMAINS_KEY = 'autoDomains';
const AUTO_SUPPRESSED_KEY = 'autoSuppressed';
const AUTO_TAB_KEY = 'autoTabId';
const ACTIVE_CAPTURE_KEY = 'activeCaptureId';

let queue = Promise.resolve();

function enqueue(task) {
  const run = queue.then(task, task);
  queue = run.catch(() => {});
  return run;
}

function clampVolume(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return 1;
  return Math.min(MAX_VOLUME, Math.max(0, n));
}

function isUnity(value) {
  return Math.abs(value - 1) < 1e-6;
}

async function getStoredVolume() {
  const { volume = 1 } = await chrome.storage.local.get({ volume: 1 });
  return clampVolume(volume);
}

async function getAutoDomains() {
  const stored = await chrome.storage.local.get({ [AUTO_DOMAINS_KEY]: [] });
  if (!Array.isArray(stored[AUTO_DOMAINS_KEY])) return [];
  return stored[AUTO_DOMAINS_KEY].filter((domain) => typeof domain === 'string');
}

async function getAutoSuppressed() {
  const stored = await chrome.storage.session.get({ [AUTO_SUPPRESSED_KEY]: {} });
  const value = stored[AUTO_SUPPRESSED_KEY];
  return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
}

async function isAutoSuppressed(tabId) {
  const suppressed = await getAutoSuppressed();
  return Boolean(suppressed[tabId]);
}

async function setAutoSuppressed(tabId) {
  const suppressed = await getAutoSuppressed();
  suppressed[tabId] = true;
  await chrome.storage.session.set({ [AUTO_SUPPRESSED_KEY]: suppressed });
}

async function clearAutoSuppressed(tabId) {
  const suppressed = await getAutoSuppressed();
  if (!suppressed[tabId]) return;
  delete suppressed[tabId];
  await chrome.storage.session.set({ [AUTO_SUPPRESSED_KEY]: suppressed });
}

async function clearAllAutoSuppressed() {
  await chrome.storage.session.remove(AUTO_SUPPRESSED_KEY);
}

async function getAutoTabId() {
  const stored = await chrome.storage.session.get([AUTO_TAB_KEY]);
  return stored[AUTO_TAB_KEY] ?? null;
}

async function setAutoTabId(tabId) {
  await chrome.storage.session.set({ [AUTO_TAB_KEY]: tabId });
}

async function clearAutoTabId() {
  await chrome.storage.session.remove(AUTO_TAB_KEY);
}

async function hasOffscreen() {
  const contexts = await chrome.runtime.getContexts({
    contextTypes: ['OFFSCREEN_DOCUMENT'],
    documentUrls: [chrome.runtime.getURL(OFFSCREEN_PATH)]
  });
  return contexts.length > 0;
}

async function ensureOffscreen() {
  if (await hasOffscreen()) return;
  await chrome.offscreen.createDocument({
    url: OFFSCREEN_PATH,
    reasons: ['USER_MEDIA', 'AUDIO_PLAYBACK'],
    justification: 'Захват и обработка звука вкладки компрессором'
  });
}

async function sendToOffscreen(message, attempts = 15) {
  let lastError;
  for (let i = 0; i < attempts; i++) {
    try {
      return await chrome.runtime.sendMessage({ target: 'offscreen', ...message });
    } catch (err) {
      lastError = err;
      await new Promise((resolve) => setTimeout(resolve, 40));
    }
  }
  throw lastError;
}

async function getActive() {
  const {
    activeTabId = null,
    activeMode = null,
    [ACTIVE_CAPTURE_KEY]: activeCaptureId = null
  } = await chrome.storage.session.get(['activeTabId', 'activeMode', ACTIVE_CAPTURE_KEY]);
  return { tabId: activeTabId, mode: activeMode, captureId: activeCaptureId };
}

async function setActive(tabId, mode, captureId = null) {
  await chrome.storage.session.set({
    activeTabId: tabId,
    activeMode: mode,
    [ACTIVE_CAPTURE_KEY]: captureId
  });
}

async function clearActive() {
  await chrome.storage.session.remove([
    'activeTabId',
    'activeMode',
    ACTIVE_CAPTURE_KEY,
    AUTO_TAB_KEY
  ]);
}

async function setBadge(tabId, mode) {
  try {
    if (mode === 'compressor') {
      await chrome.action.setBadgeText({ tabId, text: 'ON' });
      await chrome.action.setBadgeBackgroundColor({ tabId, color: '#2f7d4f' });
      await chrome.action.setTitle({ tabId, title: COMPRESSOR_TITLE });
    } else if (mode === 'volume') {
      await chrome.action.setBadgeText({ tabId, text: 'VOL' });
      await chrome.action.setBadgeBackgroundColor({ tabId, color: '#3c7a8a' });
      await chrome.action.setTitle({ tabId, title: VOLUME_TITLE });
    } else {
      await chrome.action.setBadgeText({ tabId, text: '' });
      await chrome.action.setTitle({ tabId, title: DEFAULT_TITLE });
    }
  } catch {
    // Вкладка могла уже закрыться.
  }
}

async function showError(tabId, error) {
  const text = error?.message || String(error);
  try {
    await chrome.action.setBadgeText({ tabId, text: '!' });
    await chrome.action.setBadgeBackgroundColor({ tabId, color: '#b3261e' });
    await chrome.action.setTitle({
      tabId,
      title: `Не удалось применить звук: ${text}`
    });
  } catch {
    // Вкладка могла уже закрыться.
  }
}

async function closeOffscreen() {
  if (await hasOffscreen()) {
    try {
      await chrome.offscreen.closeDocument();
    } catch {
      // Документ мог закрыться сам.
    }
  }
}

async function stopCapture() {
  const active = await getActive();
  if (await hasOffscreen()) {
    try {
      await sendToOffscreen({ type: 'stop' }, 3);
    } catch {
      // Оффскрин-документ недоступен, просто закрываем его.
    }
  }
  await clearActive();
  if (active.tabId != null) await setBadge(active.tabId, null);
  await closeOffscreen();
}

async function startCapture(tabId, mode, { auto = false, streamId = null } = {}) {
  const volume = await getStoredVolume();
  const resolvedStreamId = streamId || await chrome.tabCapture.getMediaStreamId({ targetTabId: tabId });
  const captureId = crypto.randomUUID();
  await ensureOffscreen();
  const response = await sendToOffscreen({
    type: 'start',
    streamId: resolvedStreamId,
    tabId,
    volume,
    mode,
    captureId
  });
  if (!response?.ok) {
    throw new Error(response?.error || 'Не удалось запустить обработку звука');
  }
  await setActive(tabId, mode, captureId);
  await setBadge(tabId, mode);
  if (auto) await setAutoTabId(tabId);
  else await clearAutoTabId();
}

async function switchActiveMode(mode, { auto = false } = {}) {
  const active = await getActive();
  if (active.tabId == null) throw new Error('Захват звука ещё не запущен');
  if (!(await hasOffscreen())) throw new Error('Звук вкладки сейчас не захвачен');
  const volume = await getStoredVolume();
  const response = await sendToOffscreen({ type: 'setMode', mode, volume }, 5);
  if (!response?.ok) {
    throw new Error(response?.error || 'Не удалось переключить режим');
  }
  await setActive(active.tabId, mode, active.captureId ?? null);
  await setBadge(active.tabId, mode);
  if (auto) await setAutoTabId(active.tabId);
  else await clearAutoTabId();
}

async function autoEnableTab(tabId, url) {
  const domains = await getAutoDomains();
  const matched = findMatchingDomain(url, domains);
  if (!matched) return { ok: true, started: false, matched: null };
  if (await isAutoSuppressed(tabId)) return { ok: true, started: false, matched };

  const active = await getActive();
  if (active.tabId === tabId && active.mode === 'compressor') {
    return { ok: true, started: false, matched };
  }

  let previous = null;
  let stoppedPrevious = false;
  try {
    if (active.tabId === tabId && active.mode === 'volume') {
      await switchActiveMode('compressor', { auto: true });
      return { ok: true, started: true, matched };
    }

    if (active.tabId != null && active.tabId !== tabId) {
      previous = {
        tabId: active.tabId,
        mode: active.mode || 'compressor',
        auto: active.tabId === await getAutoTabId()
      };
    }

    const streamId = await chrome.tabCapture.getMediaStreamId({ targetTabId: tabId });
    if (active.tabId != null && active.tabId !== tabId) {
      await stopCapture();
      stoppedPrevious = true;
    }
    await startCapture(tabId, 'compressor', { auto: true, streamId });
    return { ok: true, started: true, matched };
  } catch (error) {
    console.error('[Тихие диалоги]', error);
    if (stoppedPrevious || (await getActive()).tabId === tabId) {
      try {
        await stopCapture();
      } catch {
        // Уже остановлено.
      }
      if (stoppedPrevious && previous) {
        try {
          await startCapture(previous.tabId, previous.mode, { auto: previous.auto });
        } catch (rollbackError) {
          console.error('[Тихие диалоги]', rollbackError);
        }
      }
    }
    await showError(tabId, error);
    return { ok: false, started: false, matched, error: error?.message || String(error) };
  }
}

async function isAutoTab(tabId) {
  try {
    const tab = await chrome.tabs.get(tabId);
    if (!tab || !tab.url) return false;
    return Boolean(findMatchingDomain(tab.url, await getAutoDomains()));
  } catch {
    return false;
  }
}

async function toggleCapture(tabId) {
  const active = await getActive();
  try {
    if (active.tabId === tabId) {
      if (active.mode === 'compressor') {
        const volume = await getStoredVolume();
        await setAutoSuppressed(tabId);
        if (isUnity(volume)) {
          await stopCapture();
          return { ok: true, processing: false, mode: null };
        }
        await switchActiveMode('volume');
        return { ok: true, processing: false, mode: 'volume' };
      }
      await clearAutoSuppressed(tabId);
      await switchActiveMode('compressor', { auto: await isAutoTab(tabId) });
      return { ok: true, processing: true, mode: 'compressor' };
    }

    if (active.tabId != null) await stopCapture();
    await clearAutoSuppressed(tabId);
    await startCapture(tabId, 'compressor', { auto: await isAutoTab(tabId) });
    return { ok: true, processing: true, mode: 'compressor' };
  } catch (error) {
    console.error('[Тихие диалоги]', error);
    try {
      await stopCapture();
    } catch {
      // Уже остановлено.
    }
    await showError(tabId, error);
    return { ok: false, processing: false, mode: null, error: error?.message || String(error) };
  }
}

async function setVolume(tabId, value) {
  const volume = clampVolume(value);
  await chrome.storage.local.set({ volume });
  try {
    const active = await getActive();

    if (active.tabId != null) {
      if (active.mode === 'volume' && active.tabId !== tabId) {
        await stopCapture();
        if (isUnity(volume)) return { ok: true, volume, mode: null };
        await startCapture(tabId, 'volume');
        return { ok: true, volume, mode: 'volume' };
      }

      if (active.mode === 'volume' && isUnity(volume)) {
        await stopCapture();
        return { ok: true, volume, mode: null };
      }

      if (await hasOffscreen()) {
        await sendToOffscreen({ type: 'volume', value: volume }, 2);
      }
      return { ok: true, volume, mode: active.mode };
    }

    if (!isUnity(volume)) {
      await startCapture(tabId, 'volume');
      return { ok: true, volume, mode: 'volume' };
    }
    return { ok: true, volume, mode: null };
  } catch (error) {
    console.error('[Тихие диалоги]', error);
    try {
      await stopCapture();
    } catch {
      // Уже остановлено.
    }
    await showError(tabId, error);
    return { ok: false, volume, mode: null, error: error?.message || String(error) };
  }
}

async function resetSound(tabId) {
  await chrome.storage.local.set({ volume: 1 });
  await setAutoSuppressed(tabId);
  try {
    const active = await getActive();
    if (active.tabId != null) {
      if (active.tabId === tabId || active.mode === 'volume') {
        await stopCapture();
      } else if (await hasOffscreen()) {
        await sendToOffscreen({ type: 'volume', value: 1 }, 2);
      }
    }
    return { ok: true, processing: false, volume: 1, mode: null };
  } catch (error) {
    console.error('[Тихие диалоги]', error);
    try {
      await stopCapture();
    } catch {
      // Уже остановлено.
    }
    await showError(tabId, error);
    return { ok: false, processing: false, volume: 1, mode: null, error: error?.message || String(error) };
  }
}

async function getState(tabId) {
  const active = await getActive();
  return {
    processing: active.tabId === tabId && active.mode === 'compressor',
    mode: active.tabId === tabId ? active.mode : null,
    activeTabId: active.tabId,
    volume: await getStoredVolume()
  };
}

async function handleStreamEnded(tabId, captureId) {
  const active = await getActive();
  if (active.tabId !== tabId) return;
  if (captureId != null && active.captureId != null && captureId !== active.captureId) return;
  await clearActive();
  await setBadge(tabId, null);
  await closeOffscreen();
}

async function getTab(tabId) {
  try {
    return await chrome.tabs.get(tabId);
  } catch {
    return null;
  }
}

async function isWindowFocused(windowId) {
  if (windowId == null) return false;
  try {
    const window = await chrome.windows.get(windowId);
    return Boolean(window && window.focused);
  } catch {
    return false;
  }
}

async function handleTabUpdated(tabId, changeInfo) {
  if (changeInfo.url || changeInfo.status === 'loading') {
    await clearAutoSuppressed(tabId);
  }

  const tab = await getTab(tabId);
  const autoTabId = await getAutoTabId();
  const url = tab && tab.url ? tab.url : null;

  if (!url) {
    if (autoTabId === tabId) await stopCapture();
    return;
  }

  if (findMatchingDomain(url, await getAutoDomains())) {
    if (!tab.active || !(await isWindowFocused(tab.windowId))) return;
    await autoEnableTab(tabId, url);
  } else if (autoTabId === tabId) {
    await stopCapture();
  }
}

async function handleTabActivated(tabId) {
  const tab = await getTab(tabId);
  if (!tab || !tab.url || !tab.active) return;
  if (!(await isWindowFocused(tab.windowId))) return;
  await autoEnableTab(tabId, tab.url);
}

function resetSessionState() {
  return enqueue(async () => {
    await clearAllAutoSuppressed();
    await clearActive();
  });
}

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (!message || message.target === 'offscreen') return;

  if (message.type === 'stream-ended') {
    enqueue(() => handleStreamEnded(message.tabId, message.captureId));
    return;
  }

  if (message.type === 'getState') {
    getState(message.tabId).then(sendResponse, (error) =>
      sendResponse({ error: error?.message || String(error) })
    );
    return true;
  }

  if (message.type === 'autoEnable') {
    enqueue(() => autoEnableTab(message.tabId, message.url)).then(sendResponse, (error) =>
      sendResponse({ ok: false, started: false, error: error?.message || String(error) })
    );
    return true;
  }

  if (message.type === 'toggle') {
    enqueue(() => toggleCapture(message.tabId)).then(sendResponse, (error) =>
      sendResponse({ ok: false, error: error?.message || String(error) })
    );
    return true;
  }

  if (message.type === 'volume') {
    enqueue(() => setVolume(message.tabId, message.value)).then(sendResponse, (error) =>
      sendResponse({ ok: false, error: error?.message || String(error) })
    );
    return true;
  }

  if (message.type === 'reset') {
    enqueue(() => resetSound(message.tabId)).then(sendResponse, (error) =>
      sendResponse({ ok: false, error: error?.message || String(error) })
    );
    return true;
  }
});

chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
  if (!('url' in changeInfo) && changeInfo.status !== 'loading' && changeInfo.status !== 'complete') {
    return;
  }
  enqueue(() => handleTabUpdated(tabId, changeInfo));
});

chrome.tabs.onActivated.addListener(({ tabId }) => {
  enqueue(() => handleTabActivated(tabId));
});

chrome.tabs.onRemoved.addListener((tabId) => {
  enqueue(async () => {
    await clearAutoSuppressed(tabId);
    await handleStreamEnded(tabId);
  });
});

chrome.runtime.onInstalled.addListener(() => {
  resetSessionState();
});

chrome.runtime.onStartup.addListener(() => {
  resetSessionState();
});
