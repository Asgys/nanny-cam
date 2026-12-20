'use strict';
/* Nanny Cam – PWA chůvička přes WebRTC (PeerJS).
   Mobil u dítěte = "kamera" (vysílá), mobil u rodiče = "rodič" (přijímá). */

const APP_VERSION = '1.1.0';
const PEER_PREFIX = 'nannycam-v1-';
const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // bez 0/O/1/I
const LEVEL_INTERVAL_MS = 200;

const $ = (s) => document.querySelector(s);
const now = () => Date.now();

const LS = {
  get(k, d) { try { const v = localStorage.getItem('nc.' + k); return v === null ? d : JSON.parse(v); } catch { return d; } },
  set(k, v) { try { localStorage.setItem('nc.' + k, JSON.stringify(v)); } catch {} },
  del(k) { try { localStorage.removeItem('nc.' + k); } catch {} }
};

/* ---------- pomocné funkce ---------- */
function newCode() {
  const a = crypto.getRandomValues(new Uint8Array(12));
  let s = '';
  a.forEach((b, i) => { s += ALPHABET[b % 32]; if (i === 3 || i === 7) s += '-'; });
  return s;
}
function normalizeCode(input) {
  const raw = String(input || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
  if (raw.length !== 12 || [...raw].some((c) => !ALPHABET.includes(c))) return null;
  return raw.slice(0, 4) + '-' + raw.slice(4, 8) + '-' + raw.slice(8);
}
const peerIdFor = (code) => PEER_PREFIX + code.replace(/-/g, '').toLowerCase();
const watchUrl = (code) => location.origin + location.pathname + '#watch=' + code;

function iceConfig() {
  const c = LS.get('turn', null);
  const peerjsTurn = { urls: ['turn:eu-0.turn.peerjs.com:3478', 'turn:us-0.turn.peerjs.com:3478'], username: 'peerjs', credential: 'peerjsp' };
  if (c && c.urls) {
    return { iceServers: [
      { urls: 'stun:stun.l.google.com:19302' },
      { urls: c.urls.split(/[\s,]+/).filter(Boolean), username: c.user || undefined, credential: c.pass || undefined },
      peerjsTurn
    ] };
  }
  const cfg = window.NANNYCAM_CONFIG || {};
  if (cfg.iceServers) return { iceServers: cfg.iceServers };
  return undefined; // výchozí PeerJS
}
function peerOptions() {
  const cfg = window.NANNYCAM_CONFIG || {};
  const o = { debug: 1 };
  const ice = iceConfig();
  if (ice) o.config = ice;
  if (cfg.peerServer) Object.assign(o, cfg.peerServer);
  return o;
}

let toastT;
function toast(msg, ms = 2600) {
  const t = $('#toast');
  t.textContent = msg;
  t.classList.remove('hidden');
  clearTimeout(toastT);
  toastT = setTimeout(() => t.classList.add('hidden'), ms);
}
function setPill(el, text, kind) {
  el.textContent = text;
  el.dataset.kind = kind || '';
}
function show(id) {
  document.querySelectorAll('.screen').forEach((s) => s.classList.toggle('active', s.id === id));
  document.querySelector('meta[name=theme-color]').content = id === 'parent' ? '#121820' : '#EEF2F6';
  window.scrollTo(0, 0);
}
// stav hluku slovem: Ticho / Zvuky / Hluk
function soundState(v, thr) {
  if (v >= thr) return ['loud', 'Hluk'];
  if (v >= thr * 0.6) return ['mid', 'Zvuky'];
  return ['quiet', 'Ticho'];
}
function paintSound(wordEl, fillEl, v, thr) {
  const [st, word] = soundState(v, thr);
  fillEl.style.width = v + '%';
  if (wordEl.textContent !== word) wordEl.textContent = word;
  wordEl.parentElement.dataset.state = st;
}

/* ---------- držení displeje ---------- */
const Wake = {
  lock: null, want: false,
  async on() {
    this.want = true;
    try {
      if ('wakeLock' in navigator && !this.lock) {
        this.lock = await navigator.wakeLock.request('screen');
        this.lock.addEventListener('release', () => { this.lock = null; });
      }
    } catch (e) { console.warn('wakeLock', e); }
  },
  async off() {
    this.want = false;
    try { await this.lock?.release(); } catch {}
    this.lock = null;
  }
};
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible' && Wake.want && !Wake.lock) Wake.on();
});

/* ---------- měřič hlasitosti ---------- */
let audioCtx = null;
function getAudioCtx() {
  if (!audioCtx) audioCtx = new (window.AudioContext || window.webkitAudioContext)();
  if (audioCtx.state === 'suspended') audioCtx.resume().catch(() => {});
  return audioCtx;
}
function makeLevelMeter(stream) {
  const ctx = getAudioCtx();
  const src = ctx.createMediaStreamSource(stream);
  const an = ctx.createAnalyser();
  an.fftSize = 2048;
  const sink = ctx.createGain();
  sink.gain.value = 0;
  src.connect(an); an.connect(sink); sink.connect(ctx.destination);
  const buf = new Float32Array(an.fftSize);
  return {
    read() {
      an.getFloatTimeDomainData(buf);
      let s = 0;
      for (let i = 0; i < buf.length; i++) s += buf[i] * buf[i];
      const db = 20 * Math.log10(Math.sqrt(s / buf.length) + 1e-8);
      // -70 dBFS (ticho) … -10 dBFS (křik) → 0 … 100
      return Math.max(0, Math.min(100, Math.round(((db + 70) / 60) * 100)));
    },
    close() { try { src.disconnect(); an.disconnect(); sink.disconnect(); } catch {} }
  };
}

