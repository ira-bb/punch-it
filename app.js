// PUNCH IT! — webcam kickboxing boss fights.
// Pose tracking via MediaPipe Tasks Vision; everything else is vanilla JS.

import {
  FilesetResolver,
  PoseLandmarker,
} from "https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.14";

// ---------------------------------------------------------------- constants

const MOVES = [
  { id: "left-punch",  label: "LEFT PUNCH",  say: "Left punch",  side: "left",  kind: "punch", emoji: "🥊" },
  { id: "right-punch", label: "RIGHT PUNCH", say: "Right punch", side: "right", kind: "punch", emoji: "🥊" },
  { id: "left-kick",   label: "LEFT KICK",   say: "Left kick",   side: "left",  kind: "kick",  emoji: "🦵" },
  { id: "right-kick",  label: "RIGHT KICK",  say: "Right kick",  side: "right", kind: "kick",  emoji: "🦵" },
];

const NUM_LEVELS = 12;
const LEVEL_NAMES = [
  "Warm-Up", "Rookie", "Scrapper", "Brawler", "Bruiser", "Slugger",
  "Contender", "Knockout Artist", "Title Shot", "Champion", "Legend", "FINAL BOSS",
];

function levelConfig(n) {
  // n is 1-based. Difficulty ramps: more HP, shorter reaction window.
  const cueWindow = Math.max(1.3, 3.4 - n * 0.18); // seconds to react
  const hp = 120 + n * 50;                          // ~12 hits at lvl1, ~45 at lvl12
  const hitsEstimate = hp / 13;
  const timeLimit = Math.round(hitsEstimate * (cueWindow + 0.7) * 1.45);
  return { n, name: LEVEL_NAMES[n - 1], hp, cueWindow, timeLimit };
}

// MediaPipe pose landmark indices
const LM = {
  leftShoulder: 11, rightShoulder: 12,
  leftElbow: 13, rightElbow: 14,
  leftWrist: 15, rightWrist: 16,
  leftHip: 23, rightHip: 24,
  leftKnee: 25, rightKnee: 26,
  leftAnkle: 27, rightAnkle: 28,
};

// Detection thresholds. Each strike uses a state machine: the limb must be in a
// "ready" pose, then cross BOTH a speed and a position threshold to fire, then
// return to ready before it can fire again. The `sensitivity` multiplier
// (set on the Practice screen) scales the thresholds so users can self-tune.
const BASE = {
  // Punches are detected from the front, where a straight punch barely moves in
  // 2D — so we key off wrist SPEED while the hand is raised, not arm extension.
  punchVel: 1.5,     // wrist speed, torso-lengths / sec, to count as a strike
  punchMaxY: 0.55,   // wrist must be above this (shoulder=0, hip≈1) — hands up
  kickVel: 1.7,      // ankle speed, torso-lengths / sec
  kickLift: -0.78,   // foot raised: (hip.y - ankle.y)/torso above this fires
  kickReadyLift: -1.05, // foot dropped below this re-arms the kick
};
const MOVE_COOLDOWN_MS = 350; // floor between any two detected strikes

let sensitivity = parseFloat(localStorage.getItem("punchit_sens") || "1.0");

const STORE_PROGRESS = "punchit_unlocked";
const STORE_PHOTO = "punchit_photo";

// ---------------------------------------------------------------- dom

const $ = (id) => document.getElementById(id);
const screens = {
  setup: $("screen-setup"),
  fight: $("screen-fight"),
  result: $("screen-result"),
  practice: $("screen-practice"),
};

function showScreen(name) {
  for (const [k, el] of Object.entries(screens)) el.classList.toggle("active", k === name);
}

// ---------------------------------------------------------------- audio

