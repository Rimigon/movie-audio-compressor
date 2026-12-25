// Аудиоцепочка для кино: выравнивает общую громкость, поднимает диалоги
// (центр стереокартинки) и ограничивает громкие пики.
//
// Идеи и коэффициенты:
// - выделение центра и VAD: алгоритм dialoguenhance из FFmpeg (LGPL-2.1),
//   переписан на JS с окном STFT и overlap-add;
// - авто-уровень по K-взвешенной громкости (BS.1770): подход Tapdeck (MIT);
// - компрессор и лимитер: классическая feed-forward схема.

const FFT_TWO_PI = Math.PI * 2;

function buildFFT(n) {
  const levels = Math.round(Math.log2(n));
  const rev = new Uint32Array(n);
  for (let i = 0; i < n; i++) {
    let x = i;
    let r = 0;
    for (let j = 0; j < levels; j++) {
      r = (r << 1) | (x & 1);
      x >>= 1;
    }
    rev[i] = r >>> 0;
  }
  const cos = new Float32Array(n >> 1);
  const sin = new Float32Array(n >> 1);
  for (let i = 0; i < (n >> 1); i++) {
    const a = (-FFT_TWO_PI * i) / n;
    cos[i] = Math.cos(a);
    sin[i] = Math.sin(a);
  }
  return { n, rev, cos, sin };
}

function fft(params, re, im) {
  const { n, rev, cos, sin } = params;
  for (let i = 0; i < n; i++) {
    const j = rev[i];
    if (j > i) {
      let t = re[i];
      re[i] = re[j];
      re[j] = t;
      t = im[i];
      im[i] = im[j];
      im[j] = t;
    }
  }
  for (let size = 2; size <= n; size <<= 1) {
    const half = size >> 1;
    const step = n / size;
    for (let i = 0; i < n; i += size) {
      for (let k = 0, j = 0; k < half; k++, j += step) {
        const l = i + k;
        const r = l + half;
        const c = cos[j];
        const s = sin[j];
        const tre = re[r] * c - im[r] * s;
        const tim = re[r] * s + im[r] * c;
        re[r] = re[l] - tre;
        im[r] = im[l] - tim;
        re[l] += tre;
        im[l] += tim;
      }
    }
  }
}

function ifft(params, re, im) {
  const n = params.n;
  for (let i = 0; i < n; i++) im[i] = -im[i];
  fft(params, re, im);
  const s = 1 / n;
  for (let i = 0; i < n; i++) {
    re[i] *= s;
    im[i] = -im[i] * s;
  }
}

// K-взвешивание по ITU-R BS.1770: два биквада, прямой формой I.
function kbiquad(c, st, x) {
  const y = c[0] * x + c[1] * st[0] + c[2] * st[1] - c[3] * st[2] - c[4] * st[3];
  st[1] = st[0];
  st[0] = x;
  st[3] = st[2];
  st[2] = y;
  return y;
}

function kWeightCoeffs(sr) {
  let f0 = 1681.974450955533;
  const g = 3.999843853973347;
  let q = 0.7071752369554196;
  let k = Math.tan((Math.PI * f0) / sr);
  const vh = 10 ** (g / 20);
  const vb = vh ** 0.4996667741545416;
  let a0 = 1 + k / q + k * k;
  const s1 = [
    (vh + (vb * k) / q + k * k) / a0,
    (2 * (k * k - vh)) / a0,
    (vh - (vb * k) / q + k * k) / a0,
    (2 * (k * k - 1)) / a0,
    (1 - k / q + k * k) / a0
  ];
  f0 = 38.13547087602444;
  q = 0.5003270373238773;
  k = Math.tan((Math.PI * f0) / sr);
  a0 = 1 + k / q + k * k;
  const s2 = [1 / a0, -2 / a0, 1 / a0, (2 * (k * k - 1)) / a0, (1 - k / q + k * k) / a0];
  return [s1, s2];
}

function highpassCoeffs(freq, sr) {
  const w0 = (FFT_TWO_PI * Math.min(Math.max(freq, 10), sr / 2 - 10)) / sr;
  const c = Math.cos(w0);
  const s = Math.sin(w0);
  const alpha = s / (2 * 0.70710678);
  const a0 = 1 + alpha;
  return {
    b0: ((1 + c) / 2) / a0,
    b1: -(1 + c) / a0,
    b2: ((1 + c) / 2) / a0,
    a1: (-2 * c) / a0,
    a2: (1 - alpha) / a0
  };
}