/* =====================================================================
   KAMERA (mobil u dítěte)
   ===================================================================== */
const Cam = {
  stopped: true, stream: null, peer: null, parents: new Map(), code: null,
  meter: null, lvlTimer: null, retryT: null, nightT: null,
  facing: LS.get('facing', 'environment'),
  quality: LS.get('quality', 'mid'),

  constraints() {
    const q = { low: [640, 360, 15], mid: [1280, 720, 24], high: [1920, 1080, 30] }[this.quality] || [1280, 720, 24];
    return {
      video: { facingMode: this.facing, width: { ideal: q[0] }, height: { ideal: q[1] }, frameRate: { ideal: q[2], max: q[2] } },
      audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: true }
    };
  },

  async start() {
    this.stopped = false;
    this.code = LS.get('camCode', null) || newCode();
    LS.set('camCode', this.code);
    show('camera');
    $('#camName').value = LS.get('camName', '');
    $('#selQuality').value = this.quality;
    this.renderPairing();
    this.updateViewers();
    setPill($('#camStatus'), 'Spouštím kameru…', 'warn');
    getAudioCtx();
    try {
      await this.getMedia();
    } catch (e) {
      console.error(e);
      setPill($('#camStatus'), 'Bez přístupu ke kameře', 'bad');
      toast('Nepovolil jsi kameru/mikrofon. Povol je v nastavení prohlížeče a zkus to znovu.', 6000);
      return;
    }
    Wake.on();
    this.connectPeer();
    clearInterval(this.lvlTimer);
    this.lvlTimer = setInterval(() => this.tickLevel(), 50);
  },

  async getMedia() {
    const old = this.stream;
    const stream = await navigator.mediaDevices.getUserMedia(this.constraints());
    this.stream = stream;
    if (old && old !== stream) old.getTracks().forEach((t) => t.stop());
    const v = $('#camPreview');
    v.srcObject = stream;
    v.play().catch(() => {});
    v.parentElement.classList.toggle('mirror', this.facing === 'user');
    this.meter?.close();
    this.meter = makeLevelMeter(stream);
    stream.getTracks().forEach((t) => {
      t.onended = () => { if (!this.stopped) setPill($('#camStatus'), 'Kamera přerušena – vrať se do appky', 'bad'); };
    });
    this.parents.forEach((p) => this.applyTracks(p));
  },

  connectPeer() {
    clearTimeout(this.retryT);
    try { this.peer?.destroy(); } catch {}
    const peer = new Peer(peerIdFor(this.code), peerOptions());
    this.peer = peer;
    setPill($('#camStatus'), 'Připojuji…', 'warn');
    peer.on('open', () => {
      if (peer !== this.peer) return;
      this.updateStatus();
    });
    peer.on('connection', (conn) => { if (peer === this.peer) this.onParent(conn); });
    peer.on('call', (c) => c.close());
    peer.on('disconnected', () => {
      if (peer !== this.peer || this.stopped) return;
      setPill($('#camStatus'), 'Výpadek sítě, obnovuji…', 'warn');
      this.scheduleRetry(2000);
    });
    peer.on('error', (e) => {
      console.warn('cam peer error', e.type, e);
      if (peer !== this.peer || this.stopped) return;
      if (e.type === 'peer-unavailable') return;
      if (e.type === 'unavailable-id') {
        setPill($('#camStatus'), 'Kód se uvolňuje, chvilku…', 'warn');
        this.scheduleRetry(5000);
      } else if (e.type === 'browser-incompatible') {
        setPill($('#camStatus'), 'Prohlížeč nepodporuje WebRTC', 'bad');
      } else {
        setPill($('#camStatus'), 'Výpadek sítě, obnovuji…', 'warn');
        this.scheduleRetry(4000);
      }
    });
  },

  scheduleRetry(ms) {
    clearTimeout(this.retryT);
    this.retryT = setTimeout(() => {
      if (this.stopped) return;
      const p = this.peer;
      if (!p || p.destroyed) this.connectPeer();
      else if (p.disconnected) { try { p.reconnect(); } catch { this.connectPeer(); } }
      // když ani reconnect neprojde, peer vyhodí error → další pokus
      this.retryT = setTimeout(() => { if (!this.stopped && (this.peer?.disconnected || this.peer?.destroyed)) this.scheduleRetry(0); }, 8000);
    }, ms);
  },

  onParent(conn) {
    const p = { id: conn.peer, conn, call: null, videoOn: true };
    conn.on('open', () => {
      const prev = this.parents.get(p.id);
      if (prev && prev !== p) { try { prev.call?.close(); } catch {} }
      this.parents.set(p.id, p);
      this.sendHello(p);
      this.callParent(p);
      this.updateViewers();
    });
    conn.on('data', (d) => {
      if (!d || typeof d !== 'object') return;
      if (d.t === 'video') { p.videoOn = !!d.on; this.applyTracks(p); }
      if (d.t === 'recall') this.callParent(p);
    });
    const drop = () => {
      if (this.parents.get(p.id) !== p) return;
      try { p.call?.close(); } catch {}
      this.parents.delete(p.id);
      this.updateViewers();
    };
    conn.on('close', drop);
    conn.on('error', drop);
  },

  sendHello(p) {
    try { p.conn.send({ t: 'hello', name: LS.get('camName', ''), v: APP_VERSION }); } catch {}
  },

  callParent(p) {
    if (!this.stream || !this.peer) return;
    try { p.call?.close(); } catch {}
    const call = this.peer.call(p.id, this.stream);
    if (!call) return;
    p.call = call;
    call.on('close', () => { if (p.call === call) p.call = null; });
    call.on('error', () => {});
    this.applyTracks(p);
    setTimeout(() => this.applyTracks(p), 1500);
  },

  applyTracks(p) {
    const pc = p.call?.peerConnection;
    if (!pc || !this.stream) return;
    const a = this.stream.getAudioTracks()[0] || null;
    const v = this.stream.getVideoTracks()[0] || null;
    pc.getTransceivers().forEach((tr) => {
      const kind = tr.receiver?.track?.kind;
      const want = kind === 'audio' ? a : kind === 'video' ? (p.videoOn ? v : null) : undefined;
      if (kind === 'video') this.limitBitrate(tr.sender);
      if (want === undefined || tr.sender.track === want) return;
      tr.sender.replaceTrack(want).catch((e) => console.warn('replaceTrack', e));
    });
  },

  // strop datového toku videa (šetří mobilní data)
  limitBitrate(sender) {
    const max = { low: 250000, mid: 800000, high: 2000000 }[this.quality] || 800000;
    try {
      const prm = sender.getParameters();
      if (!prm.encodings || !prm.encodings.length) return; // ještě nevyjednáno
      if (prm.encodings[0].maxBitrate === max) return;
      prm.encodings[0].maxBitrate = max;
      sender.setParameters(prm).catch(() => {});
    } catch {}
  },

  // měří se každých 50 ms, rodičům se posílá špička za posledních 200 ms
  tickLevel() {
    if (!this.meter) return;
    this.peak = Math.max(this.peak || 0, this.meter.read());
    this.ticks = (this.ticks || 0) + 1;
    if (this.ticks % (LEVEL_INTERVAL_MS / 50)) return;
    const v = this.peak;
    this.peak = 0;
    paintSound($('#camSoundWord'), $('#camMeter'), v, 55);
    const msg = { t: 'lvl', v };
    this.parents.forEach((p) => { if (p.conn.open) { try { p.conn.send(msg); } catch {} } });
  },

  updateViewers() {
    const n = this.parents.size;
    $('#camViewers').textContent = n;
    // párování je vidět, dokud se nikdo nepřipojí
    if (n === 0) $('#pairBox').open = true;
    else if (this.lastN === 0) $('#pairBox').open = false;
    this.lastN = n;
    this.updateStatus();
  },
  updateStatus() {
    if (this.stopped) return;
    const n = this.parents.size;
    let text, kind;
    if (!this.peer || this.peer.disconnected || this.peer.destroyed) { text = 'Připojuji…'; kind = 'warn'; }
    else if (n === 0) { text = 'Čekám na rodiče'; kind = 'warn'; }
    else { text = n === 1 ? 'Vysílám 1 rodiči' : `Vysílám ${n} rodičům`; kind = 'ok'; }
    setPill($('#camStatus'), text, kind);
    $('#nightStatus').textContent = text;
  },

  renderPairing() {
    $('#camCode').textContent = this.code;
    try {
      const qr = qrcode(0, 'M');
      qr.addData(watchUrl(this.code));
      qr.make();
      $('#qr').innerHTML = qr.createSvgTag({ cellSize: 4, margin: 2, scalable: true });
    } catch (e) { console.warn(e); $('#qr').textContent = ''; }
  },

  async flip() {
    this.facing = this.facing === 'environment' ? 'user' : 'environment';
    LS.set('facing', this.facing);
    try { await this.getMedia(); } catch (e) { toast('Kameru se nepodařilo přepnout'); }
  },
  async setQuality(q) {
    this.quality = q;
    LS.set('quality', q);
    try { await this.getMedia(); } catch (e) { toast('Kvalitu se nepodařilo změnit'); }
  },
  newCode() {
    if (!confirm('Vygenerovat nový kód? Rodiče se budou muset znovu připojit novým kódem (starý přestane fungovat).')) return;
    this.code = newCode();
    LS.set('camCode', this.code);
    this.parents.forEach((p) => { try { p.conn.close(); } catch {} });
    this.parents.clear();
    this.renderPairing();
    this.connectPeer();
    this.updateViewers();
  },
  async share() {
    const url = watchUrl(this.code);
    try {
      if (navigator.share) await navigator.share({ title: 'Nanny Cam', text: 'Připoj se ke kameře (kód ' + this.code + ')', url });
      else { await navigator.clipboard.writeText(url); toast('Odkaz zkopírován'); }
    } catch {}
  },
  nightOn() {
    $('#night').classList.remove('hidden');
    this.updateStatus();
    this.nightPeek();
  },
  nightPeek() {
    const info = $('#nightInfo');
    info.classList.add('show');
    clearTimeout(this.nightT);
    this.nightT = setTimeout(() => info.classList.remove('show'), 6000);
  },
  nightOff() { $('#night').classList.add('hidden'); },

  stop() {
    this.stopped = true;
    clearInterval(this.lvlTimer); clearTimeout(this.retryT);
    try { this.peer?.destroy(); } catch {}
    this.peer = null;
    this.parents.clear();
    this.meter?.close(); this.meter = null;
    this.stream?.getTracks().forEach((t) => t.stop());
    this.stream = null;
    $('#camPreview').srcObject = null;
    this.nightOff();
    Wake.off();
    show('home');
  },

  // iOS po návratu z pozadí může mít ukončené stopy → znovu získat
  async onVisible() {
    if (this.stopped || !this.stream) return;
    const dead = this.stream.getTracks().some((t) => t.readyState === 'ended');
    if (dead) {
      try { await this.getMedia(); this.updateStatus(); } catch (e) { console.warn(e); }
    }
    if (this.peer?.disconnected || this.peer?.destroyed) this.scheduleRetry(0);
  }
};