const audio = {
  ctx: null,
  ensure() {
    if (!this.ctx) this.ctx = new (window.AudioContext || window.webkitAudioContext)();
    if (this.ctx.state === "suspended") this.ctx.resume();
    return this.ctx;
  },
  thwack() {
    const ctx = this.ensure();
    const t = ctx.currentTime;
    // noise burst
    const len = 0.09 * ctx.sampleRate;
    const buf = ctx.createBuffer(1, len, ctx.sampleRate);
    const data = buf.getChannelData(0);
    for (let i = 0; i < len; i++) data[i] = (Math.random() * 2 - 1) * (1 - i / len);
    const noise = ctx.createBufferSource();
    noise.buffer = buf;
    const nGain = ctx.createGain();
    nGain.gain.setValueAtTime(0.5, t);
    nGain.gain.exponentialRampToValueAtTime(0.01, t + 0.09);
    noise.connect(nGain).connect(ctx.destination);
    noise.start(t);
    // low thump
    const osc = ctx.createOscillator();
    osc.type = "sine";
    osc.frequency.setValueAtTime(110, t);
    osc.frequency.exponentialRampToValueAtTime(45, t + 0.12);
    const oGain = ctx.createGain();
    oGain.gain.setValueAtTime(0.7, t);
    oGain.gain.exponentialRampToValueAtTime(0.01, t + 0.15);
    osc.connect(oGain).connect(ctx.destination);
    osc.start(t);
    osc.stop(t + 0.16);
  },
  bell() {
    const ctx = this.ensure();
    const t = ctx.currentTime;
    for (const [freq, delay] of [[880, 0], [880, 0.35]]) {
      const osc = ctx.createOscillator();
      osc.type = "triangle";
      osc.frequency.value = freq;
      const g = ctx.createGain();
      g.gain.setValueAtTime(0.4, t + delay);
      g.gain.exponentialRampToValueAtTime(0.01, t + delay + 0.5);
      osc.connect(g).connect(ctx.destination);
      osc.start(t + delay);
      osc.stop(t + delay + 0.5);
    }
  },
  miss() {
    const ctx = this.ensure();
    const t = ctx.currentTime;
    const osc = ctx.createOscillator();
    osc.type = "sawtooth";
    osc.frequency.setValueAtTime(220, t);
    osc.frequency.exponentialRampToValueAtTime(80, t + 0.25);
    const g = ctx.createGain();
    g.gain.setValueAtTime(0.15, t);
    g.gain.exponentialRampToValueAtTime(0.01, t + 0.25);
    osc.connect(g).connect(ctx.destination);
    osc.start(t);
    osc.stop(t + 0.26);
  },
};

function speak(text) {
  try {
    speechSynthesis.cancel();
    const u = new SpeechSynthesisUtterance(text);
    u.rate = 1.25;
    u.pitch = 1.1;
    speechSynthesis.speak(u);
  } catch { /* no TTS, no problem */ }
}

// ---------------------------------------------------------------- pose tracking

