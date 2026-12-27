import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const candidates = [
  process.env.CHROME_PATH,
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Chromium.app/Contents/MacOS/Chromium',
  '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
  '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser'
].filter(Boolean);
const browser = candidates.find(existsSync);
if (!browser) {
  console.log('Chromium-браузер не найден, smoke-тест пропущен');
  process.exit(0);
}

const extension = path.resolve('.');
const profile = mkdtempSync(path.join(os.tmpdir(), 'tihie-dialogi-smoke-'));
const port = 9400 + Math.floor(Math.random() * 400);
const base = `http://127.0.0.1:${port}`;
const child = spawn(browser, [
  '--headless=new',
  '--disable-gpu',
  '--no-first-run',
  '--autoplay-policy=no-user-gesture-required',
  `--user-data-dir=${profile}`,
  `--load-extension=${extension}`,
  `--disable-extensions-except=${extension}`,
  `--remote-debugging-port=${port}`,
  'about:blank'
], { stdio: 'ignore' });

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function evaluate(webSocketUrl, expression) {
  const ws = new WebSocket(webSocketUrl);
  await new Promise((resolve, reject) => {
    ws.onopen = resolve;
    ws.onerror = reject;
  });
  try {
    return await new Promise((resolve, reject) => {
      ws.onmessage = (event) => {
        const message = JSON.parse(event.data);
        if (message.id !== 1) return;
        if (message.error || message.result?.exceptionDetails) {
          reject(new Error(JSON.stringify(message.error || message.result.exceptionDetails)));
        } else {
          resolve(message.result?.result?.value);
        }
      };
      ws.onerror = reject;
      ws.send(JSON.stringify({
        id: 1,
        method: 'Runtime.evaluate',
        params: {
          expression,
          awaitPromise: true,
          returnByValue: true
        }
      }));
    });
  } finally {
    ws.close();
  }
}