/* =====================================================================
   RODIČ
   ===================================================================== */
const Par = {
  stopped: true, peer: null, conn: null, call: null, code: null,
  state: 'idle', everLive: false, lostSince: 0, lastData: 0, lastAlarm: 0, lastLossAlarm: 0,
  samples: [], tick: null, retryT: null, videoOn: true, camName: '',
  cfg: Object.assign({ thr: 55, dur: 1, sound: true, vibrate: true, loss: true, wake: true }, LS.get('alarm', {})),

  start(code) {
    this.stopped = false;
    this.code = code;
    this.everLive = false; this.lostSince = now(); this.samples = []; this.lastAlarm = 0; this.lastLossAlarm = 0;
    this.videoOn = LS.get('videoOn', true);
    const saved = LS.get('cams', []).find((c) => c.code === code);
    this.camName = saved?.name || '';
    show('parent');
    this.loadUi();
    // odemknutí přehrávání zvuku na iOS – musí proběhnout v rámci ťuknutí
    const v = $('#parVideo');
    v.muted = LS.get('muted', false);
    v.play().catch(() => {});
    getAudioCtx();
    if (this.cfg.wake) Wake.on();
    this.applyVideoUi();
    this.connect();
    clearInterval(this.tick);
    this.tick = setInterval(() => this.watchdog(), 1000);
  },

  connect() {
    if (this.stopped) return;
    clearTimeout(this.retryT); this.retryT = null;
    try { this.call?.close(); } catch {}
    try { this.conn?.close(); } catch {}
    try { this.peer?.destroy(); } catch {}
    this.call = null; this.conn = null;
    if (this.state !== 'offline') this.setState('connecting');
    const peer = new Peer(peerOptions());
    this.peer = peer;
    peer.on('open', () => { if (peer === this.peer) this.openConn(); });
    peer.on('call', (call) => { if (peer === this.peer) this.onCall(call); else call.close(); });
    peer.on('error', (e) => {
      console.warn('parent peer error', e.type, e);
      if (peer !== this.peer || this.stopped) return;
      this.setState(e.type === 'peer-unavailable' ? 'offline' : 'neterr');
      this.retry(e.type === 'peer-unavailable' ? 5000 : 4000);
    });
    peer.on('disconnected', () => {
      if (peer !== this.peer || this.stopped) return;
      // signalizace spadla; běžící hovor může fungovat dál, jen zkusíme obnovit
      try { peer.reconnect(); } catch {}
    });
  },

  openConn() {
    const conn = this.peer.connect(peerIdFor(this.code), { reliable: true });
    this.conn = conn;
    const to = setTimeout(() => { if (conn === this.conn && !conn.open) this.retry(0); }, 15000);
    conn.on('open', () => {
      clearTimeout(to);
      this.lastData = now();
      try { conn.send({ t: 'video', on: this.videoOn }); } catch {}
    });
    conn.on('data', (d) => { if (conn === this.conn) this.onData(d); });
    conn.on('close', () => { if (conn === this.conn) this.retry(1500); });
    conn.on('error', () => { if (conn === this.conn) this.retry(1500); });
  },

  onCall(call) {
    try { if (this.call && this.call !== call) this.call.close(); } catch {}
    this.call = call;
    call.answer();
    call.on('stream', (s) => { if (call === this.call) this.attach(s); });
    call.on('close', () => { if (call === this.call && !this.stopped) { this.call = null; this.retry(1500); } });
    call.on('error', () => {});
    const pc = call.peerConnection;
    pc?.addEventListener('iceconnectionstatechange', () => {
      if (call !== this.call) return;
      const st = pc.iceConnectionState;
      if (st === 'failed') this.retry(500);
      else if (st === 'disconnected') this.setState('reconnecting');
      else if ((st === 'connected' || st === 'completed') && $('#parVideo').srcObject) this.setState('live');
    });
  },

  attach(stream) {
    const v = $('#parVideo');
    if (v.srcObject !== stream) v.srcObject = stream;
    v.play().then(() => {
      $('#btnTapSound').classList.add('hidden');
    }).catch(() => {
      // autoplay se zvukem zablokován → přehrát potichu a nabídnout ťuknutí
      v.muted = true;
      v.play().catch(() => {});
      if (!LS.get('muted', false)) $('#btnTapSound').classList.remove('hidden');
      this.updateMuteBtn();
    });
    this.setState('live');
  },

  onData(d) {
    if (!d || typeof d !== 'object') return;
    this.lastData = now();
    if (d.t === 'lvl') this.onLevel(+d.v || 0);
    else if (d.t === 'hello') {
      const name = String(d.name || '').slice(0, 30);
      if (name) { this.camName = name; saveCam(this.code, name); }
      $('#parCamName').textContent = this.camName || 'Kamera';
    }
  },

  onLevel(v) {
    paintSound($('#parSoundWord'), $('#parMeter'), v, this.cfg.thr);
    if ($('#alarmSheet').open) paintSound($('#sheetSoundWord'), $('#sheetMeter'), v, this.cfg.thr);
    if (this.state !== 'live') return;
    const t = now();
    this.samples.push({ t, v });
    while (this.samples.length && t - this.samples[0].t > 10000) this.samples.shift();
    const win = this.cfg.dur * 1000;
    const recent = this.samples.filter((s) => t - s.t <= win);
    const minCount = Math.max(2, Math.floor((win / LEVEL_INTERVAL_MS) * 0.6));
    if (recent.length < minCount) return;
    const loud = recent.filter((s) => s.v >= this.cfg.thr).length / recent.length;
    if (loud >= 0.7 && t - this.lastAlarm > 20000) this.alarm('🔊 Hluk u dítěte', 'noise');
  },

  watchdog() {
    if (this.stopped) return;
    const t = now();
    if (this.state === 'live' && t - this.lastData > 8000) {
      this.setState('reconnecting');
      this.retry(0);
    }
    if (this.cfg.loss && this.everLive && this.state !== 'live' && this.lostSince &&
        t - this.lostSince > 20000 && t - this.lastLossAlarm > 60000) {
      this.lastLossAlarm = t;
      this.alarm('⚠️ Spojení s kamerou je přerušené', 'loss');
    }
  },

  retry(ms) {
    if (this.stopped) return;
    if (this.retryT) return; // už naplánováno
    if (this.state === 'live') this.setState('reconnecting');
    this.retryT = setTimeout(() => { this.retryT = null; this.connect(); }, ms);
  },

  setState(s) {
    const prev = this.state;
    this.state = s;
    if (s === 'live') { this.everLive = true; this.lostSince = 0; }
    else if (prev === 'live' || !this.lostSince) this.lostSince = now();
    const map = {
      connecting: ['Připojuji…', 'warn'],
      reconnecting: ['Obnovuji spojení…', 'warn'],
      offline: ['Kamera není online', 'bad'],
      neterr: ['Chyba sítě, zkouším znovu…', 'bad'],
      live: ['Živě', 'ok']
    };
    const [text, kind] = map[s] || [s, ''];
    setPill($('#parStatus'), text, kind);
  },

  alarm(msg, kind) {
    if (kind === 'noise') this.lastAlarm = now();
    if (kind !== 'test') addHistory(msg, kind);
    showHud();
    $('#alarmText').textContent = msg;
    $('#alarmTime').textContent = new Date().toLocaleTimeString('cs-CZ', { hour: '2-digit', minute: '2-digit' });
    $('#alarmBanner').classList.remove('hidden');
    document.body.classList.remove('flash'); void document.body.offsetWidth; document.body.classList.add('flash');
    if (this.cfg.vibrate && navigator.vibrate) navigator.vibrate([300, 150, 300, 150, 600]);
    if (this.cfg.sound) beep(kind === 'loss' ? 440 : 880);
    if (document.visibilityState === 'hidden' && 'Notification' in window && Notification.permission === 'granted') {
      navigator.serviceWorker?.ready.then((reg) => reg.showNotification('Nanny Cam', {
        body: msg.replace(/^[^\wÁ-ž]+/u, ''), tag: 'nannycam-' + kind, renotify: true, icon: 'icons/icon-192.png', vibrate: [300, 150, 300]
      })).catch(() => {});
    }
  },

  toggleVideo() {
    this.videoOn = !this.videoOn;
    LS.set('videoOn', this.videoOn);
    this.applyVideoUi();
    try { this.conn?.open && this.conn.send({ t: 'video', on: this.videoOn }); } catch {}
  },
  applyVideoUi() {
    $('#audioOnly').classList.toggle('hidden', this.videoOn);
    setCtl('#btnVideoToggle', this.videoOn ? '🎧' : '📺', this.videoOn ? 'Jen zvuk' : 'Obraz', !this.videoOn);
  },
  updateMuteBtn() {
    const m = $('#parVideo').muted;
    setCtl('#btnMute', m ? '🔇' : '🔊', m ? 'Ztlumeno' : 'Zvuk', m);
  },

  loadUi() {
    const c = this.cfg;
    $('#rngThr').value = c.thr;
    paintThr(c.thr);
    $('#selDur').value = String(c.dur);
    $('#chkSound').checked = c.sound;
    $('#chkVibrate').checked = c.vibrate;
    $('#chkLoss').checked = c.loss;
    $('#chkWake').checked = c.wake;
    const b = LS.get('bright', 1);
    $('#rngBright').value = b;
    applyBright(b);
    $('#alarmBanner').classList.add('hidden');
    paintSound($('#parSoundWord'), $('#parMeter'), 0, c.thr);
    $('#brightBox').classList.add('hidden');
    $('#parCamName').textContent = this.camName || 'Kamera';
    this.updateMuteBtn();
    showHud();
  },
  saveCfg() { LS.set('alarm', this.cfg); },

  stop() {
    this.stopped = true;
    clearInterval(this.tick); clearTimeout(this.retryT); this.retryT = null;
    try { this.call?.close(); } catch {}
    try { this.conn?.close(); } catch {}
    try { this.peer?.destroy(); } catch {}
    this.peer = this.conn = this.call = null;
    this.state = 'idle';
    if ($('#alarmSheet').open) $('#alarmSheet').close();
    clearTimeout(hudT);
    const v = $('#parVideo');
    v.srcObject = null;
    Wake.off();
    if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
    show('home');
    renderSaved();
  }
};