const pose = {
  landmarker: null,
  video: $("cam"),
  overlay: $("cam-overlay"),
  stream: null,
  running: false,
  smoothed: {},       // idx -> {x,y} exponential moving average
  history: { 15: [], 16: [], 27: [], 28: [] }, // recent {t,x,y} per tracked landmark
  limb: {             // per-limb state machine: "ready" can fire, "fired" must reset
    "left-punch": "ready", "right-punch": "ready",
    "left-kick": "ready", "right-kick": "ready",
  },
  prevWristSpeed: { left: 0, right: 0 }, // for punch peak detection
  lastMoveAt: 0,
  onMove: null,       // (moveId) => void
  onTrackState: null, // (ok, msg) => void
  onDebug: null,      // (signals) => void — drives the practice meters

  bind(videoEl, overlayEl) {
    this.video = videoEl;
    this.overlay = overlayEl;
  },

  async loadModel() {
    const vision = await FilesetResolver.forVisionTasks(
      "https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.14/wasm"
    );
    this.landmarker = await PoseLandmarker.createFromOptions(vision, {
      baseOptions: {
        modelAssetPath:
          "https://storage.googleapis.com/mediapipe-models/pose_landmarker/pose_landmarker_lite/float16/1/pose_landmarker_lite.task",
        delegate: "GPU",
      },
      runningMode: "VIDEO",
      numPoses: 1,
    });
  },

  async start() {
    if (!navigator.mediaDevices?.getUserMedia) {
      throw new Error("This browser has no camera API (are you on http://localhost, not file://?)");
    }
    if (!this.stream || !this.stream.active) {
      this.stream = await navigator.mediaDevices.getUserMedia({
        video: { width: { ideal: 640 }, height: { ideal: 480 }, facingMode: "user" },
        audio: false,
      });
    }
    this.video.srcObject = this.stream;
    this.video.muted = true;
    this.video.playsInline = true;

    // Wait for metadata, but never hang forever — fall back after 4s.
    if (this.video.readyState < 1) {
      await new Promise((res) => {
        let done = false;
        const finish = () => { if (!done) { done = true; res(); } };
        this.video.onloadedmetadata = finish;
        setTimeout(finish, 4000);
      });
    }
    // Some browsers won't auto-start a srcObject video — start it explicitly.
    try { await this.video.play(); } catch (e) { console.warn("video.play() rejected:", e); }

    this.overlay.width = this.video.videoWidth || 640;
    this.overlay.height = this.video.videoHeight || 480;
    this.smoothed = {};
    for (const k in this.history) this.history[k] = [];
    for (const k in this.limb) this.limb[k] = "ready";
    this.prevWristSpeed = { left: 0, right: 0 };
    this.lastMoveAt = 0;
    this.running = true;
    this.loop();
  },

  stop() {
    this.running = false;
    if (this.stream) {
      this.stream.getTracks().forEach((t) => t.stop());
      this.stream = null;
    }
    if (this.video) this.video.srcObject = null;
    for (const k in this.history) this.history[k] = [];
    this.smoothed = {};
  },

  loop() {
    if (!this.running) return;
    const ts = performance.now();
    if (this.landmarker && this.video.readyState >= 2) {
      const result = this.landmarker.detectForVideo(this.video, ts);
      const lm = result.landmarks?.[0];
      if (lm) {
        this.processLandmarks(this.smooth(lm), ts);
      } else {
        this.onTrackState?.(false, "🙈 can't see you — step into frame");
        this.onDebug?.(null);
        this.clearOverlay();
      }
    }
    requestAnimationFrame(() => this.loop());
  },

  // Light exponential smoothing to tame landmark jitter.
  smooth(lm) {
    const a = 0.5;
    const out = lm.map((p, i) => {
      const s = this.smoothed[i];
      const ns = s
        ? { x: s.x + a * (p.x - s.x), y: s.y + a * (p.y - s.y), visibility: p.visibility }
        : { x: p.x, y: p.y, visibility: p.visibility };
      this.smoothed[i] = ns;
      return ns;
    });
    return out;
  },

  processLandmarks(lm, t) {
    const mid = (a, b) => ({ x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 });
    const dist = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);

    const shoulderMid = mid(lm[LM.leftShoulder], lm[LM.rightShoulder]);
    const hipMid = mid(lm[LM.leftHip], lm[LM.rightHip]);
    const torso = Math.max(dist(shoulderMid, hipMid), 0.05);

    // record recent positions for the four "weapon" landmarks
    for (const idx of [15, 16, 27, 28]) {
      const h = this.history[idx];
      h.push({ t, x: lm[idx].x, y: lm[idx].y });
      while (h.length && t - h[0].t > 200) h.shift();
    }

    // peak speed over the recent window (torso-lengths / sec) — used for kicks.
    const speedOf = (idx) => {
      const h = this.history[idx];
      if (h.length < 2) return 0;
      let peak = 0;
      for (let i = 1; i < h.length; i++) {
        const dt = (h[i].t - h[i - 1].t) / 1000;
        if (dt > 0) peak = Math.max(peak, dist(h[i], h[i - 1]) / torso / dt);
      }
      return peak;
    };

    // speed over the last ~`ms` only — dips between strikes even during
    // continuous motion, so punches can be detected as velocity peaks.
    const recentSpeed = (idx, ms) => {
      const h = this.history[idx];
      if (h.length < 2) return 0;
      let i = h.length - 1;
      while (i > 0 && h[h.length - 1].t - h[i - 1].t <= ms) i--;
      const a = h[i], b = h[h.length - 1];
      const dt = (b.t - a.t) / 1000;
      return dt > 0 ? dist(a, b) / torso / dt : 0;
    };

    // track-quality feedback
    const feetVisible =
      (lm[LM.leftAnkle].visibility ?? 1) > 0.4 && (lm[LM.rightAnkle].visibility ?? 1) > 0.4;
    const handsVisible =
      (lm[LM.leftWrist].visibility ?? 1) > 0.4 && (lm[LM.rightWrist].visibility ?? 1) > 0.4;
    if (handsVisible && feetVisible) this.onTrackState?.(true, "✅ full body tracked");
    else if (handsVisible) this.onTrackState?.(false, "⚠️ step back — I can't see your feet");
    else this.onTrackState?.(false, "⚠️ move back so I can see your hands");

    // effective thresholds: higher sensitivity => lower bar to trigger
    const s = sensitivity;
    const punchVel = BASE.punchVel / s;
    const punchMaxY = BASE.punchMaxY + (s - 1) * 0.15; // easier => accept lower hands
    const kickVel = BASE.kickVel / s;
    const kickLift = BASE.kickLift - (s - 1) * 0.18;

    const cool = t - this.lastMoveAt < MOVE_COOLDOWN_MS;
    const signals = { torso, arms: {}, legs: {} };

    // ---- PUNCHES: detect the PEAK of each wrist-speed spike while the hand is
    // raised. Peak detection (fire as speed crests, re-arm as it dips) catches
    // discrete punches even during continuous movement — no need to hold still.
    for (const side of ["left", "right"]) {
      const id = `${side}-punch`;
      const wrist = lm[side === "left" ? LM.leftWrist : LM.rightWrist];
      const shoulder = lm[side === "left" ? LM.leftShoulder : LM.rightShoulder];
      const wristY = (wrist.y - shoulder.y) / torso; // 0 = shoulder height, ~1 = hip
      const v = recentSpeed(side === "left" ? LM.leftWrist : LM.rightWrist, 110);
      const prev = this.prevWristSpeed[side];
      const inZone = wristY < punchMaxY;             // hand raised, not hanging

      if (this.limb[id] === "fired" && v < punchVel * 0.55) this.limb[id] = "ready";
      let fired = false;
      // crest = previous frame was above threshold and speed is now dropping
      if (this.limb[id] === "ready" && inZone && !cool && prev > punchVel && v <= prev) {
        this.limb[id] = "fired";
        this.lastMoveAt = t;
        fired = true;
        this.onMove?.(id);
      }
      this.prevWristSpeed[side] = v;
      signals.arms[side] = { vel: Math.max(v, prev), velMax: punchVel, wristY, inZone, fired };
    }

    // ---- KICKS: per leg, foot lift + speed, with a ready/fired latch
    for (const side of ["left", "right"]) {
      const id = `${side}-kick`;
      const ankle = lm[side === "left" ? LM.leftAnkle : LM.rightAnkle];
      const hip = lm[side === "left" ? LM.leftHip : LM.rightHip];
      const lift = (hip.y - ankle.y) / torso; // rest ~ -1.3, rises toward 0 when kicking
      const vel = speedOf(side === "left" ? LM.leftAnkle : LM.rightAnkle);
      const fire = lift > kickLift && vel > kickVel && feetVisible;

      if (this.limb[id] === "fired" && lift < BASE.kickReadyLift) this.limb[id] = "ready";
      let fired = false;
      if (fire && this.limb[id] === "ready" && !cool) {
        this.limb[id] = "fired";
        this.lastMoveAt = t;
        fired = true;
        this.onMove?.(id);
      }
      signals.legs[side] = { vel, lift, velMax: kickVel, liftMax: kickLift, fired };
    }

    this.onDebug?.(signals);
    this.drawOverlay(lm);
  },

  drawOverlay(lm) {
    if (!this.overlay) return;
    const ctx = this.overlay.getContext("2d");
    ctx.clearRect(0, 0, this.overlay.width, this.overlay.height);
    const bones = [
      [11, 13], [13, 15], [12, 14], [14, 16], // arms
      [11, 12], [23, 24], [11, 23], [12, 24], // torso
      [23, 25], [25, 27], [24, 26], [26, 28], // legs
    ];
    ctx.strokeStyle = "rgba(61,184,255,0.7)";
    ctx.lineWidth = 3;
    for (const [a, b] of bones) {
      ctx.beginPath();
      ctx.moveTo(lm[a].x * this.overlay.width, lm[a].y * this.overlay.height);
      ctx.lineTo(lm[b].x * this.overlay.width, lm[b].y * this.overlay.height);
      ctx.stroke();
    }
    ctx.fillStyle = "#3dff8a";
    for (const idx of [15, 16, 27, 28]) {
      const p = lm[idx];
      ctx.beginPath();
      ctx.arc(p.x * this.overlay.width, p.y * this.overlay.height, 7, 0, Math.PI * 2);
      ctx.fill();
    }
  },

  clearOverlay() {
    if (!this.overlay) return;
    const ctx = this.overlay.getContext("2d");
    ctx.clearRect(0, 0, this.overlay.width, this.overlay.height);
  },
};

