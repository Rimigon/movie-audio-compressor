import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const here = path.dirname(fileURLToPath(import.meta.url));
const source = readFileSync(path.join(here, '..', 'compressor-worklet.js'), 'utf8');

let Processor = null;
const sandbox = {
  sampleRate: 48000,
  AudioWorkletProcessor: class {
    constructor() {
      this.port = { onmessage: null, postMessage() {} };
    }
  },
  registerProcessor: (name, cls) => {
    if (name === 'movie-compressor') Processor = cls;
  }
};
vm.runInNewContext(source, sandbox, { filename: 'compressor-worklet.js' });
assert.ok(Processor, 'worklet зарегистрировал movie-compressor');

const SR = 48000;
const BLOCK = 128;
const LATENCY = 1023; // задержка STFT + буферизация при блоках по 128

function render(left, right, volumeGain = 1) {
  const processor = new Processor();
  const total = left.length;
  const outL = new Float32Array(total);
  const outR = new Float32Array(total);
  for (let offset = 0; offset < total; offset += BLOCK) {
    const size = Math.min(BLOCK, total - offset);
    const inputL = new Float32Array(BLOCK);
    const inputR = new Float32Array(BLOCK);
    inputL.set(left.subarray(offset, offset + size));
    inputR.set(right.subarray(offset, offset + size));
    const out = [new Float32Array(BLOCK), new Float32Array(BLOCK)];
    const keep = processor.process([[inputL, inputR]], [out], {
      volume: new Float32Array([volumeGain])
    });
    assert.equal(keep, true);
    for (let i = 0; i < size; i++) {
      outL[offset + i] = out[0][i];
      outR[offset + i] = out[1][i];
    }
  }
  return { outL, outR };
}

// --- синтетический фильм: речь в центре, широкие эффекты по бокам ---
function buildMovie(seconds = 7) {
  const total = SR * seconds;
  const voice = new Float32Array(total);
  const fxL = new Float32Array(total);
  const fxR = new Float32Array(total);
  const freqs = [140, 280, 560, 1120, 2240, 3000];
  const amps = [0.5, 0.5, 0.4, 0.3, 0.2, 0.12];
  const speechWindows = [
    [0.6, 2.3],
    [3.0, 4.2],
    [5.0, 5.9]
  ];
  const fxWindows = [
    [2.4, 2.9],
    [4.3, 4.9],
    [6.2, 6.5]
  ];
  let stA = 123456789;
  let stB = 987654321;
  const rand = (s) => {
    s.state = (s.state * 1664525 + 1013904223) >>> 0;
    return s.state / 4294967296;
  };
  const rngA = { state: stA };
  const rngB = { state: stB };
  for (let i = 0; i < total; i++) {
    const t = i / SR;
    let env = 0;
    for (const [a, b] of speechWindows) {
      if (t > a && t < b) {
        const ph = (t * 4) % 1;
        env = 0.35 + 0.65 * Math.sin(Math.PI * ph) ** 2;
      }
    }
    // фраза начинается/заканчивается плавно
    for (const [a, b] of speechWindows) {
      if (t > a && t < b) {
        const fadeIn = Math.min(1, (t - a) / 0.03);
        const fadeOut = Math.min(1, (b - t) / 0.03);
        env *= Math.min(fadeIn, fadeOut);
      }
    }
    let s = 0;
    for (let k = 0; k < freqs.length; k++) {
      s += amps[k] * Math.sin(2 * Math.PI * freqs[k] * t + k * 0.7);
    }
    voice[i] = s * env * 0.1;

    let fxEnv = 0;
    for (const [a, b] of fxWindows) {
      if (t > a && t < b) fxEnv = Math.sin(Math.PI * ((t - a) / (b - a))) ** 2;
    }
    const boom = Math.sin(2 * Math.PI * 55 * t) * 0.5 + Math.sin(2 * Math.PI * 110 * t) * 0.2;
    const n1 = (rand(rngA) - 0.5) * 2;
    const n2 = (rand(rngB) - 0.5) * 2;
    fxL[i] = (boom + n1 * 0.35) * fxEnv * 0.8;
    fxR[i] = (boom + n2 * 0.35) * fxEnv * 0.8;
  }
  const L = new Float32Array(total);
  const R = new Float32Array(total);
  for (let i = 0; i < total; i++) {
    L[i] = voice[i] + fxL[i];
    R[i] = voice[i] + fxR[i];
  }
  return { L, R, voice, fxL, fxR };
}