function biq(co, st, x) {
  const y = co.b0 * x + co.b1 * st[0] + co.b2 * st[1] - co.a1 * st[2] - co.a2 * st[3];
  st[1] = st[0];
  st[0] = x;
  st[3] = st[2];
  st[2] = y;
  return y;
}

function softComp(over, ratio, knee) {
  const halfKnee = knee / 2;
  if (knee > 0 && over > -halfKnee && over < halfKnee) {
    const x = over + halfKnee;
    return ((1 - 1 / ratio) * x * x) / (2 * knee);
  }
  if (over <= 0) return 0;
  return over * (1 - 1 / ratio);
}

class MovieCompressor extends AudioWorkletProcessor {
  static get parameterDescriptors() {
    return [
      {
        name: 'volume',
        defaultValue: 1,
        minValue: 0,
        maxValue: 3,
        automationRate: 'k-rate'
      }
    ];
  }

  constructor() {
    super();
    const sr = sampleRate;

    // ---- STFT-выделение диалога (FFmpeg dialoguenhance) ----
    const N = sr > 50000 ? 2048 : 1024;
    const H = N >> 2;
    const bins = (N >> 1) + 1;
    this.N = N;
    this.H = H;
    this.bins = bins;

    const window = new Float32Array(N);
    for (let n = 0; n < N; n++) window[n] = Math.sin((Math.PI * n) / (N - 1));
    this.window = window;
    this.fftParams = buildFFT(N);

    this.reL = new Float32Array(N);
    this.imL = new Float32Array(N);
    this.reR = new Float32Array(N);
    this.imR = new Float32Array(N);
    this.reC = new Float32Array(N);
    this.imC = new Float32Array(N);

    this.inL = new Float32Array(N);
    this.inR = new Float32Array(N);
    this.centerAcc = new Float32Array(N);
    this.prevMagC = new Float32Array(bins);
    this.prevMagD = new Float32Array(bins);
    this.vad = 0;

    this.dialogueVoice = 2;
    this.dialogueEnhance = 1.4;
    this.dialogueOriginal = 0;

    // ---- входной и выходной буферы (кадры по H сэмплов) ----
    this.inBufL = new Float32Array(H);
    this.inBufR = new Float32Array(H);
    this.inCount = 0;

    const cap = H * 2;
    this.outCap = cap;
    this.outRingL = new Float32Array(cap);
    this.outRingR = new Float32Array(cap);
    this.outRead = 0;
    this.outWrite = 0;
    this.outCount = 0;

    // ---- авто-уровень (AGC) ----
    this.targetLufs = -22;
    this.rangeDb = 12;
    this.gateLufs = -50;
    const speed = 0.65;
    const riseTime = 4 * 0.1 ** speed;
    const fallTime = 0.25 * 0.2 ** speed;
    this.upCoeff = Math.exp(-1 / (riseTime * sr));
    this.downCoeff = Math.exp(-1 / (fallTime * sr));
    this.loudAttack = 1 - Math.exp(-1 / (0.05 * sr));
    this.loudRelease = 1 - Math.exp(-1 / (0.4 * sr));
    this.kPow = 0;
    this.gainDb = 0;
    [this.kw1, this.kw2] = kWeightCoeffs(sr);
    this.kStL1 = new Float32Array(4);
    this.kStL2 = new Float32Array(4);
    this.kStR1 = new Float32Array(4);
    this.kStR2 = new Float32Array(4);
    this.lockLeft = Math.round(3 * sr);
    this.lockCoeff = Math.exp(-1 / (0.15 * sr));

    // ---- компрессор после AGC, чтобы не трогал тихую речь ----
    this.compThreshold = -14;
    this.compRatio = 3;
    this.compKnee = 6;
    this.compAttack = Math.exp(-1 / (0.005 * sr));
    this.compRelease = Math.exp(-1 / (0.16 * sr));
    this.compGainDb = 0;
    this.sc = highpassCoeffs(120, sr);
    this.scSt = new Float32Array(4);

    // ---- громкость пользователя (AudioParam volume, 0..3, перед лимитером) ----
    this.volume = 1;

    // ---- финальный лимитер ----
    this.ceiling = 10 ** (-1 / 20);
    this.limiterGain = 1;
    this.limiterRelease = 1 - Math.exp(-1 / (0.08 * sr));
  }