// keyboard fallback (also handy for testing without flailing at your desk)
const KEYMAP = { a: "left-punch", s: "right-punch", z: "left-kick", x: "right-kick" };
document.addEventListener("keydown", (e) => {
  const move = KEYMAP[e.key.toLowerCase()];
  if (move && screens.fight.classList.contains("active")) game.handleMove(move);
});

// ---------------------------------------------------------------- game state

const game = {
  level: null,
  hp: 0,
  hits: 0,
  misses: 0,
  streak: 0,
  bestStreak: 0,
  activeMove: null,    // the move the current bird requires
  birdInFlight: false,
  endsAt: 0,
  tickTimer: null,
  countdownTimer: null,
  flightTimer: null,
  over: false,
  paused: true,        // true during the setup countdown
  stickerThresholds: [0.75, 0.5, 0.25],

  async start(levelNum) {
    this.level = levelConfig(levelNum);
    this.hp = this.level.hp;
    this.hits = this.misses = this.streak = this.bestStreak = 0;
    this.activeMove = null;
    this.birdInFlight = false;
    this.over = false;
    this.paused = true;
    this.stickerThresholds = [0.75, 0.5, 0.25];

    $("hud-level").textContent = `Lv ${this.level.n} — ${this.level.name}`;
    $("hud-score").textContent = "0 hits";
    $("hud-combo").textContent = "";
    $("hud-timer").textContent = "–:–";
    $("hp-fill").style.width = "100%";
    $("stickers").innerHTML = "";
    $("boss-damage").style.opacity = 0;
    const bird = $("boss-wrap");
    bird.className = "boss-bird";
    bird.style.cssText = "";
    $("boss-img").style.filter = "";
    setCue("GET IN FRAME 🧍", "");

    showScreen("fight");
    $("track-status").textContent = "📡 starting camera…";

    pose.bind($("cam"), $("cam-overlay"));
    pose.onMove = (moveId) => game.handleMove(moveId);
    pose.onTrackState = (ok, msg) => {
      const el = $("track-status");
      el.textContent = msg;
      el.className = `track-status ${ok ? "ok" : "warn"}`;
    };
    pose.onDebug = null; // no meters during a real fight
    try {
      await pose.start();
    } catch (err) {
      $("track-status").textContent = `🚫 camera failed: ${err.name || ""} ${err.message || err}. Keyboard mode (A/S/Z/X).`;
      console.error("Camera unavailable:", err);
    }

    this.runCountdown(10);
  },

  // 10-second window to get your whole body in frame before the round starts.
  runCountdown(secs) {
    let n = secs;
    const el = document.createElement("div");
    el.id = "countdown";
    el.className = "countdown";
    $("flight-area").appendChild(el);
    $("btn-ready").hidden = false;
    $("btn-ready").onclick = () => this.endCountdown();
    speak("Get in frame. Make sure I can see your whole body.");

    const render = () => {
      el.textContent = n;
      el.classList.remove("countdown");
      void el.offsetWidth;
      el.classList.add("countdown");
    };
    render();
    this.countdownTimer = setInterval(() => {
      n--;
      if (n <= 0) { this.endCountdown(); return; }
      render();
      if (n <= 3) speak(String(n));
    }, 1000);
  },

  endCountdown() {
    if (!this.paused || this.over) return;
    clearInterval(this.countdownTimer);
    this.paused = false;
    $("btn-ready").hidden = true;
    document.getElementById("countdown")?.remove();
    this.beginRound();
  },

  beginRound() {
    audio.bell();
    speak(`Level ${this.level.n}. ${this.level.name}. Fight!`);
    this.endsAt = performance.now() + this.level.timeLimit * 1000;
    this.tickTimer = setInterval(() => this.tick(), 100);
    this.launchBird();
  },

  tick() {
    if (this.over || this.paused) return;
    const left = Math.max(0, this.endsAt - performance.now());
    const s = Math.ceil(left / 1000);
    $("hud-timer").textContent = `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
    $("hud-timer").classList.toggle("low", s <= 10);
    if (left <= 0) this.end(false);
  },

  // send the boss flying across the hill; player must hit it before it exits
  launchBird() {
    if (this.over) return;
    const move = MOVES[Math.floor(Math.random() * MOVES.length)];
    this.activeMove = move;
    this.birdInFlight = true;

    const bird = $("boss-wrap");
    const dir = Math.random() < 0.5 ? "fly-lr" : "fly-rl";
    bird.className = "boss-bird";
    bird.style.left = "";
    bird.style.bottom = "";
    bird.style.opacity = "1";
    void bird.offsetWidth; // restart the flight animation
    bird.style.setProperty("--dur", `${this.level.cueWindow.toFixed(2)}s`);
    bird.classList.add(dir);
    bird.onanimationend = (e) => {
      // the wing-flap also ends here via bubbling — only react to the flight
      if (e.animationName.startsWith("fly") && this.birdInFlight) this.birdEscaped();
    };

    setCue(`${move.emoji} ${move.label}!`, move.side === "left" ? "cue-left" : "cue-right");
    speak(move.say);
  },

  handleMove(moveId) {
    if (this.over || this.paused || !this.birdInFlight) return;
    if (moveId === this.activeMove.id) this.registerHit();
    else flashCue("flash-bad"); // wrong strike — bird keeps flying
  },

  registerHit() {
    const move = this.activeMove;
    this.birdInFlight = false;
    this.hits++;
    this.streak++;
    this.bestStreak = Math.max(this.bestStreak, this.streak);
    const damage = 10 + Math.min(10, this.streak); // combos hit harder
    this.hp = Math.max(0, this.hp - damage);

    audio.thwack();
    flashCue("flash-good");
    setCue("💥 HIT!", "flash-good");
    spawnHitFx(move, damage);

    // freeze the bird mid-flight where it currently is, then react
    const bird = $("boss-wrap");
    const fa = $("flight-area").getBoundingClientRect();
    const br = bird.getBoundingClientRect();
    bird.classList.remove("fly-lr", "fly-rl");
    bird.style.left = `${((br.left - fa.left) / fa.width) * 100}%`;
    bird.style.bottom = `${((fa.bottom - br.bottom) / fa.height) * 100}%`;

    $("hud-score").textContent = `${this.hits} hits`;
    $("hud-combo").textContent = this.streak >= 3 ? `🔥 ${this.streak}x COMBO` : "";
    const frac = this.hp / this.level.hp;
    $("hp-fill").style.width = `${frac * 100}%`;
    $("boss-damage").style.opacity = (1 - frac) * 0.9;
    $("boss-img").style.filter = `grayscale(${(1 - frac) * 0.7}) brightness(${1 - (1 - frac) * 0.2})`;
    while (this.stickerThresholds.length && frac <= this.stickerThresholds[0]) {
      this.stickerThresholds.shift();
      addSticker();
    }

    if (this.hp <= 0) { this.end(true); return; }
    bird.classList.add("hit");
    setTimeout(() => bird.classList.add("poof"), 250);
    this.flightTimer = setTimeout(() => this.launchBird(), 850);
  },

  birdEscaped() {
    this.birdInFlight = false;
    this.streak = 0;
    this.misses++;
    $("hud-combo").textContent = "";
    audio.miss();
    setCue("💨 IT GOT AWAY!", "flash-bad");
    this.flightTimer = setTimeout(() => this.launchBird(), 550);
  },

  end(won) {
    this.over = true;
    clearInterval(this.tickTimer);
    clearInterval(this.countdownTimer);
    clearTimeout(this.flightTimer);
    this.birdInFlight = false;
    pose.stop();

    if (won) {
      const bird = $("boss-wrap");
      bird.classList.remove("fly-lr", "fly-rl", "hit", "poof");
      bird.classList.add("ko");
      audio.bell();
      speak("Knockout! You win!");
      unlockLevel(this.level.n + 1);
      setTimeout(() => this.showResult(true), 1300);
    } else {
      speak("Time's up. Rematch?");
      this.showResult(false);
    }
  },

  showResult(won) {
    const total = this.hits + this.misses;
    const accuracy = total ? Math.round((100 * this.hits) / total) : 0;
    const calories = Math.round(this.hits * 0.45); // rough: ~0.45 kcal per strike

    $("result-title").textContent = won ? "K.O.! 🏆" : "SAVED BY THE BELL";
    $("result-boss").innerHTML = `<img src="${$("boss-img").src}" alt="boss" />`;
    $("result-boss").classList.toggle("beaten", won);
    $("result-stats").innerHTML = `
      Strikes landed: <b>${this.hits}</b><br />
      Accuracy: <b>${accuracy}%</b><br />
      Best combo: <b>${this.bestStreak}x</b><br />
      Est. burn: <b>~${calories} kcal</b>
    `;
    const hasNext = won && this.level.n < NUM_LEVELS;
    $("btn-next").style.display = hasNext ? "" : "none";
    if (won && this.level.n === NUM_LEVELS) $("result-title").textContent = "🏆 GRAND CHAMPION!";
    showScreen("result");
    if (won) confetti();
  },
};

// ---------------------------------------------------------------- fx helpers

function setCue(text, cls) {
  const el = $("cue-banner");
  el.textContent = text;
  el.className = `cue-banner ${cls}`;
}

function flashCue(cls) {
  const el = $("cue-banner");
  el.classList.remove("flash-good", "flash-bad");
  void el.offsetWidth; // restart animation
  el.classList.add(cls);
}

function spawnHitFx(move, damage) {
  const wrap = $("boss-wrap");
  wrap.classList.remove("hit");
  void wrap.offsetWidth;
  wrap.classList.add("hit");

  const arena = wrap.parentElement;
  const rect = wrap.getBoundingClientRect();
  const arenaRect = arena.getBoundingClientRect();
  const x = rect.left - arenaRect.left + rect.width * (0.2 + Math.random() * 0.6);
  const y = rect.top - arenaRect.top + rect.height * (0.2 + Math.random() * 0.6);

  for (const [text, cls, dx] of [["💥", "", -20], [`-${damage}`, "dmg", 30]]) {
    const fx = document.createElement("div");
    fx.className = `fx ${cls}`;
    fx.textContent = text;
    fx.style.left = `${x + dx}px`;
    fx.style.top = `${y}px`;
    arena.appendChild(fx);
    setTimeout(() => fx.remove(), 750);
  }
}

function addSticker() {
  const s = document.createElement("span");
  s.textContent = ["🩹", "💢", "😵", "🤕"][Math.floor(Math.random() * 4)];
  s.style.left = `${15 + Math.random() * 60}%`;
  s.style.top = `${15 + Math.random() * 60}%`;
  s.style.setProperty("--rot", `${Math.round(Math.random() * 60 - 30)}deg`);
  $("stickers").appendChild(s);
}

function confetti() {
  for (let i = 0; i < 36; i++) {
    const c = document.createElement("div");
    c.className = "confetti";
    c.textContent = ["🎉", "✨", "🥊", "🏆", "💪"][i % 5];
    c.style.left = `${Math.random() * 100}vw`;
    c.style.animationDuration = `${2 + Math.random() * 2.5}s`;
    c.style.animationDelay = `${Math.random() * 0.8}s`;
    document.body.appendChild(c);
    setTimeout(() => c.remove(), 5500);
  }
}

// ---------------------------------------------------------------- setup screen

let selectedLevel = 1;

function unlockedLevel() {
  return Math.min(NUM_LEVELS, parseInt(localStorage.getItem(STORE_PROGRESS) || "1", 10));
}

function unlockLevel(n) {
  if (n > unlockedLevel() && n <= NUM_LEVELS) {
    localStorage.setItem(STORE_PROGRESS, String(n));
  }
  renderLevelGrid();
}

function renderLevelGrid() {
  const unlocked = unlockedLevel();
  selectedLevel = Math.min(selectedLevel, unlocked);
  const grid = $("level-grid");
  grid.innerHTML = "";
  for (let i = 1; i <= NUM_LEVELS; i++) {
    const btn = document.createElement("button");
    btn.className = "level-btn" + (i === selectedLevel ? " selected" : "");
    btn.disabled = i > unlocked;
    btn.innerHTML = i > unlocked ? `${i}<span class="lock">🔒</span>` : `${i}`;
    btn.title = LEVEL_NAMES[i - 1];
    btn.addEventListener("click", () => {
      selectedLevel = i;
      renderLevelGrid();
    });
    grid.appendChild(btn);
  }
}

function setPhoto(dataUrl) {
  $("photo-preview").src = dataUrl;
  $("photo-preview").hidden = false;
  $("boss-img").src = dataUrl;
  $("btn-start").disabled = false;
  $("btn-start").textContent = "FIGHT! 🥊";
}

// Some browsers/setups don't reliably forward a click from a <label> to a
// nested hidden <input>, so trigger it explicitly too.
$("upload-zone").addEventListener("click", (e) => {
  if (e.target.id !== "photo-input") {
    e.preventDefault();
    $("photo-input").click();
  }
});

function applyPhoto(rawDataUrl) {
  // Try to downscale so it fits in localStorage; if anything fails, just use
  // the original image so the user can always play.
  const img = new Image();
  img.onload = () => {
    let dataUrl = rawDataUrl;
    try {
      const canvas = document.createElement("canvas");
      const scale = Math.min(1, 600 / Math.max(img.width, img.height));
      canvas.width = Math.round(img.width * scale);
      canvas.height = Math.round(img.height * scale);
      canvas.getContext("2d").drawImage(img, 0, 0, canvas.width, canvas.height);
      dataUrl = canvas.toDataURL("image/jpeg", 0.85);
    } catch (err) {
      console.warn("Downscale failed, using original image:", err);
    }
    try { localStorage.setItem(STORE_PHOTO, dataUrl); } catch { /* too big to persist — fine */ }
    setPhoto(dataUrl);
  };
  img.onerror = () => {
    // Couldn't decode (e.g. HEIC) — fall back to using the raw data directly.
    console.warn("Image failed to decode; using raw data.");
    setPhoto(rawDataUrl);
  };
  img.src = rawDataUrl;
}

$("photo-input").addEventListener("change", (e) => {
  const file = e.target.files?.[0];
  if (!file) return;
  if (!file.type.startsWith("image/")) {
    $("model-status").textContent = `⚠️ That's not an image (${file.type || "unknown type"}). Try a JPG or PNG.`;
    return;
  }
  const reader = new FileReader();
  reader.onload = () => applyPhoto(reader.result);
  reader.onerror = () => {
    $("model-status").textContent = "⚠️ Couldn't read that file. Try another image.";
  };
  reader.readAsDataURL(file);
});