function rmsDb(signal, fromSec, toSec, shift = 0) {
  const from = Math.round(fromSec * SR) + shift;
  const to = Math.round(toSec * SR) + shift;
  let sum = 0;
  let peak = 0;
  for (let i = from; i < to; i++) {
    const v = signal[i];
    sum += v * v;
    if (Math.abs(v) > peak) peak = Math.abs(v);
  }
  return {
    rmsDb: 10 * Math.log10(sum / (to - from) + 1e-20),
    peak
  };
}

function sideRmsDb(signalL, signalR, fromSec, toSec, shift = 0) {
  const from = Math.round(fromSec * SR) + shift;
  const to = Math.round(toSec * SR) + shift;
  let sum = 0;
  for (let i = from; i < to; i++) {
    const d = (signalL[i] - signalR[i]) * 0.5;
    sum += d * d;
  }
  return 10 * Math.log10(sum / (to - from) + 1e-20);
}

const movie = buildMovie();

// Тот же эквалайзер, что стоит в offscreen.js перед ворклетом (RBJ-биквады).
function biquadCoeffs({ type, frequency, gain = 0, q = 0.707 }) {
  const w0 = (2 * Math.PI * frequency) / SR;
  const cos = Math.cos(w0);
  const sin = Math.sin(w0);
  const A = 10 ** (gain / 40);
  if (type === 'highpass') {
    const alpha = sin / (2 * q);
    const a0 = 1 + alpha;
    return [((1 + cos) / 2) / a0, -(1 + cos) / a0, ((1 + cos) / 2) / a0, (-2 * cos) / a0, (1 - alpha) / a0];
  }
  if (type === 'lowshelf') {
    const alpha = (sin / 2) * Math.sqrt((A + 1 / A) * (1 / 1 - 1) + 2);
    const a0 = (A + 1) + (A - 1) * cos + 2 * Math.sqrt(A) * alpha;
    return [
      (A * ((A + 1) - (A - 1) * cos + 2 * Math.sqrt(A) * alpha)) / a0,
      (2 * A * ((A - 1) - (A + 1) * cos)) / a0,
      (A * ((A + 1) - (A - 1) * cos - 2 * Math.sqrt(A) * alpha)) / a0,
      (-2 * ((A - 1) + (A + 1) * cos)) / a0,
      ((A + 1) + (A - 1) * cos - 2 * Math.sqrt(A) * alpha) / a0
    ];
  }
  if (type === 'highshelf') {
    const alpha = (sin / 2) * Math.sqrt((A + 1 / A) * (1 / 1 - 1) + 2);
    const a0 = (A + 1) - (A - 1) * cos + 2 * Math.sqrt(A) * alpha;
    return [
      (A * ((A + 1) + (A - 1) * cos + 2 * Math.sqrt(A) * alpha)) / a0,
      (-2 * A * ((A - 1) + (A + 1) * cos)) / a0,
      (A * ((A + 1) + (A - 1) * cos - 2 * Math.sqrt(A) * alpha)) / a0,
      (2 * ((A - 1) - (A + 1) * cos)) / a0,
      ((A + 1) - (A - 1) * cos - 2 * Math.sqrt(A) * alpha) / a0
    ];
  }
  // peaking
  const alpha = sin / (2 * q);
  const a0 = 1 + alpha / A;
  return [(1 + alpha * A) / a0, (-2 * cos) / a0, (1 - alpha * A) / a0, (-2 * cos) / a0, (1 - alpha / A) / a0];
}

function applyEq(signal, configs) {
  let current = signal;
  for (const config of configs) {
    const [b0, b1, b2, a1, a2] = biquadCoeffs(config);
    const out = new Float32Array(current.length);
    let x1 = 0, x2 = 0, y1 = 0, y2 = 0;
    for (let i = 0; i < current.length; i++) {
      const x = current[i];
      const y = b0 * x + b1 * x1 + b2 * x2 - a1 * y1 - a2 * y2;
      x2 = x1; x1 = x; y2 = y1; y1 = y;
      out[i] = y;
    }
    current = out;
  }
  return current;
}

const eqChain = [
  { type: 'highpass', frequency: 50, q: 0.7 },
  { type: 'lowshelf', frequency: 120, gain: -2.5 },
  { type: 'peaking', frequency: 350, q: 1.0, gain: -1.5 },
  { type: 'peaking', frequency: 2800, q: 1.1, gain: 2.5 },
  { type: 'highshelf', frequency: 9000, gain: 1.0 }
];
const eqL = applyEq(movie.L, eqChain);
const eqR = applyEq(movie.R, eqChain);

