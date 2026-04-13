/**
 * SpeechAvatar — small helper for cartoon lip-sync from transcript + word timings.
 * No dependencies. Works with full-face SVG (or PNG) sets keyed by viseme name.
 *
 * Typical shapes: smile (idle), neutral, open, ahh, ohh, blink (full-face blink).
 */

/** @typedef {{ word: string, start: number, end: number }} WordTiming */

const DEFAULT_ASSET = (name) => `images/saikat/saikat-${name}.svg`;

const DEFAULT_VISEME_RULES = [
  { test: (v) => /[aæɑ]/.test(v), shape: "ahh" },
  { test: (v) => /[oɔuʊ]/.test(v), shape: "ohh" },
  { test: (v) => /[eɛɪiy]/.test(v), shape: "open" },
];

/**
 * Map an English token to a mouth/face variant using simple vowel heuristics.
 * @param {string} word
 * @param {{ rules?: { test: (vowelCluster: string) => boolean, shape: string }[], fallback?: string }=} options
 * @returns {string}
 */
export function wordToVisemeShape(word, options = {}) {
  const rules = options.rules ?? DEFAULT_VISEME_RULES;
  const fallback = options.fallback ?? "open";
  const letters = String(word).replace(/[^a-zA-Zæɑɔʊɛɪy]/g, "");
  if (!letters) return "neutral";

  if (/^[mbp]+/i.test(letters) && !/[aeiouy]/i.test(letters)) return "neutral";

  const vowelMatch = letters.match(/[aeiouyæɑɔʊɛɪ]+/i);
  if (!vowelMatch) {
    if (/[mbp]/i.test(letters[0])) return "neutral";
    return fallback;
  }

  const vowel = vowelMatch[0].toLowerCase();
  for (const { test, shape } of rules) {
    if (test(vowel)) return shape;
  }
  return fallback;
}

/**
 * Spread words across a known audio duration; time per word ∝ character count.
 * @param {string} text
 * @param {number} totalDurationSeconds
 * @param {{ gapBetweenWords?: number }=} opts gap in seconds (default 0.05)
 * @returns {WordTiming[]}
 */
export function estimateWordTimingsFromChars(text, totalDurationSeconds, opts = {}) {
  const gap = opts.gapBetweenWords ?? 0.05;
  const words = text.trim().match(/\S+/g);
  if (!words?.length || !(totalDurationSeconds > 0)) return [];

  const n = words.length;
  const totalGaps = gap * Math.max(0, n - 1);
  const budget = Math.max(0.05, totalDurationSeconds - totalGaps);
  const totalChars = words.reduce((s, w) => s + w.length, 0) || 1;

  let cursor = 0;
  return words.map((word) => {
    const duration = (word.length / totalChars) * budget;
    const start = cursor;
    const end = cursor + duration;
    cursor = end + gap;
    return { word, start, end };
  });
}

/**
 * Resolve which face asset to show at time `t` for ordered, non-overlapping word spans.
 * Uses {@link idleShape} only after the last word ends; any gap before the first word, between
 * words, and the closing beat at each word tail maps to **neutral**.
 *
 * @param {WordTiming[]} timings sorted by start (typically from {@link estimateWordTimingsFromChars})
 * @param {number} t seconds
 * @param {{ closeMs?: number, idleShape?: string }=} opts
 * @returns {string} viseme / asset key
 */
export function visemeAtTime(timings, t, opts = {}) {
  const closeMs = opts.closeMs ?? 50;
  const closeSec = closeMs / 1000;
  const idleShape = opts.idleShape ?? "smile";

  if (!timings.length) return idleShape;

  const last = timings[timings.length - 1];
  if (t >= last.end) return idleShape;

  if (t < timings[0].start) return "neutral";

  for (let i = 1; i < timings.length; i++) {
    const prevEnd = timings[i - 1].end;
    const nextStart = timings[i].start;
    if (t >= prevEnd && t < nextStart) return "neutral";
  }

  for (let i = 0; i < timings.length; i++) {
    const { word, start, end } = timings[i];
    if (t < start || t >= end) continue;
    if (t >= end - closeSec) return "neutral";
    return wordToVisemeShape(word);
  }

  return "neutral";
}

export class SpeechAvatarAnimator {
  /**
   * @param {HTMLElement} container
   * @param {{
   *   getAssetUrl?: (shape: string) => string,
   *   idleShape?: string,
   *   shapes?: string[],
   *   transitionMs?: number,
   *   blinkCloseMs?: number,
   *   blinkMinIntervalMs?: number,
   *   blinkMaxIntervalMs?: number,
   * }=} options
   */
  constructor(container, options = {}) {
    this.container = container;
    this.getAssetUrl = options.getAssetUrl ?? DEFAULT_ASSET;
    this.idleShape = options.idleShape ?? "smile";
    this.shapes = options.shapes ?? ["smile", "neutral", "open", "ahh", "ohh", "blink"];
    this.transitionMs = options.transitionMs ?? 72;
    this.blinkCloseMs = options.blinkCloseMs ?? 150;
    this.blinkMinIntervalMs = options.blinkMinIntervalMs ?? 2000;
    this.blinkMaxIntervalMs = options.blinkMaxIntervalMs ?? 5000;

    /** @type {Record<string, HTMLImageElement>} */
    this.layers = {};
    /** @type {number | null} */
    this._raf = null;
    /** @type {ReturnType<typeof setTimeout> | null} */
    this._blinkTimer = null;
    /** @type {HTMLAudioElement | null} */
    this._audio = null;
    /** @type {WordTiming[] | null} */
    this._timings = null;
    this._speaking = false;

    this._buildDom();
  }