let extensionId = null;
let serviceWorkerUrl = null;
try {
  for (let attempt = 0; attempt < 40 && !extensionId; attempt++) {
    await sleep(300);
    let targets = [];
    try {
      targets = await (await fetch(`${base}/json/list`)).json();
    } catch {
      continue;
    }
    for (const target of targets) {
      if (target.type !== 'service_worker' || !target.url.endsWith('/background.js')) continue;
      let value;
      try {
        value = await evaluate(
          target.webSocketDebuggerUrl,
          'JSON.stringify({ name: chrome.runtime.getManifest().name, version: chrome.runtime.getManifest().version, id: chrome.runtime.id })'
        );
      } catch {
        continue;
      }
      const info = JSON.parse(value);
      if (info.name === 'Тихие диалоги') {
        extensionId = info.id;
        serviceWorkerUrl = target.webSocketDebuggerUrl;
        console.log('Расширение загружено:', JSON.stringify(info));
      }
    }
  }
  if (!extensionId) throw new Error('service worker расширения не найден');

  const manifestPermissions = JSON.parse(await evaluate(serviceWorkerUrl, 'JSON.stringify(chrome.runtime.getManifest().permissions)'));
  if (!manifestPermissions.includes('scripting')) {
    throw new Error('в manifest не хватает разрешения scripting');
  }

  const page = await (await fetch(
    `${base}/json/new?${encodeURIComponent(`chrome-extension://${extensionId}/offscreen.html`)}`,
    { method: 'PUT' }
  )).json();
  await sleep(500);

  const workletResult = await evaluate(page.webSocketDebuggerUrl, `(async () => {
    async function render(volume) {
      const sr = 48000;
      const ctx = new OfflineAudioContext(2, sr * 2, sr);
      await ctx.audioWorklet.addModule('compressor-worklet.js');
      const buffer = ctx.createBuffer(2, sr * 2, sr);
      const left = buffer.getChannelData(0);
      const right = buffer.getChannelData(1);
      for (let i = 0; i < left.length; i++) {
        const t = i / sr;
        const voice = Math.sin(2 * Math.PI * 440 * t) * 0.05 * (0.5 + 0.5 * Math.sin(2 * Math.PI * 4 * t));
        const show = t > 0.8 && t < 1.2 ? Math.sin(2 * Math.PI * 60 * t) * 0.7 : 0;
        left[i] = voice + show;
        right[i] = voice + (t > 0.8 && t < 1.2 ? Math.sin(2 * Math.PI * 67 * t) * 0.3 : 0);
      }
      const source = ctx.createBufferSource();
      source.buffer = buffer;
      const node = new AudioWorkletNode(ctx, 'movie-compressor', {
        numberOfInputs: 1,
        numberOfOutputs: 1,
        outputChannelCount: [2]
      });
      node.parameters.get('volume').setValueAtTime(volume, 0);
      source.connect(node).connect(ctx.destination);
      source.start();
      const rendered = await ctx.startRendering();
      const outL = rendered.getChannelData(0);
      const outR = rendered.getChannelData(1);
      let peak = 0;
      let sum = 0;
      let finite = true;
      for (let i = 0; i < outL.length; i++) {
        const v = outL[i];
        if (!Number.isFinite(v) || !Number.isFinite(outR[i])) finite = false;
        const a = Math.max(Math.abs(v), Math.abs(outR[i]));
        if (a > peak) peak = a;
        sum += v * v;
      }
      return { finite, peak, rmsDb: 10 * Math.log10(sum / outL.length + 1e-20), frames: outL.length };
    }
    return JSON.stringify({ base: await render(1), boosted: await render(2) });
  })()`);

  const result = JSON.parse(workletResult);
  console.log('Ворклет в OfflineAudioContext:', JSON.stringify(result));
  if (
    !result.base.finite ||
    !result.boosted.finite ||
    result.base.peak <= 0 ||
    result.base.peak > 0.9 ||
    result.boosted.peak > 0.9 ||
    result.boosted.rmsDb - result.base.rmsDb < 2
  ) {
    throw new Error('ворклет вернул некорректный звук или не применил громкость');
  }
  await fetch(`${base}/json/close/${page.id}`);
  await sleep(200);

  // В headless нельзя нажать иконку расширения и выдать activeTab, поэтому
  // подменяем только tabCapture и поток с микрофона. Сообщения, оффскрин-документ
  // и весь граф Web Audio при этом настоящие.
  await evaluate(serviceWorkerUrl, `(async () => {
    await chrome.offscreen.createDocument({
      url: 'offscreen.html',
      reasons: ['USER_MEDIA', 'AUDIO_PLAYBACK'],
      justification: 'smoke test'
    });
    chrome.tabCapture.getMediaStreamId = async () => 'fake-stream-id';
    return 'ok';
  })()`);

  let offscreenUrl = null;
  for (let attempt = 0; attempt < 30 && !offscreenUrl; attempt++) {
    await sleep(150);
    let targets = [];
    try {
      targets = await (await fetch(`${base}/json/list`)).json();
    } catch {
      continue;
    }
    const target = targets.find(
      (t) => t.type === 'background_page' && t.url.endsWith('/offscreen.html')
    );
    if (target) offscreenUrl = target.webSocketDebuggerUrl;
  }
  if (!offscreenUrl) throw new Error('оффскрин-документ не появился');

  const patched = await evaluate(offscreenUrl, `(async () => {
    for (let i = 0; i < 60 && typeof start !== 'function'; i++) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    navigator.mediaDevices.getUserMedia = async () => {
      const ac = new AudioContext();
      const osc = ac.createOscillator();
      const gain = ac.createGain();
      const dest = ac.createMediaStreamDestination();
      osc.frequency.value = 440;
      gain.gain.value = 0.2;
      osc.connect(gain).connect(dest);
      osc.start();
      await ac.resume();
      window.__fakeAudio = ac;
      return dest.stream;
    };
    return typeof start;
  })()`);
  if (patched !== 'function') throw new Error('оффскрин-скрипт не загрузился');

  const popup = await (await fetch(
    `${base}/json/new?${encodeURIComponent(`chrome-extension://${extensionId}/popup.html`)}`,
    { method: 'PUT' }
  )).json();
  await sleep(400);

  const popupStep1 = JSON.parse(await evaluate(popup.webSocketDebuggerUrl, `(async () => {
    const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
    const slider = document.getElementById('volume');
    const initial = {
      status: document.getElementById('status').textContent,
      toggleDisabled: document.getElementById('toggle').disabled,
      sliderDisabled: slider.disabled,
      value: document.getElementById('volumeValue').textContent
    };
    slider.value = '150';
    slider.dispatchEvent(new Event('input', { bubbles: true }));
    await wait(600);
    const tabId = (await chrome.tabs.query({ active: true, currentWindow: true }))[0].id;
    return JSON.stringify({
      initial,
      after: {
        value: document.getElementById('volumeValue').textContent,
        db: document.getElementById('volumeDb').textContent,
        errorHidden: document.getElementById('error').hidden,
        errorText: document.getElementById('error').textContent,
        storedVolume: (await chrome.storage.local.get('volume')).volume,
        state: await chrome.runtime.sendMessage({ type: 'getState', tabId }),
        session: await chrome.storage.session.get(['activeTabId', 'activeMode'])
      }
    });
  })()`));
  console.log('Попап, громкость без компрессора:', JSON.stringify(popupStep1));
  if (
    popupStep1.initial.status !== 'Компрессор выключен' ||
    popupStep1.initial.toggleDisabled ||
    popupStep1.initial.sliderDisabled ||
    popupStep1.initial.value !== '100%'
  ) {
    throw new Error('попап не инициализировался');
  }
  if (
    popupStep1.after.value !== '150%' ||
    popupStep1.after.db !== '+3,5 дБ' ||
    !popupStep1.after.errorHidden ||
    popupStep1.after.storedVolume !== 1.5 ||
    popupStep1.after.state.mode !== 'volume' ||
    popupStep1.after.state.processing ||
    popupStep1.after.session.activeMode !== 'volume'
  ) {
    throw new Error('громкость без компрессора не применилась');
  }

  const volumeProbe = JSON.parse(await evaluate(offscreenUrl, `(async () => {
    const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
    const analyser = window.__analyser = context.createAnalyser();
    analyser.fftSize = 2048;
    volumeNode.disconnect();
    volumeNode.connect(analyser);
    analyser.connect(context.destination);
    await wait(300);
    const data = new Float32Array(analyser.fftSize);
    analyser.getFloatTimeDomainData(data);
    let sum = 0;
    for (const value of data) sum += value * value;
    const rms = Math.sqrt(sum / data.length);
    return JSON.stringify({
      rmsDb: 20 * Math.log10(rms + 1e-9),
      mode: activeMode,
      desiredVolume,
      gain: volumeNode.gain.value,
      context: context.state,
      streamActive: stream.active
    });
  })()`));
  console.log('Оффскрин, режим громкости:', JSON.stringify(volumeProbe));
  if (
    volumeProbe.mode !== 'volume' ||
    volumeProbe.desiredVolume !== 1.5 ||
    Math.abs(volumeProbe.gain - 1.5) > 0.05 ||
    volumeProbe.rmsDb < -20 ||
    volumeProbe.context !== 'running' ||
    !volumeProbe.streamActive
  ) {
    throw new Error('режим громкости не усиливает звук');
  }

  const popupStep2 = JSON.parse(await evaluate(popup.webSocketDebuggerUrl, `(async () => {
    const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
    const button = document.getElementById('toggle');
    button.click();
    await wait(1000);
    const tabId = (await chrome.tabs.query({ active: true, currentWindow: true }))[0].id;
    return JSON.stringify({
      label: document.getElementById('toggleLabel').textContent,
      status: document.getElementById('status').textContent,
      pressed: button.getAttribute('aria-pressed'),
      errorHidden: document.getElementById('error').hidden,
      errorText: document.getElementById('error').textContent,
      state: await chrome.runtime.sendMessage({ type: 'getState', tabId }),
      session: await chrome.storage.session.get(['activeTabId', 'activeMode'])
    });
  })()`));
  console.log('Попап, включение компрессора:', JSON.stringify(popupStep2));
  if (
    popupStep2.label !== 'Выключить компрессор' ||
    popupStep2.status !== 'Компрессор включён' ||
    popupStep2.pressed !== 'true' ||
    !popupStep2.errorHidden ||
    !popupStep2.state.processing ||
    popupStep2.state.mode !== 'compressor' ||
    popupStep2.session.activeMode !== 'compressor'
  ) {
    throw new Error('компрессор не включился поверх режима громкости');
  }

  const compressorBase = JSON.parse(await evaluate(offscreenUrl, `(async () => {
    const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
    const analyser = window.__analyser;
    compressorNode.disconnect();
    compressorNode.connect(analyser);
    await wait(1000);
    const data = new Float32Array(analyser.fftSize);
    analyser.getFloatTimeDomainData(data);
    let sum = 0;
    for (const value of data) sum += value * value;
    const rms = Math.sqrt(sum / data.length);
    return JSON.stringify({
      rmsDb: 20 * Math.log10(rms + 1e-9),
      mode: activeMode,
      desiredVolume,
      paramValue: compressorNode.parameters.get('volume').value,
      compressor: Boolean(compressorNode),
      context: context.state
    });
  })()`));
  console.log('Оффскрин, компрессор на 150%:', JSON.stringify(compressorBase));
  if (
    compressorBase.mode !== 'compressor' ||
    compressorBase.desiredVolume !== 1.5 ||
    !compressorBase.compressor ||
    compressorBase.context !== 'running' ||
    !Number.isFinite(compressorBase.rmsDb) ||
    compressorBase.rmsDb >= -1
  ) {
    throw new Error('компрессор не запустился с сохранённой громкостью');
  }

  const popupStep3 = JSON.parse(await evaluate(popup.webSocketDebuggerUrl, `(async () => {
    const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
    const slider = document.getElementById('volume');
    slider.value = '175';
    slider.dispatchEvent(new Event('input', { bubbles: true }));
    await wait(500);
    const tabId = (await chrome.tabs.query({ active: true, currentWindow: true }))[0].id;
    return JSON.stringify({
      value: document.getElementById('volumeValue').textContent,
      db: document.getElementById('volumeDb').textContent,
      errorHidden: document.getElementById('error').hidden,
      errorText: document.getElementById('error').textContent,
      storedVolume: (await chrome.storage.local.get('volume')).volume,
      state: await chrome.runtime.sendMessage({ type: 'getState', tabId })
    });
  })()`));
  console.log('Попап, громкость при включённом компрессоре:', JSON.stringify(popupStep3));
  if (
    popupStep3.value !== '175%' ||
    popupStep3.db !== '+4,9 дБ' ||
    !popupStep3.errorHidden ||
    popupStep3.storedVolume !== 1.75 ||
    popupStep3.state.mode !== 'compressor'
  ) {
    throw new Error('ползунок не сработал при включённом компрессоре');
  }

  const compressorBoost = JSON.parse(await evaluate(offscreenUrl, `(async () => {
    const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
    const analyser = window.__analyser;
    await wait(600);
    const data = new Float32Array(analyser.fftSize);
    analyser.getFloatTimeDomainData(data);
    let sum = 0;
    for (const value of data) sum += value * value;
    const rms = Math.sqrt(sum / data.length);
    return JSON.stringify({
      rmsDb: 20 * Math.log10(rms + 1e-9),
      desiredVolume,
      paramValue: compressorNode.parameters.get('volume').value
    });
  })()`));
  const compressorGainDb = compressorBoost.rmsDb - compressorBase.rmsDb;
  console.log('Оффскрин, компрессор на 175%:', JSON.stringify({ ...compressorBoost, gainDb: compressorGainDb }));
  if (
    compressorBoost.desiredVolume !== 1.75 ||
    !(compressorGainDb > 0.4)
  ) {
    throw new Error('громкость не влияет на звук при включённом компрессоре');
  }

  const popupStep4 = JSON.parse(await evaluate(popup.webSocketDebuggerUrl, `(async () => {
    const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
    document.getElementById('reset').click();
    await wait(700);
    const tabId = (await chrome.tabs.query({ active: true, currentWindow: true }))[0].id;
    return JSON.stringify({
      value: document.getElementById('volumeValue').textContent,
      db: document.getElementById('volumeDb').textContent,
      label: document.getElementById('toggleLabel').textContent,
      status: document.getElementById('status').textContent,
      errorHidden: document.getElementById('error').hidden,
      errorText: document.getElementById('error').textContent,
      storedVolume: (await chrome.storage.local.get('volume')).volume,
      state: await chrome.runtime.sendMessage({ type: 'getState', tabId }),
      session: await chrome.storage.session.get(['activeTabId', 'activeMode'])
    });
  })()`));
  console.log('Попап, кнопка «Исходный звук»:', JSON.stringify(popupStep4));
  if (
    popupStep4.value !== '100%' ||
    popupStep4.db !== '0 дБ' ||
    popupStep4.label !== 'Включить компрессор' ||
    popupStep4.status !== 'Компрессор выключен' ||
    !popupStep4.errorHidden ||
    popupStep4.storedVolume !== 1 ||
    popupStep4.state.processing ||
    popupStep4.state.mode !== null ||
    popupStep4.session.activeTabId != null
  ) {
    throw new Error('кнопка «Исходный звук» не сработала');
  }
  await sleep(400);
  const targetsAfterReset = await (await fetch(`${base}/json/list`)).json();
  if (targetsAfterReset.some((t) => t.type === 'background_page' && t.url.endsWith('/offscreen.html'))) {
    throw new Error('оффскрин-документ не закрылся после сброса');
  }

  const offscreenCheck = JSON.parse(await evaluate(serviceWorkerUrl, `(async () => {
    await chrome.offscreen.createDocument({
      url: 'offscreen.html',
      reasons: ['USER_MEDIA', 'AUDIO_PLAYBACK'],
      justification: 'smoke test'
    });
    const all = await chrome.runtime.getContexts({ contextTypes: ['OFFSCREEN_DOCUMENT'] });
    const filtered = await chrome.runtime.getContexts({
      contextTypes: ['OFFSCREEN_DOCUMENT'],
      documentUrls: [chrome.runtime.getURL('offscreen.html')]
    });
    const response = await chrome.runtime.sendMessage({ target: 'offscreen', type: 'volume', value: 1.5 });
    await chrome.offscreen.closeDocument();
    return JSON.stringify({
      all: all.map((c) => c.documentUrl),
      filtered: filtered.map((c) => c.documentUrl),
      response
    });
  })()`));
  console.log('Оффскрин-документ:', JSON.stringify(offscreenCheck));
  if (offscreenCheck.filtered.length !== 1 || !offscreenCheck.response?.ok) {
    throw new Error('оффскрин-документ не находится через getContexts');
  }

  // Автовключение по доменам из настроек
  await evaluate(serviceWorkerUrl, `(async () => {
    await chrome.storage.local.set({ autoDomains: ['rutube.ru'] });
    await chrome.offscreen.createDocument({
      url: 'offscreen.html',
      reasons: ['USER_MEDIA', 'AUDIO_PLAYBACK'],
      justification: 'smoke test'
    });
    return 'ok';
  })()`);

  let autoOffscreenUrl = null;
  for (let attempt = 0; attempt < 30 && !autoOffscreenUrl; attempt++) {
    await sleep(150);
    let targets = [];
    try {
      targets = await (await fetch(`${base}/json/list`)).json();
    } catch {
      continue;
    }
    const target = targets.find(
      (t) => t.type === 'background_page' && t.url.endsWith('/offscreen.html')
    );
    if (target) autoOffscreenUrl = target.webSocketDebuggerUrl;
  }
  if (!autoOffscreenUrl) throw new Error('оффскрин-документ не появился для автовключения');

  const autoPatched = await evaluate(autoOffscreenUrl, `(async () => {
    for (let i = 0; i < 60 && typeof start !== 'function'; i++) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    navigator.mediaDevices.getUserMedia = async () => {
      const ac = new AudioContext();
      const osc = ac.createOscillator();
      const gain = ac.createGain();
      const dest = ac.createMediaStreamDestination();
      osc.frequency.value = 440;
      gain.gain.value = 0.2;
      osc.connect(gain).connect(dest);
      osc.start();
      await ac.resume();
      window.__fakeAudio = ac;
      return dest.stream;
    };
    return typeof start;
  })()`);
  if (autoPatched !== 'function') throw new Error('оффскрин-скрипт не загрузился для автовключения');

  const autoTab = JSON.parse(await evaluate(serviceWorkerUrl, `(async () => {
    const tab = await chrome.tabs.create({ url: 'about:blank', active: false });
    const originalGet = chrome.tabs.get.bind(chrome.tabs);
    chrome.tabs.get = async (tabId) => {
      const current = await originalGet(tabId);
      if (tabId === tab.id) return { ...current, url: 'https://www.rutube.ru/video/123' };
      return current;
    };
    return JSON.stringify({ tabId: tab.id });
  })()`));

  const autoOn = JSON.parse(await evaluate(popup.webSocketDebuggerUrl, `(async () => {
    const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
    const tabId = ${autoTab.tabId};
    const enabled = await chrome.runtime.sendMessage({
      type: 'autoEnable',
      tabId,
      url: 'https://www.rutube.ru/video/123'
    });
    await wait(500);
    return JSON.stringify({
      enabled,
      state: await chrome.runtime.sendMessage({ type: 'getState', tabId }),
      session: await chrome.storage.session.get(['activeTabId', 'activeMode', 'autoTabId'])
    });
  })()`));
  console.log('Автовключение по домену:', JSON.stringify(autoOn));
  if (
    !autoOn.enabled.ok ||
    !autoOn.enabled.started ||
    autoOn.enabled.matched !== 'rutube.ru' ||
    !autoOn.state.processing ||
    autoOn.state.mode !== 'compressor' ||
    autoOn.session.activeTabId !== autoTab.tabId ||
    autoOn.session.activeMode !== 'compressor' ||
    autoOn.session.autoTabId !== autoTab.tabId
  ) {
    throw new Error('компрессор не включился сам на домене из настроек');
  }

  const staleEnded = JSON.parse(await evaluate(popup.webSocketDebuggerUrl, `(async () => {
    const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
    const tabId = ${autoTab.tabId};
    const before = await chrome.storage.session.get([
      'activeTabId',
      'activeMode',
      'activeCaptureId',
      'autoTabId'
    ]);
    chrome.runtime.sendMessage({ type: 'stream-ended', tabId, captureId: 'stale-capture' }).catch(() => {});
    await wait(300);
    return JSON.stringify({
      before,
      state: await chrome.runtime.sendMessage({ type: 'getState', tabId }),
      after: await chrome.storage.session.get([
        'activeTabId',
        'activeMode',
        'activeCaptureId',
        'autoTabId'
      ])
    });
  })()`));
  console.log('Запоздавший stream-ended:', JSON.stringify(staleEnded));
  if (
    !staleEnded.before.activeCaptureId ||
    !staleEnded.state.processing ||
    staleEnded.after.activeCaptureId !== staleEnded.before.activeCaptureId ||
    staleEnded.after.activeTabId !== autoTab.tabId ||
    staleEnded.after.autoTabId !== autoTab.tabId
  ) {
    throw new Error('запоздавший stream-ended сбросил новый захват');
  }

  const autoOff = JSON.parse(await evaluate(popup.webSocketDebuggerUrl, `(async () => {
    const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
    const tabId = ${autoTab.tabId};
    const toggle = await chrome.runtime.sendMessage({ type: 'toggle', tabId });
    await wait(400);
    const state = await chrome.runtime.sendMessage({ type: 'getState', tabId });
    const session = await chrome.storage.session.get(['activeTabId', 'activeMode', 'autoTabId', 'autoSuppressed']);
    const retry = await chrome.runtime.sendMessage({
      type: 'autoEnable',
      tabId,
      url: 'https://rutube.ru/video/2'
    });
    const notAuto = await chrome.runtime.sendMessage({
      type: 'autoEnable',
      tabId,
      url: 'https://example.com/'
    });
    return JSON.stringify({ toggle, state, session, retry, notAuto });
  })()`));
  console.log('Ручное выключение на домене и чужой домен:', JSON.stringify(autoOff));
  if (
    !autoOff.toggle.ok ||
    autoOff.state.processing ||
    autoOff.state.mode !== null ||
    autoOff.session.activeTabId != null ||
    autoOff.session.autoTabId != null ||
    !autoOff.session.autoSuppressed?.[autoTab.tabId] ||
    autoOff.retry.started ||
    autoOff.retry.matched !== 'rutube.ru' ||
    autoOff.notAuto.started ||
    autoOff.notAuto.matched !== null
  ) {
    throw new Error('ручное выключение или проверка домена сработали неверно');
  }

  const optionsPage = await (await fetch(
    `${base}/json/new?${encodeURIComponent(`chrome-extension://${extensionId}/options.html`)}`,
    { method: 'PUT' }
  )).json();
  await sleep(400);

  const optionsResult = JSON.parse(await evaluate(optionsPage.webSocketDebuggerUrl, `(async () => {
    const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
    await chrome.storage.local.set({ autoDomains: [] });
    await wait(200);
    const form = document.getElementById('addForm');
    const input = document.getElementById('domainInput');
    const error = document.getElementById('formError');

    input.value = 'not a domain';
    form.requestSubmit();
    await wait(100);
    const invalid = {
      errorVisible: !error.hidden,
      errorText: error.textContent,
      stored: (await chrome.storage.local.get('autoDomains')).autoDomains
    };

    input.value = 'https://www.Rutube.ru/video/123';
    form.requestSubmit();
    await wait(300);
    const afterAdd = {
      stored: (await chrome.storage.local.get('autoDomains')).autoDomains,
      names: [...document.querySelectorAll('.domain-name')].map((el) => el.textContent),
      emptyHidden: document.getElementById('emptyHint').hidden,
      errorHidden: error.hidden
    };

    input.value = 'https://www.rutube.ru/video/2';
    form.requestSubmit();
    await wait(200);
    const duplicate = {
      stored: (await chrome.storage.local.get('autoDomains')).autoDomains,
      noticeVisible: !document.getElementById('formNotice').hidden,
      noticeText: document.getElementById('formNotice').textContent,
      names: [...document.querySelectorAll('.domain-name')].map((el) => el.textContent)
    };

    document.querySelector('.remove').click();
    await wait(300);
    const afterRemove = {
      stored: (await chrome.storage.local.get('autoDomains')).autoDomains,
      names: [...document.querySelectorAll('.domain-name')].map((el) => el.textContent),
      emptyHidden: document.getElementById('emptyHint').hidden
    };

    input.value = 'm.rutube.ru';
    form.requestSubmit();
    await wait(200);
    input.value = 'rutube.ru';
    form.requestSubmit();
    await wait(300);
    const replaced = {
      stored: (await chrome.storage.local.get('autoDomains')).autoDomains,
      names: [...document.querySelectorAll('.domain-name')].map((el) => el.textContent)
    };
    document.querySelector('.remove').click();
    await wait(300);
    const afterReplaceRemove = {
      stored: (await chrome.storage.local.get('autoDomains')).autoDomains,
      names: [...document.querySelectorAll('.domain-name')].map((el) => el.textContent),
      emptyHidden: document.getElementById('emptyHint').hidden
    };
    return JSON.stringify({ invalid, afterAdd, duplicate, afterRemove, replaced, afterReplaceRemove });
  })()`));
  console.log('Страница настроек:', JSON.stringify(optionsResult));
  if (
    !optionsResult.invalid.errorVisible ||
    optionsResult.invalid.stored.length !== 0 ||
    optionsResult.afterAdd.stored.length !== 1 ||
    optionsResult.afterAdd.stored[0] !== 'rutube.ru' ||
    optionsResult.afterAdd.names[0] !== 'rutube.ru' ||
    !optionsResult.afterAdd.emptyHidden ||
    !optionsResult.afterAdd.errorHidden ||
    optionsResult.duplicate.stored.length !== 1 ||
    optionsResult.duplicate.stored[0] !== 'rutube.ru' ||
    optionsResult.duplicate.names.length !== 1 ||
    !optionsResult.duplicate.noticeVisible ||
    !optionsResult.duplicate.noticeText.includes('уже входит') ||
    optionsResult.afterRemove.stored.length !== 0 ||
    optionsResult.afterRemove.names.length !== 0 ||
    optionsResult.afterRemove.emptyHidden ||
    optionsResult.replaced.stored.length !== 1 ||
    optionsResult.replaced.stored[0] !== 'rutube.ru' ||
    optionsResult.replaced.names.length !== 1 ||
    optionsResult.afterReplaceRemove.stored.length !== 0 ||
    optionsResult.afterReplaceRemove.names.length !== 0 ||
    optionsResult.afterReplaceRemove.emptyHidden
  ) {
    throw new Error('страница настроек не сохраняет или не удаляет домены');
  }

  const fullscreenTab = JSON.parse(await evaluate(serviceWorkerUrl, `(async () => {
    const tabs = await chrome.tabs.query({ url: 'chrome-extension://${extensionId}/options.html' });
    const tab = tabs[0];
    const win = await chrome.windows.get(tab.windowId);
    await chrome.storage.session.set({ activeTabId: tab.id, activeMode: 'compressor' });
    return JSON.stringify({ tabId: tab.id, windowId: tab.windowId, before: win.state });
  })()`));

  const fullscreenEnter = JSON.parse(await evaluate(optionsPage.webSocketDebuggerUrl, `(async () => {
    const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
    const response = await chrome.runtime.sendMessage({ type: 'fullscreen-enter' });
    await wait(600);
    return JSON.stringify({ response });
  })()`));

  const fullscreenEntered = JSON.parse(await evaluate(serviceWorkerUrl, `(async () => {
    const win = await chrome.windows.get(${fullscreenTab.windowId});
    const stored = await chrome.storage.session.get('fullscreenWindows');
    return JSON.stringify({
      state: win.state,
      entry: stored.fullscreenWindows?.[${fullscreenTab.windowId}] ?? null
    });
  })()`));
  console.log('Полноэкранный режим, вход:', JSON.stringify(fullscreenEntered));
  if (
    !fullscreenEnter.response?.ok ||
    fullscreenEntered.state !== 'fullscreen' ||
    fullscreenEntered.entry?.tabId !== fullscreenTab.tabId ||
    fullscreenEntered.entry?.previousState !== fullscreenTab.before
  ) {
    throw new Error('окно не развернулось на весь экран при захвате вкладки');
  }

  const fullscreenExit = JSON.parse(await evaluate(optionsPage.webSocketDebuggerUrl, `(async () => {
    const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
    const response = await chrome.runtime.sendMessage({ type: 'fullscreen-exit' });
    await wait(600);
    return JSON.stringify({ response });
  })()`));

  const fullscreenExited = JSON.parse(await evaluate(serviceWorkerUrl, `(async () => {
    const win = await chrome.windows.get(${fullscreenTab.windowId});
    const stored = await chrome.storage.session.get('fullscreenWindows');
    await chrome.storage.session.remove(['activeTabId', 'activeMode']);
    return JSON.stringify({
      state: win.state,
      hasEntry: Object.prototype.hasOwnProperty.call(stored.fullscreenWindows ?? {}, ${fullscreenTab.windowId})
    });
  })()`));
  console.log('Полноэкранный режим, выход:', JSON.stringify(fullscreenExited));
  if (
    !fullscreenExit.response?.ok ||
    fullscreenExited.state !== fullscreenTab.before ||
    fullscreenExited.hasEntry
  ) {
    throw new Error('окно не вернуло прежний размер после выхода из полноэкранного режима');
  }

  console.log('OK');
} finally {
  if (process.platform === 'win32') {
    spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
  } else {
    child.kill();
  }
  await sleep(600);
  rmSync(profile, { recursive: true, force: true });
}