const out = render(eqL, eqR);

const voiceIn = rmsDb(movie.L, 0.9, 2.0).rmsDb;
const voiceOut = rmsDb(out.outL, 0.9, 2.0, LATENCY).rmsDb;
const fxIn = rmsDb(movie.L, 2.45, 2.85).rmsDb;
const fxOut = rmsDb(out.outL, 2.45, 2.85, LATENCY).rmsDb;
const sideIn = sideRmsDb(movie.L, movie.R, 0.9, 2.0);
const sideOut = sideRmsDb(out.outL, out.outR, 0.9, 2.0, LATENCY);

console.log('голос: вход', voiceIn.toFixed(1), 'дБ -> выход', voiceOut.toFixed(1), 'дБ, изменение', (voiceOut - voiceIn).toFixed(1), 'дБ');
console.log('эффекты: вход', fxIn.toFixed(1), 'дБ -> выход', fxOut.toFixed(1), 'дБ, изменение', (fxOut - fxIn).toFixed(1), 'дБ');
console.log('разрыв голос/эффекты: вход', (voiceIn - fxIn).toFixed(1), 'дБ -> выход', (voiceOut - fxOut).toFixed(1), 'дБ');
console.log('боковая составляющая голоса: вход', sideIn.toFixed(1), 'дБ -> выход', sideOut.toFixed(1), 'дБ');

const gapIn = voiceIn - fxIn;
const gapOut = voiceOut - fxOut;
assert.ok(voiceOut - voiceIn >= 3, 'голос должен стать заметно громче');
assert.ok(fxOut - fxIn <= 0.5, 'эффекты не должны стать громче');
assert.ok(gapOut - gapIn >= 5, 'разрыв между голосом и эффектами должен вырасти');
assert.ok(sideOut - sideIn <= 0.5, 'широкий фон не должен подниматься вместе с голосом');

let peakAll = 0;
for (let i = 0; i < out.outL.length; i++) {
  assert.ok(Number.isFinite(out.outL[i]) && Number.isFinite(out.outR[i]), 'нет NaN/Infinity');
  const p = Math.max(Math.abs(out.outL[i]), Math.abs(out.outR[i]));
  if (p > peakAll) peakAll = p;
}
console.log('максимальный пик:', (20 * Math.log10(peakAll + 1e-12)).toFixed(2), 'дБ');
assert.ok(peakAll <= 0.9, 'пик не должен превышать лимитер');

// Тишина на входе: на выходе нет шума и самовозбуждения.
const silence = new Float32Array(SR * 2);
const silentOut = render(silence, silence);
let silentPeak = 0;
for (let i = SR; i < silence.length; i++) {
  silentPeak = Math.max(silentPeak, Math.abs(silentOut.outL[i]), Math.abs(silentOut.outR[i]));
}
assert.ok(silentPeak < 1e-6, 'на тишине выход должен быть тихим');

// Моно-сигнал не должен ломать обработку.
const mono = render(movie.voice, movie.voice);
let monoPeak = 0;
for (let i = 0; i < mono.outL.length; i++) monoPeak = Math.max(monoPeak, Math.abs(mono.outL[i]));
assert.ok(monoPeak > 0 && monoPeak <= 0.9, 'моно обрабатывается и не клиппится');

// Ползунок громкости: 200% даёт заметную прибавку, но лимитер держит пик.
const boosted = render(eqL, eqR, 2);
const boostedVoice = rmsDb(boosted.outL, 0.9, 2.0, LATENCY).rmsDb;
let boostedPeak = 0;
for (let i = 0; i < boosted.outL.length; i++) {
  boostedPeak = Math.max(boostedPeak, Math.abs(boosted.outL[i]), Math.abs(boosted.outR[i]));
}
console.log('громкость 200%: голос', boostedVoice.toFixed(1), 'дБ (было', voiceOut.toFixed(1), 'дБ), пик', (20 * Math.log10(boostedPeak + 1e-12)).toFixed(2), 'дБ');
assert.ok(boostedVoice - voiceOut >= 3, '200% должны заметно поднимать громкость');
assert.ok(boostedPeak <= 0.9, 'лимитер держит пик и при усилении');

const muted = render(eqL, eqR, 0);
const mutedTail = rmsDb(muted.outL, 1.5, 2.0, LATENCY).rmsDb;
assert.ok(mutedTail < -80, 'на 0% звук должен уходить в тишину');

console.log('OK');