  _buildDom() {
    const wrap = document.createElement("div");
    wrap.className = "speech-avatar-wrap";
    wrap.style.cssText =
      "position:relative;width:100%;max-width:min(420px,100%);margin:0 auto;line-height:0;";

    const pad = document.createElement("div");
    pad.style.cssText = "width:100%;padding-bottom:150%;pointer-events:none;";

    const root = document.createElement("div");
    root.className = "speech-avatar-root";
    root.style.cssText =
      "position:absolute;inset:0;overflow:hidden;border-radius:12px;background:#f4f4f5;";
    this.root = root;

    for (const shape of this.shapes) {
      const img = document.createElement("img");
      img.alt = shape;
      img.draggable = false;
      img.dataset.shape = shape;
      img.src = this.getAssetUrl(shape);
      img.style.cssText =
        "position:absolute;inset:0;width:100%;height:100%;object-fit:contain;" +
        `opacity:0;transition:opacity ${this.transitionMs}ms ease-out;pointer-events:none;`;
      this.layers[shape] = img;
      root.appendChild(img);
    }

    wrap.appendChild(pad);
    wrap.appendChild(root);
    this.container.appendChild(wrap);

    this.setShape(this.idleShape, { immediate: true });
  }

  /**
   * @param {string} shape
   * @param {{ immediate?: boolean }=} opts
   */
  setShape(shape, opts = {}) {
    const immediate = opts.immediate ?? false;
    for (const name of this.shapes) {
      const el = this.layers[name];
      if (!el) continue;
      const on = name === shape;
      el.style.transition = immediate ? "none" : "";
      el.style.opacity = on ? "1" : "0";
      if (immediate) {
        void el.offsetHeight;
        el.style.transition = `opacity ${this.transitionMs}ms ease-out`;
      }
    }
    this._currentShape = shape;
  }

  _clearBlinkSchedule() {
    if (this._blinkTimer) {
      clearTimeout(this._blinkTimer);
      this._blinkTimer = null;
    }
  }

  _scheduleNextBlink() {
    this._clearBlinkSchedule();
    if (this._speaking) return;

    const span = this.blinkMaxIntervalMs - this.blinkMinIntervalMs;
    const delay = this.blinkMinIntervalMs + Math.random() * Math.max(0, span);
    this._blinkTimer = setTimeout(() => this._doBlink(), delay);
  }

  _doBlink() {
    if (this._speaking) return;
    this.setShape("blink");
    setTimeout(() => {
      if (!this._speaking) this.setShape(this.idleShape);
      this._scheduleNextBlink();
    }, this.blinkCloseMs);
  }

  /** Random blinks every 2–5s while not in speech sync mode. */
  startIdleBlinking() {
    this._clearBlinkSchedule();
    if (!this._speaking) this._scheduleNextBlink();
  }

  stopIdleBlinking() {
    this._clearBlinkSchedule();
  }

  /**
   * Drive visemes from audio.currentTime + timings (RAF). Pauses / seeks follow naturally.
   * @param {HTMLAudioElement} audio
   * @param {WordTiming[]} timings
   * @param {{ closeMs?: number }=} opts
   */
  startSpeechSync(audio, timings, opts = {}) {
    this.stopSpeechSync(false);
    this._speaking = true;
    this.stopIdleBlinking();
    this._audio = audio;
    this._timings = timings;

    const tick = () => {
      if (!this._speaking || !this._audio) return;
      const t = this._audio.currentTime;
      const shape = visemeAtTime(this._timings || [], t, {
        closeMs: opts.closeMs ?? 50,
        idleShape: this.idleShape,
      });
      if (shape !== this._currentShape) this.setShape(shape);

      this._raf = requestAnimationFrame(tick);
    };

    this._raf = requestAnimationFrame(tick);

    const onEnded = () => this.stopSpeechSync(true);
    audio.addEventListener("ended", onEnded);
    this._endedListener = () => audio.removeEventListener("ended", onEnded);
  }

  /**
   * @param {boolean} resetToIdle
   */
  stopSpeechSync(resetToIdle = true) {
    this._speaking = false;
    if (this._raf != null) {
      cancelAnimationFrame(this._raf);
      this._raf = null;
    }
    this._audio = null;
    this._timings = null;
    if (typeof this._endedListener === "function") {
      this._endedListener();
      this._endedListener = null;
    }
    if (resetToIdle) {
      this.setShape(this.idleShape);
      this.startIdleBlinking();
    }
  }

  destroy() {
    this.stopSpeechSync(false);
    this.stopIdleBlinking();
    this.container.innerHTML = "";
  }
}