  process(inputs, outputs, parameters) {
    this.volume = parameters.volume ? parameters.volume[0] : 1;
    const input = inputs[0];
    const output = outputs[0];
    const outCh = output.length;
    const frames = output[0].length;
    const hasInput = input && input.length > 0;
    const inL = hasInput ? input[0] : null;
    const inR = hasInput ? (input[1] || input[0]) : null;

    for (let i = 0; i < frames; i++) {
      this.inBufL[this.inCount] = inL ? inL[i] : 0;
      this.inBufR[this.inCount] = inR ? inR[i] : 0;
      this.inCount++;
      if (this.inCount === this.H) {
        this.processFrame();
        this.inCount = 0;
      }

      let left = 0;
      let right = 0;
      if (this.outCount > 0) {
        left = this.outRingL[this.outRead];
        right = this.outRingR[this.outRead];
        this.outRead = (this.outRead + 1) % this.outCap;
        this.outCount--;
      }
      output[0][i] = left;
      if (outCh > 1) output[1][i] = right;
    }
    return true;
  }

  processFrame() {
    const { N, H, bins, window, inL, inR, centerAcc } = this;

    inL.copyWithin(0, H);
    inR.copyWithin(0, H);
    centerAcc.copyWithin(0, H);
    inL.set(this.inBufL, N - H);
    inR.set(this.inBufR, N - H);
    centerAcc.fill(0, N - H);

    const reL = this.reL;
    const imL = this.imL;
    const reR = this.reR;
    const imR = this.imR;
    for (let n = 0; n < N; n++) {
      const w = window[n];
      reL[n] = inL[n] * w;
      imL[n] = 0;
      reR[n] = inR[n] * w;
      imR[n] = 0;
    }

    fft(this.fftParams, reL, imL);
    fft(this.fftParams, reR, imR);

    const reC = this.reC;
    const imC = this.imC;
    const prevMagC = this.prevMagC;
    const prevMagD = this.prevMagD;

    // Центр = общая для L и R часть спектра. Широкие эффекты и музыка
    // (разные L/R) дают малый коэффициент центра.
    for (let k = 0; k < bins; k++) {
      const lre = reL[k];
      const lim = imL[k];
      const rre = reR[k];
      const rim = imR[k];
      const dre = lre - rre;
      const dim = lim - rim;
      const sre = lre + rre;
      const sim = lim + rim;
      const dPow = dre * dre + dim * dim;
      const sPow = sre * sre + sim * sim;
      const a = 0.5 * (1 - Math.sqrt(dPow / (sPow + 1e-12)));
      reC[k] = a * sre;
      imC[k] = a * sim;
    }

    // VAD: речь меняется во времени и сидит в центре; сравниваем изменение
    // спектра центра с изменением боковой компоненты (L - R).
    let fluxCenter = 0;
    let fluxSide = 0;
    for (let k = 0; k < bins; k++) {
      const cre = reC[k];
      const cim = imC[k];
      const magC = Math.sqrt(cre * cre + cim * cim);
      const dC = magC - prevMagC[k];
      if (dC > 0) fluxCenter += dC * dC;
      prevMagC[k] = magC;

      const dre = reL[k] - reR[k];
      const dim = imL[k] - imR[k];
      const magD = Math.sqrt(dre * dre + dim * dim);
      const dD = magD - prevMagD[k];
      if (dD > 0) fluxSide += dD * dD;
      prevMagD[k] = magD;
    }

    let rawVad = this.dialogueVoice * (fluxCenter / (fluxCenter + fluxSide + 1e-12) - 0.5);
    if (rawVad < 0) rawVad = 0;
    else if (rawVad > 1) rawVad = 1;
    const vad = rawVad * 0.1 + this.vad * 0.9;
    this.vad = vad;

    for (let k = 0; k < bins; k++) {
      const cre = reC[k];
      const cim = imC[k];
      const cP = cre * cre + cim * cim;
      const dre = reL[k] - reR[k];
      const dim = imL[k] - imR[k];
      const sideP = dre * dre + dim * dim;
      const centerWeight = cP / (cP + sideP + 1e-12);
      const mult = this.dialogueOriginal + vad * centerWeight * this.dialogueEnhance;
      reC[k] = cre * mult;
      imC[k] = cim * mult;
    }

    // Достраиваем сопряжённые бины, чтобы получить вещественный сигнал.
    imC[0] = 0;
    imC[bins - 1] = 0;
    for (let k = 1; k < bins - 1; k++) {
      reC[N - k] = reC[k];
      imC[N - k] = -imC[k];
    }
    ifft(this.fftParams, reC, imC);

    // Окно на синтезе; при 75% перекрытии сумма квадратов окна равна 2.
    for (let n = 0; n < N; n++) {
      centerAcc[n] += reC[n] * window[n] * 0.5;
    }

    const { outRingL, outRingR, outCap } = this;

    for (let j = 0; j < H; j++) {
      const l = inL[j];
      const r = inR[j];
      const dialogue = centerAcc[j];

      // --- AGC по K-взвешенной громкости (BS.1770) ---
      const yl1 = kbiquad(this.kw1, this.kStL1, l);
      const yl = kbiquad(this.kw2, this.kStL2, yl1);
      const yr1 = kbiquad(this.kw1, this.kStR1, r);
      const yr = kbiquad(this.kw2, this.kStR2, yr1);
      const kp = yl * yl + yr * yr;
      this.kPow += (kp - this.kPow) * (kp > this.kPow ? this.loudAttack : this.loudRelease);
      const lufs = -0.691 + 10 * Math.log10(this.kPow + 1e-12);

      let desired = this.gainDb;
      if (lufs > this.gateLufs) {
        desired = this.targetLufs - lufs;
        if (desired > this.rangeDb) desired = this.rangeDb;
        else if (desired < -this.rangeDb) desired = -this.rangeDb;
      }

      let coef = desired < this.gainDb ? this.downCoeff : this.upCoeff;
      if (this.lockLeft > 0 && lufs > this.gateLufs) {
        if (Math.abs(desired - this.gainDb) < 1) {
          this.lockLeft = 0;
        } else {
          this.lockLeft--;
          if (coef === this.upCoeff) coef = this.lockCoeff;
        }
      }
      this.gainDb = desired + (this.gainDb - desired) * coef;

      const agcGain = 10 ** (this.gainDb / 20);
      const afterL = l * agcGain;
      const afterR = r * agcGain;

      // --- компрессор: детектор по верхней середине, без басов ---
      const mono = 0.5 * (afterL + afterR);
      const sc = biq(this.sc, this.scSt, mono);
      const detDb = 20 * Math.log10(Math.abs(sc) + 1e-9);
      const targetComp = -softComp(detDb - this.compThreshold, this.compRatio, this.compKnee);
      const more = Math.abs(targetComp) > Math.abs(this.compGainDb);
      const compCoef = more ? this.compAttack : this.compRelease;
      this.compGainDb = targetComp + (this.compGainDb - targetComp) * compCoef;
      const compGain = 10 ** (this.compGainDb / 20);

      const totalGain = agcGain * compGain * this.volume;
      let outL = (l + dialogue) * totalGain;
      let outR = (r + dialogue) * totalGain;

      // --- финальный лимитер ---
      const peak = Math.max(Math.abs(outL), Math.abs(outR));
      if (peak > this.ceiling) {
        const needed = this.ceiling / peak;
        if (needed < this.limiterGain) this.limiterGain = needed;
      } else {
        this.limiterGain += (1 - this.limiterGain) * this.limiterRelease;
      }
      outL *= this.limiterGain;
      outR *= this.limiterGain;

      // На случай экстремальных значений.
      if (!Number.isFinite(outL)) outL = 0;
      if (!Number.isFinite(outR)) outR = 0;

      outRingL[this.outWrite] = outL;
      outRingR[this.outWrite] = outR;
      this.outWrite = (this.outWrite + 1) % outCap;
      this.outCount++;
    }
  }
}

registerProcessor('movie-compressor', MovieCompressor);
