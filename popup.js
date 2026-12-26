const MAX_PERCENT = 300;

const toggleButton = document.getElementById('toggle');
const toggleLabel = document.getElementById('toggleLabel');
const statusEl = document.getElementById('status');
const volumeInput = document.getElementById('volume');
const volumeValue = document.getElementById('volumeValue');
const volumeDb = document.getElementById('volumeDb');
const resetButton = document.getElementById('reset');
const errorEl = document.getElementById('error');
const footnoteEl = document.getElementById('footnote');
const openSettingsButton = document.getElementById('openSettings');

let tabId = null;
let processing = false;
let ready = false;
let busy = false;
let volumeQueue = Promise.resolve();
let autoDomain = null;

function setError(message) {
  if (message) {
    errorEl.textContent = message;
    errorEl.hidden = false;
  } else {
    errorEl.textContent = '';
    errorEl.hidden = true;
  }
}

function clampVolume(gain) {
  const n = Number(gain);
  if (!Number.isFinite(n)) return 1;
  return Math.min(3, Math.max(0, n));
}

function formatDb(percent) {
  if (percent <= 0) return 'тишина';
  const db = 20 * Math.log10(percent / 100);
  if (Math.abs(db) < 0.05) return '0 дБ';
  return `${db > 0 ? '+' : '−'}${Math.abs(db).toFixed(1).replace('.', ',')} дБ`;
}

function renderVolume(percent) {
  const clamped = Math.max(0, Math.min(MAX_PERCENT, Math.round(percent / 5) * 5));
  volumeInput.value = String(clamped);
  volumeInput.style.setProperty('--fill', `${(clamped / MAX_PERCENT) * 100}%`);
  volumeValue.textContent = `${clamped}%`;
  volumeDb.textContent = formatDb(clamped);
  volumeInput.setAttribute('aria-valuetext', `${clamped}%, ${formatDb(clamped)}`);
}

function renderProcessing() {
  toggleButton.setAttribute('aria-pressed', String(processing));
  toggleButton.classList.toggle('is-on', processing);
  toggleLabel.textContent = processing ? 'Выключить компрессор' : 'Включить компрессор';
  statusEl.textContent = processing ? 'Компрессор включён' : 'Компрессор выключен';
  statusEl.classList.toggle('is-on', processing);
}

function renderFootnote() {
  footnoteEl.textContent = autoDomain
    ? `Постоянное включение: ${autoDomain}`
    : 'Только для этой вкладки';
}

function renderControls() {
  toggleButton.disabled = !ready || busy;
  resetButton.disabled = !ready || busy;
  volumeInput.disabled = !ready || busy;
}

function sendMessage(message) {
  return chrome.runtime.sendMessage(message).then((response) => {
    if (!response) throw new Error('Нет ответа от расширения');
    return response;
  });
}

function pushVolume(percent) {
  const value = percent / 100;
  volumeQueue = volumeQueue.then(async () => {
    try {
      if (tabId == null) return;
      const response = await sendMessage({ type: 'volume', tabId, value });
      if (response.ok === false) {
        throw new Error(response.error || 'Не удалось применить громкость');
      }
      setError('');
    } catch (error) {
      setError(`Не удалось изменить громкость: ${error?.message || error}`);
    }
  });
  return volumeQueue;
}

async function init() {
  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (!tab || tab.id == null) throw new Error('Не удалось определить вкладку');
    tabId = tab.id;

    let state = await sendMessage({ type: 'getState', tabId });
    if (state.error) throw new Error(state.error);

    if (tab.url) {
      const auto = await sendMessage({ type: 'autoEnable', tabId, url: tab.url });
      if (auto.matched) autoDomain = auto.matched;
      if (auto.ok === false) {
        setError(`Не удалось включить компрессор автоматически: ${auto.error || 'неизвестная ошибка'}`);
      }
      if (auto.started) {
        state = await sendMessage({ type: 'getState', tabId });
        if (state.error) throw new Error(state.error);
      }
    }

    processing = Boolean(state.processing);
    renderVolume(clampVolume(state.volume) * 100);
    renderProcessing();
    renderFootnote();
    ready = true;
    renderControls();
  } catch (error) {
    statusEl.textContent = 'Нет связи с расширением';
    setError(`Не удалось получить состояние: ${error?.message || error}`);
    renderControls();
  }
}

toggleButton.addEventListener('click', async () => {
  if (!ready || busy || tabId == null) return;
  busy = true;
  setError('');
  renderControls();
  try {
    await volumeQueue;
    const response = await sendMessage({ type: 'toggle', tabId });
    if (!response.ok) throw new Error(response.error || 'Не удалось переключить компрессор');
    processing = Boolean(response.processing);
    renderProcessing();
  } catch (error) {
    setError(`Не получилось: ${error?.message || error}`);
  } finally {
    busy = false;
    renderControls();
  }
});

volumeInput.addEventListener('input', () => {
  if (!ready) return;
  const percent = Number(volumeInput.value);
  renderVolume(percent);
  pushVolume(percent);
});

volumeInput.addEventListener('dblclick', () => {
  if (!ready) return;
  renderVolume(100);
  pushVolume(100);
});

resetButton.addEventListener('click', async () => {
  if (!ready || busy || tabId == null) return;
  busy = true;
  setError('');
  renderControls();
  try {
    await volumeQueue;
    const response = await sendMessage({ type: 'reset', tabId });
    if (!response.ok) throw new Error(response.error || 'Не удалось вернуть исходный звук');
    processing = Boolean(response.processing);
    renderVolume(clampVolume(response.volume) * 100);
    renderProcessing();
  } catch (error) {
    setError(`Не получилось вернуть исходный звук: ${error?.message || error}`);
  } finally {
    busy = false;
    renderControls();
  }
});

openSettingsButton.addEventListener('click', () => {
  chrome.runtime.openOptionsPage();
  window.close();
});

init();