function applyBright(b) {
  $('#parVideo').style.filter = b > 1 ? `brightness(${b}) contrast(${1 + (b - 1) * 0.25})` : '';
}

function beep(freq) {
  try {
    const ctx = getAudioCtx();
    const t0 = ctx.currentTime;
    for (let i = 0; i < 3; i++) {
      const o = ctx.createOscillator();
      const g = ctx.createGain();
      o.type = 'sine';
      o.frequency.value = freq;
      g.gain.setValueAtTime(0.0001, t0 + i * 0.35);
      g.gain.exponentialRampToValueAtTime(0.5, t0 + i * 0.35 + 0.02);
      g.gain.exponentialRampToValueAtTime(0.0001, t0 + i * 0.35 + 0.25);
      o.connect(g); g.connect(ctx.destination);
      o.start(t0 + i * 0.35); o.stop(t0 + i * 0.35 + 0.3);
    }
  } catch (e) { console.warn(e); }
}

/* =====================================================================
   DOMŮ – uložené kamery, pozvánky
   ===================================================================== */
function saveCam(code, name) {
  const list = LS.get('cams', []);
  const i = list.findIndex((c) => c.code === code);
  if (i >= 0) { if (name) list[i].name = name; }
  else list.unshift({ code, name: name || '' });
  LS.set('cams', list);
}
function removeCam(code) {
  LS.set('cams', LS.get('cams', []).filter((c) => c.code !== code));
  renderSaved();
}
function renderSaved() {
  const box = $('#savedList');
  const list = LS.get('cams', []);
  box.innerHTML = '';
  $('#savedEmpty').classList.toggle('hidden', list.length > 0);
  if (!list.length) $('#addCam').open = true;
  list.forEach((c) => {
    const card = document.createElement('div');
    card.className = 'cam-card';
    card.setAttribute('role', 'button');
    card.tabIndex = 0;
    card.innerHTML = '<span class="cam-play" aria-hidden="true"><svg viewBox="0 0 24 24" width="22" height="22"><path fill="currentColor" d="M8 5.5v13a1 1 0 0 0 1.5.86l10.2-6.5a1 1 0 0 0 0-1.72L9.5 4.64A1 1 0 0 0 8 5.5z"/></svg></span>';
    const nm = document.createElement('span');
    nm.className = 'cam-name';
    const b = document.createElement('b'); b.textContent = c.name || 'Kamera';
    const sm = document.createElement('small'); sm.textContent = c.code;
    nm.append(b, sm);
    const del = document.createElement('span');
    del.className = 'cam-del'; del.textContent = '✕';
    del.setAttribute('role', 'button'); del.setAttribute('aria-label', 'Odebrat kameru');
    del.addEventListener('click', (e) => {
      e.stopPropagation();
      if (confirm('Odebrat kameru ' + (c.name || c.code) + '?')) removeCam(c.code);
    });
    card.append(nm, del);
    card.addEventListener('click', () => Par.start(c.code));
    card.addEventListener('keydown', (e) => { if (e.key === 'Enter') Par.start(c.code); });
    box.append(card);
  });
}
function watchFromInput() {
  const code = normalizeCode($('#codeInput').value);
  if (!code) { toast('Kód má 12 znaků, např. ABCD-EFGH-JKLM'); return; }
  saveCam(code, '');
  $('#codeInput').value = '';
  renderSaved();
  Par.start(code);
}
function handleHash() {
  const m = location.hash.match(/watch=([A-Za-z0-9-]+)/);
  if (!m) return;
  const code = normalizeCode(m[1]);
  history.replaceState(null, '', location.pathname + location.search);
  if (!code) return;
  saveCam(code, '');
  renderSaved();
  $('#hashCode').textContent = code;
  $('#hashInvite').classList.remove('hidden');
  $('#btnHashWatch').onclick = () => { $('#hashInvite').classList.add('hidden'); Par.start(code); };
}

