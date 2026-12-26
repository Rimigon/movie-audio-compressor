let stream = null;
let context = null;
let compressorNode = null;
let volumeNode = null;
let sourceNode = null;
let chainNodes = [];
let activeMode = null;
let workletLoaded = false;
let desiredVolume = 1;

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (message?.target !== 'offscreen') return;

  if (message.type === 'start') {
    start(message).then(
      () => sendResponse({ ok: true }),
      (error) => sendResponse({ ok: false, error: error?.message || String(error) })
    );
    return true;
  }

  if (message.type === 'stop') {
    stop().then(
      () => sendResponse({ ok: true }),
      (error) => sendResponse({ ok: false, error: error?.message || String(error) })
    );
    return true;
  }

  if (message.type === 'setMode') {
    setMode(message).then(
      () => sendResponse({ ok: true }),
      (error) => sendResponse({ ok: false, error: error?.message || String(error) })
    );
    return true;
  }

  if (message.type === 'volume') {
    applyVolume(message.value);
    sendResponse({ ok: true });
    return;
  }
});

function clampVolume(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return 1;
  return Math.min(3, Math.max(0, n));
}

function applyVolume(value, immediate = false) {
  desiredVolume = clampVolume(value);
  if (!context) return;
  const now = context.currentTime;

  if (compressorNode) {
    const param = compressorNode.parameters.get('volume');
    if (!param) return;
    if (immediate) {
      param.cancelScheduledValues(now);
      param.setValueAtTime(desiredVolume, now);
    } else {
      param.setTargetAtTime(desiredVolume, now, 0.03);
    }
  } else if (volumeNode) {
    if (immediate) {
      volumeNode.gain.cancelScheduledValues(now);
      volumeNode.gain.setValueAtTime(desiredVolume, now);
    } else {
      volumeNode.gain.setTargetAtTime(desiredVolume, now, 0.03);
    }
  }
}

function disconnectGraph() {
  if (sourceNode) {
    try {
      sourceNode.disconnect();
    } catch {
      // Уже отключён.
    }
  }
  for (const node of chainNodes) {
    try {
      node.disconnect();
    } catch {
      // Уже отключён.
    }
  }
  sourceNode = null;
  chainNodes = [];
  compressorNode = null;
  volumeNode = null;
}

async function buildGraph(mode) {
  if (!context || !stream) throw new Error('Захват звука не запущен');
  disconnectGraph();

  const source = context.createMediaStreamSource(stream);
  sourceNode = source;
  const now = context.currentTime;

  if (mode === 'compressor') {
    if (!workletLoaded) {
      await context.audioWorklet.addModule('compressor-worklet.js');
      workletLoaded = true;
    }

    // Эквалайзер под кино: убираем гул и «кашу», слегка поднимаем голос.
    const filters = [
      { type: 'highpass', frequency: 50, q: 0.7 },
      { type: 'lowshelf', frequency: 120, gain: -2.5 },
      { type: 'peaking', frequency: 350, q: 1.0, gain: -1.5 },
      { type: 'peaking', frequency: 2800, q: 1.1, gain: 2.5 },
      { type: 'highshelf', frequency: 9000, gain: 1.0 }
    ];

    let previous = source;
    const nodes = [];
    for (const config of filters) {
      const filter = context.createBiquadFilter();
      filter.type = config.type;
      filter.frequency.value = config.frequency;
      if (config.q != null) filter.Q.value = config.q;
      if (config.gain != null) filter.gain.value = config.gain;
      previous.connect(filter);
      previous = filter;
      nodes.push(filter);
    }

    const node = new AudioWorkletNode(context, 'movie-compressor', {
      numberOfInputs: 1,
      numberOfOutputs: 1,
      outputChannelCount: [2]
    });
    const param = node.parameters.get('volume');
    if (param) param.setValueAtTime(desiredVolume, now);
    previous.connect(node).connect(context.destination);
    nodes.push(node);

    chainNodes = nodes;
    compressorNode = node;
  } else if (mode === 'volume') {
    const gain = context.createGain();
    gain.gain.setValueAtTime(desiredVolume, now);
    source.connect(gain).connect(context.destination);
    chainNodes = [gain];
    volumeNode = gain;
  } else {
    throw new Error(`Неизвестный режим: ${mode}`);
  }

  activeMode = mode;
}

async function start({ streamId, tabId, volume, mode, captureId }) {
  await stop();
  desiredVolume = clampVolume(volume);

  let mediaStream = null;
  let audioContext = null;
  try {
    mediaStream = await navigator.mediaDevices.getUserMedia({
      audio: {
        mandatory: {
          chromeMediaSource: 'tab',
          chromeMediaSourceId: streamId
        }
      },
      video: false
    });

    audioContext = new AudioContext();
    stream = mediaStream;
    context = audioContext;
    workletLoaded = false;
    activeMode = null;

    await buildGraph(mode || 'compressor');
    if (audioContext.state === 'suspended') await audioContext.resume();

    const track = mediaStream.getAudioTracks()[0];
    track?.addEventListener('ended', () => {
      if (stream !== mediaStream) return;
      stop().finally(() => {
        chrome.runtime.sendMessage({ type: 'stream-ended', tabId, captureId }).catch(() => {});
      });
    });
  } catch (error) {
    disconnectGraph();
    if (stream === mediaStream) {
      stream = null;
      context = null;
      activeMode = null;
      workletLoaded = false;
    }
    try {
      mediaStream?.getTracks().forEach((track) => track.stop());
      await audioContext?.close();
    } catch {
      // Уже закрыто.
    }
    throw error;
  }
}

async function setMode({ mode, volume }) {
  if (!stream || !context) throw new Error('Захват звука ещё не запущен');
  if (mode !== 'compressor' && mode !== 'volume') throw new Error(`Неизвестный режим: ${mode}`);
  if (volume != null) desiredVolume = clampVolume(volume);
  await buildGraph(mode);
  if (context.state === 'suspended') await context.resume();
}

async function stop() {
  const previousStream = stream;
  const previousContext = context;
  disconnectGraph();
  stream = null;
  context = null;
  activeMode = null;
  workletLoaded = false;

  if (previousStream) {
    for (const track of previousStream.getTracks()) track.stop();
  }
  if (previousContext) {
    try {
      await previousContext.close();
    } catch {
      // Уже закрыт.
    }
  }
}