$("btn-start").addEventListener("click", () => {
  audio.ensure(); // unlock audio inside the user gesture
  game.start(selectedLevel);
});

$("btn-quit").addEventListener("click", () => {
  game.over = true;
  clearInterval(game.tickTimer);
  clearInterval(game.countdownTimer);
  clearTimeout(game.flightTimer);
  document.getElementById("countdown")?.remove();
  $("btn-ready").hidden = true;
  pose.stop();
  speechSynthesis.cancel();
  showScreen("setup");
});

$("btn-retry").addEventListener("click", () => game.start(game.level.n));
$("btn-next").addEventListener("click", () => game.start(Math.min(NUM_LEVELS, game.level.n + 1)));
$("btn-menu").addEventListener("click", () => showScreen("setup"));

// ---------------------------------------------------------------- practice / calibrate

const practice = {
  counts: { "left-punch": 0, "right-punch": 0, "left-kick": 0, "right-kick": 0 },

  buildMeters() {
    const wrap = $("practice-meters");
    wrap.innerHTML = "";
    for (const m of MOVES) {
      const speedId = `m-${m.id}-speed`;
      const posId = `m-${m.id}-pos`;
      const posLabel = m.kind === "punch" ? "Hands up ✋" : "Foot height";
      wrap.insertAdjacentHTML("beforeend", `
        <div class="meter" id="meter-${m.id}">
          <div class="meter-label"><span>${m.emoji} ${m.label}</span><span class="state" id="state-${m.id}"></span></div>
          <div class="meter-bar"><div class="fill" id="${speedId}"></div><div class="thresh" id="th-${m.id}-speed"></div></div>
          <div style="font-size:0.7rem;color:var(--muted);margin:3px 0">speed</div>
          <div class="meter-bar"><div class="fill" id="${posId}"></div><div class="thresh" id="th-${m.id}-pos"></div></div>
          <div style="font-size:0.7rem;color:var(--muted);margin-top:3px">${posLabel}</div>
        </div>
      `);
    }
  },

  // map a value to 0..100% of a bar whose threshold sits at `threshFrac`
  bar(value, lo, hi) {
    return Math.max(0, Math.min(100, ((value - lo) / (hi - lo)) * 100));
  },

  renderDebug(sig) {
    if (!sig) return;
    for (const side of ["left", "right"]) {
      // punch: speed bar + a "hands up" indicator
      const a = sig.arms[side];
      const pid = `${side}-punch`;
      $(`m-${pid}-speed`).style.width = `${this.bar(a.vel, 0, a.velMax * 1.6)}%`;
      $(`th-${pid}-speed`).style.left = `${this.bar(a.velMax, 0, a.velMax * 1.6)}%`;
      $(`m-${pid}-pos`).style.width = `${a.inZone ? 100 : 15}%`;
      $(`th-${pid}-pos`).style.left = "50%";
      $(`state-${pid}`).textContent = a.inZone ? "ready ✋" : "raise hand";

      // kick
      const l = sig.legs[side];
      const kid = `${side}-kick`;
      $(`m-${kid}-speed`).style.width = `${this.bar(l.vel, 0, l.velMax * 1.6)}%`;
      $(`th-${kid}-speed`).style.left = `${this.bar(l.velMax, 0, l.velMax * 1.6)}%`;
      // lift ranges roughly -1.4 (foot down) to +0.1 (high kick)
      $(`m-${kid}-pos`).style.width = `${this.bar(l.lift, -1.4, 0.1)}%`;
      $(`th-${kid}-pos`).style.left = `${this.bar(l.liftMax, -1.4, 0.1)}%`;
    }
  },

  onMove(moveId) {
    this.counts[moveId]++;
    const meter = $(`meter-${moveId}`);
    meter.classList.add("fired");
    setTimeout(() => meter.classList.remove("fired"), 350);
    const flash = $("practice-flash");
    const m = MOVES.find((x) => x.id === moveId);
    flash.textContent = `${m.emoji} ${m.label}!`;
    flash.classList.remove("show");
    void flash.offsetWidth;
    flash.classList.add("show");
    audio.thwack();
    $("practice-counts").textContent =
      `🥊 L ${this.counts["left-punch"]} · R ${this.counts["right-punch"]}   🦵 L ${this.counts["left-kick"]} · R ${this.counts["right-kick"]}`;
  },

  async start() {
    this.counts = { "left-punch": 0, "right-punch": 0, "left-kick": 0, "right-kick": 0 };
    this.buildMeters();
    $("practice-counts").textContent = "Throw some strikes!";
    showScreen("practice");
    $("practice-track").textContent = "📡 starting camera…";
    $("sensitivity").value = sensitivity;

    pose.bind($("cam2"), $("cam2-overlay"));
    pose.onMove = (id) => this.onMove(id);
    pose.onDebug = (sig) => this.renderDebug(sig);
    pose.onTrackState = (ok, msg) => {
      const el = $("practice-track");
      el.textContent = msg;
      el.className = `track-status ${ok ? "ok" : "warn"}`;
    };
    audio.ensure();
    try {
      await pose.start();
    } catch (err) {
      $("practice-track").textContent = `🚫 camera failed: ${err.name || ""} ${err.message || err}. Use keys A/S/Z/X.`;
      console.error("Camera unavailable:", err);
    }
  },

  stop() {
    pose.stop();
    pose.onDebug = null;
  },
};

$("btn-practice").addEventListener("click", () => practice.start());
$("btn-practice-done").addEventListener("click", () => {
  practice.stop();
  showScreen("setup");
});
$("sensitivity").addEventListener("input", (e) => {
  sensitivity = parseFloat(e.target.value);
  localStorage.setItem("punchit_sens", String(sensitivity));
});
// let the keyboard fallback drive practice too
document.addEventListener("keydown", (e) => {
  const move = KEYMAP[e.key.toLowerCase()];
  if (move && screens.practice.classList.contains("active")) practice.onMove(move);
});

// ---------------------------------------------------------------- boot

renderLevelGrid();
const savedPhoto = localStorage.getItem(STORE_PHOTO);
if (savedPhoto) setPhoto(savedPhoto);

pose
  .loadModel()
  .then(() => ($("model-status").textContent = "✅ AI pose model ready"))
  .catch((err) => {
    $("model-status").textContent = "⚠️ Pose model failed to load — keyboard mode only (A/S/Z/X)";
    console.error(err);
  });