/* ---------- nastavení ---------- */
function openSettings() {
  const c = LS.get('turn', {}) || {};
  $('#turnUrls').value = c.urls || '';
  $('#turnUser').value = c.user || '';
  $('#turnPass').value = c.pass || '';
  $('#appVersion').textContent = APP_VERSION;
  $('#settings').showModal();
}
$('#settings').addEventListener('close', () => {
  const r = $('#settings').returnValue;
  if (r === 'save') {
    const urls = $('#turnUrls').value.trim();
    if (urls) LS.set('turn', { urls, user: $('#turnUser').value.trim(), pass: $('#turnPass').value.trim() });
    else LS.del('turn');
    toast('Uloženo');
  } else if (r === 'reset') {
    LS.del('turn');
    toast('Obnoveno výchozí nastavení');
  }
});

/* ---------- instalace ---------- */
let installEvt = null;
window.addEventListener('beforeinstallprompt', (e) => {
  e.preventDefault();
  installEvt = e;
  $('#btnInstall').classList.remove('hidden');
});
$('#btnInstall').onclick = async () => {
  if (!installEvt) return;
  installEvt.prompt();
  await installEvt.userChoice.catch(() => {});
  installEvt = null;
  $('#btnInstall').classList.add('hidden');
};
(function iosHint() {
  const ios = /iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  const standalone = window.matchMedia('(display-mode: standalone)').matches || navigator.standalone;
  if (ios && !standalone) $('#iosInstallHint').textContent = 'Na iPhonu: Sdílet ⬆️ → Přidat na plochu – appka pak poběží jako aplikace.';
})();

