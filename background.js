const OFFSCREEN_PATH = 'offscreen.html';
const DEFAULT_TITLE = 'Тихие диалоги';
const COMPRESSOR_TITLE = 'Компрессор включён. Откройте, чтобы изменить громкость';
const VOLUME_TITLE = 'Меняется громкость. Компрессор выключен';
const MAX_VOLUME = 3;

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
  const { activeTabId = null, activeMode = null } = await chrome.storage.session.get([
    'activeTabId',
    'activeMode'
  ]);
  return { tabId: activeTabId, mode: activeMode };
}

async function setActive(tabId, mode) {
  await chrome.storage.session.set({ activeTabId: tabId, activeMode: mode });
}

async function clearActive() {
  await chrome.storage.session.remove(['activeTabId', 'activeMode']);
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

async function startCapture(tabId, mode) {
  const volume = await getStoredVolume();
  const streamId = await chrome.tabCapture.getMediaStreamId({ targetTabId: tabId });
  await ensureOffscreen();
  const response = await sendToOffscreen({ type: 'start', streamId, tabId, volume, mode });
  if (!response?.ok) {
    throw new Error(response?.error || 'Не удалось запустить обработку звука');
  }
  await setActive(tabId, mode);
  await setBadge(tabId, mode);
}

async function switchActiveMode(mode) {
  const active = await getActive();
  if (active.tabId == null) throw new Error('Захват звука ещё не запущен');
  if (!(await hasOffscreen())) throw new Error('Звук вкладки сейчас не захвачен');
  const volume = await getStoredVolume();
  const response = await sendToOffscreen({ type: 'setMode', mode, volume }, 5);
  if (!response?.ok) {
    throw new Error(response?.error || 'Не удалось переключить режим');
  }
  await setActive(active.tabId, mode);
  await setBadge(active.tabId, mode);
}

async function toggleCapture(tabId) {
  const active = await getActive();
  try {
    if (active.tabId === tabId) {
      if (active.mode === 'compressor') {
        const volume = await getStoredVolume();
        if (isUnity(volume)) {
          await stopCapture();
          return { ok: true, processing: false, mode: null };
        }
        await switchActiveMode('volume');
        return { ok: true, processing: false, mode: 'volume' };
      }
      await switchActiveMode('compressor');
      return { ok: true, processing: true, mode: 'compressor' };
    }

    if (active.tabId != null) await stopCapture();
    await startCapture(tabId, 'compressor');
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

async function handleStreamEnded(tabId) {
  const active = await getActive();
  if (active.tabId !== tabId) return;
  await clearActive();
  await setBadge(tabId, null);
  await closeOffscreen();
}

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (!message || message.target === 'offscreen') return;

  if (message.type === 'stream-ended') {
    enqueue(() => handleStreamEnded(message.tabId));
    return;
  }

  if (message.type === 'getState') {
    getState(message.tabId).then(sendResponse, (error) =>
      sendResponse({ error: error?.message || String(error) })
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

chrome.tabs.onRemoved.addListener((tabId) => {
  enqueue(() => handleStreamEnded(tabId));
});

chrome.runtime.onInstalled.addListener(() => {
  enqueue(() => clearActive());
});

chrome.runtime.onStartup.addListener(() => {
  enqueue(() => clearActive());
});