/* ---------- vazby UI ---------- */
$('#btnRoleCam').onclick = () => Cam.start();
$('#btnWatch').onclick = watchFromInput;
$('#codeInput').addEventListener('keydown', (e) => { if (e.key === 'Enter') watchFromInput(); });
$('#btnSettings').onclick = openSettings;

$('#btnFlip').onclick = () => Cam.flip();
$('#selQuality').onchange = (e) => Cam.setQuality(e.target.value);
$('#btnNight').onclick = () => Cam.nightOn();
// iOS Safari neposílá click na obyčejný div → pointerdown
$('#night').addEventListener('pointerdown', (e) => { if (e.target.id !== 'btnNightOff') Cam.nightPeek(); });
$('#btnNightOff').addEventListener('click', (e) => { e.stopPropagation(); Cam.nightOff(); });
$('#btnShare').onclick = () => Cam.share();
$('#btnNewCode').onclick = () => Cam.newCode();
$('#camName').addEventListener('change', (e) => {
  LS.set('camName', e.target.value.trim());
  Cam.parents.forEach((p) => Cam.sendHello(p));
});
$('#btnCamStop').onclick = () => { if (confirm('Ukončit vysílání?')) Cam.stop(); };

/* ---------- rodič: HUD, jas, upozornění ---------- */
let hudT = null;
function showHud() {
  const hud = $('#parUi');
  hud.classList.remove('idle');
  clearTimeout(hudT);
  hudT = setTimeout(() => {
    if (!$('#brightBox').classList.contains('hidden')) return; // při ladění jasu neschovávat
    hud.classList.add('idle');
  }, 5000);
}
function setCtl(sel, icon, text, pressed) {
  const b = $(sel);
  b.querySelector('.ctl-i').textContent = icon;
  b.querySelector('.ctl-t').textContent = text;
  b.setAttribute('aria-pressed', pressed ? 'true' : 'false');
}
function paintThr(thr) {
  $('#thrVal').textContent = thr;
  $('#parThr').style.left = thr + '%';
  $('#sheetThr').style.left = thr + '%';
}
function addHistory(msg, kind) {
  const h = LS.get('history', []);
  h.unshift({ t: Date.now(), m: msg.replace(/^[^A-Za-zÁ-ž]+/u, ''), k: kind });
  LS.set('history', h.slice(0, 30));
}
function renderHistory() {
  const h = LS.get('history', []);
  const ol = $('#alarmHistory');
  ol.innerHTML = '';
  h.forEach((x) => {
    const li = document.createElement('li');
    if (x.k === 'loss') li.className = 'loss';
    const d = new Date(x.t);
    const tm = document.createElement('time');
    tm.textContent = d.toLocaleTimeString('cs-CZ', { hour: '2-digit', minute: '2-digit' });
    const sp = document.createElement('span');
    const today = new Date().toDateString() === d.toDateString();
    sp.textContent = x.m + (today ? '' : ' · ' + d.toLocaleDateString('cs-CZ', { day: 'numeric', month: 'numeric' }));
    li.append(tm, sp);
    ol.append(li);
  });
  $('#historyEmpty').classList.toggle('hidden', h.length > 0);
  $('#btnClearHistory').classList.toggle('hidden', h.length === 0);
}
// ťuknutí kamkoli do obrazu ukáže/schová ovládání (pointerdown kvůli iOS)
$('#parent').addEventListener('pointerdown', (e) => {
  if (e.target.closest('button, input, .alarm')) { showHud(); return; }
  const hud = $('#parUi');
  if (hud.classList.contains('idle')) showHud();
  else { clearTimeout(hudT); $('#brightBox').classList.add('hidden'); hud.classList.add('idle'); }
});
$('#btnBright').onclick = () => {
  const box = $('#brightBox');
  box.classList.toggle('hidden');
  $('#btnBright').setAttribute('aria-pressed', box.classList.contains('hidden') ? 'false' : 'true');
  showHud();
};
$('#btnAlarmSettings').onclick = () => {
  renderHistory();
  paintSound($('#sheetSoundWord'), $('#sheetMeter'), parseFloat($('#parMeter').style.width) || 0, Par.cfg.thr);
  $('#alarmSheet').showModal();
};
$('#btnClearHistory').onclick = () => { LS.set('history', []); renderHistory(); };

$('#btnMute').onclick = () => {
  const v = $('#parVideo');
  v.muted = !v.muted;
  LS.set('muted', v.muted);
  if (!v.muted) { v.play().catch(() => {}); $('#btnTapSound').classList.add('hidden'); }
  Par.updateMuteBtn();
};
$('#btnTapSound').onclick = () => {
  const v = $('#parVideo');
  v.muted = false;
  LS.set('muted', false);
  v.play().catch(() => {});
  getAudioCtx();
  $('#btnTapSound').classList.add('hidden');
  Par.updateMuteBtn();
};
$('#btnVideoToggle').onclick = () => Par.toggleVideo();
$('#btnFull').onclick = () => {
  const root = document.documentElement;
  if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
  else if (root.requestFullscreen) root.requestFullscreen({ navigationUI: 'hide' }).catch(() => {});
  else $('#parVideo').webkitEnterFullscreen?.();
};
$('#btnParStop').onclick = () => Par.stop();
$('#rngBright').oninput = (e) => { const b = +e.target.value; applyBright(b); LS.set('bright', b); };
$('#rngThr').oninput = (e) => {
  Par.cfg.thr = +e.target.value;
  paintThr(Par.cfg.thr);
  const v = parseFloat($('#parMeter').style.width) || 0;
  paintSound($('#sheetSoundWord'), $('#sheetMeter'), v, Par.cfg.thr);
  paintSound($('#parSoundWord'), $('#parMeter'), v, Par.cfg.thr);
  Par.saveCfg();
};
$('#selDur').onchange = (e) => { Par.cfg.dur = +e.target.value; Par.saveCfg(); };
$('#chkSound').onchange = (e) => { Par.cfg.sound = e.target.checked; Par.saveCfg(); };
$('#chkVibrate').onchange = (e) => { Par.cfg.vibrate = e.target.checked; Par.saveCfg(); };
$('#chkLoss').onchange = (e) => { Par.cfg.loss = e.target.checked; Par.saveCfg(); };
$('#chkWake').onchange = (e) => { Par.cfg.wake = e.target.checked; Par.saveCfg(); e.target.checked ? Wake.on() : Wake.off(); };
$('#btnAlarmOk').onclick = () => { $('#alarmBanner').classList.add('hidden'); document.body.classList.remove('flash'); };
$('#btnTestAlarm').onclick = () => { getAudioCtx(); $('#alarmSheet').close(); Par.alarm('🔔 Zkušební upozornění', 'test'); };
$('#btnNotif').onclick = async () => {
  if (!('Notification' in window)) { toast('Tento prohlížeč notifikace nepodporuje (na iPhonu jen v appce přidané na plochu)', 5000); return; }
  const r = await Notification.requestPermission();
  toast(r === 'granted' ? 'Notifikace povoleny' : 'Notifikace nepovoleny');
};

document.addEventListener('visibilitychange', () => {
  if (document.visibilityState !== 'visible') return;
  if (!Cam.stopped) Cam.onVisible();
  if (!Par.stopped && Par.state !== 'live') Par.retry(0);
});
window.addEventListener('online', () => {
  if (!Cam.stopped) Cam.scheduleRetry(500);
  if (!Par.stopped) Par.retry(500);
});

/* ---------- start ---------- */
renderSaved();
handleHash();
window.addEventListener('hashchange', handleHash);
if ('serviceWorker' in navigator && location.protocol === 'https:') {
  navigator.serviceWorker.register('sw.js').catch((e) => console.warn('SW', e));
}
// pro testy
window.NannyCam = { Cam, Par, normalizeCode, newCode };
