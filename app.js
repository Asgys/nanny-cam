'use strict';
/* Nanny Cam – PWA chůvička přes WebRTC (PeerJS).
   Mobil u dítěte = "kamera" (vysílá), mobil u rodiče = "rodič" (přijímá). */

const APP_VERSION = '1.5.0';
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

const STUN_ONLY = { iceServers: [{ urls: 'stun:stun.l.google.com:19302' }] };
function iceConfig(direct) {
  if (direct) return STUN_ONLY; // jen přímé spojení – bez TURN relay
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
function peerOptions(direct) {
  const cfg = window.NANNYCAM_CONFIG || {};
  const o = { debug: 1 };
  const ice = iceConfig(direct);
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
let currentScreen = 'home';
function show(id) {
  currentScreen = id;
  document.querySelectorAll('.screen').forEach((s) => s.classList.toggle('active', s.id === id));
  paintThemeColor();
  window.scrollTo(0, 0);
}
/* ---------- vzhled: dark (výchozí) / night / light / system ---------- */
const darkMq = window.matchMedia('(prefers-color-scheme: dark)');
function applyTheme(pref) {
  const t = pref === 'system' ? (darkMq.matches ? 'dark' : 'light') : pref;
  document.documentElement.dataset.theme = t;
  paintThemeColor();
}
function paintThemeColor() {
  const css = getComputedStyle(document.documentElement);
  const c = (currentScreen === 'parent' ? css.getPropertyValue('--dusk') : css.getPropertyValue('--mist')).trim();
  const m = document.querySelector('meta[name=theme-color]');
  if (m && c) m.content = c;
}
darkMq.addEventListener?.('change', () => { if (LS.get('theme', 'dark') === 'system') applyTheme('system'); });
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

/* ---------- párování bez serveru: SDP → deflate → base45 → QR ---------- */
const B45 = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ $%*+-./:';
function b45enc(bytes) {
  let out = '';
  for (let i = 0; i < bytes.length; i += 2) {
    if (i + 1 < bytes.length) {
      let x = bytes[i] * 256 + bytes[i + 1];
      const a = x % 45; x = (x - a) / 45;
      const b = x % 45; const c = (x - b) / 45;
      out += B45[a] + B45[b] + B45[c];
    } else {
      const x = bytes[i];
      const a = x % 45;
      out += B45[a] + B45[(x - a) / 45];
    }
  }
  return out;
}
function b45dec(str) {
  const out = [];
  for (let i = 0; i < str.length; i += 3) {
    const v = [...str.slice(i, i + 3)].map((ch) => { const k = B45.indexOf(ch); if (k < 0) throw new Error('b45'); return k; });
    if (v.length === 3) { const x = v[0] + v[1] * 45 + v[2] * 2025; if (x > 65535) throw new Error('b45'); out.push(x >> 8, x & 255); }
    else if (v.length === 2) { const x = v[0] + v[1] * 45; if (x > 255) throw new Error('b45'); out.push(x); }
    else throw new Error('b45');
  }
  return new Uint8Array(out);
}
async function zipBytes(bytes, compress) {
  const cs = compress ? new CompressionStream('deflate-raw') : new DecompressionStream('deflate-raw');
  const w = cs.writable.getWriter();
  w.write(bytes); w.close();
  return new Uint8Array(await new Response(cs.readable).arrayBuffer());
}
// vyhodí z SDP řádky, které spojení nepotřebuje (menší QR)
const KEEP_EXT = /sdes:mid|transport-wide-cc|abs-send-time/;
function slimSdp(sdp) {
  return sdp.split(/\r?\n/).filter((l) => l &&
    !/^a=(extmap-allow-mixed|rtcp-rsize|rtcp-xr|msid-semantic)/.test(l) &&
    !/^a=ssrc:\d+ msid:/.test(l) &&
    !(l.startsWith('a=extmap:') && !KEEP_EXT.test(l)) &&
    !/ tcptype /.test(l)
  ).join('\r\n') + '\r\n';
}
async function packDesc(desc) {
  const txt = (desc.type === 'offer' ? 'o' : 'a') + slimSdp(desc.sdp);
  return 'NC1' + b45enc(await zipBytes(new TextEncoder().encode(txt), true));
}
async function unpackDesc(str) {
  if (!str || !str.startsWith('NC1')) throw new Error('not-nannycam');
  const txt = new TextDecoder().decode(await zipBytes(b45dec(str.slice(3)), false));
  return { type: txt[0] === 'o' ? 'offer' : 'answer', sdp: txt.slice(1) };
}
function gathered(pc, ms = 4000) {
  return new Promise((res) => {
    if (pc.iceGatheringState === 'complete') return res();
    const h = () => { if (pc.iceGatheringState === 'complete') { pc.removeEventListener('icegatheringstatechange', h); res(); } };
    pc.addEventListener('icegatheringstatechange', h);
    setTimeout(res, ms);
  });
}
function preferCodecs(tr, kind) {
  try {
    const caps = RTCRtpSender.getCapabilities(kind)?.codecs || [];
    const want = caps.filter((c) => (kind === 'video' ? /VP8/i : /opus/i).test(c.mimeType));
    if (want.length && tr.setCodecPreferences) tr.setCodecPreferences(want);
  } catch {}
}
function wrapDc(dc) {
  return {
    get open() { return dc.readyState === 'open'; },
    send(o) { dc.send(JSON.stringify(o)); },
    close() { try { dc.close(); } catch {} }
  };
}
function renderQr(el, text, ec, alnum) {
  const qr = qrcode(0, ec || 'M');
  qr.addData(text, alnum ? 'Alphanumeric' : 'Byte');
  qr.make();
  el.innerHTML = qr.createSvgTag({ cellSize: 4, margin: 3, scalable: true });
}
// čtečka QR: BarcodeDetector (Android), jinak jsQR
let jsqrLoad = null;
function loadJsQR() {
  return jsqrLoad || (jsqrLoad = new Promise((res, rej) => {
    const sc = document.createElement('script');
    sc.src = 'vendor/jsQR.js'; sc.onload = res; sc.onerror = rej;
    document.head.append(sc);
  }));
}
function scanLoop(video, onText) {
  let stop = false;
  const canvas = document.createElement('canvas');
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  window.__ncScan = onText; // pro testy
  (async () => {
    let det = null;
    if ('BarcodeDetector' in window) {
      try { if ((await BarcodeDetector.getSupportedFormats()).includes('qr_code')) det = new BarcodeDetector({ formats: ['qr_code'] }); } catch {}
    }
    if (!det) await loadJsQR().catch(() => {});
    while (!stop) {
      try {
        if (video.readyState >= 2 && video.videoWidth) {
          let txt = null;
          if (det) txt = (await det.detect(video))[0]?.rawValue;
          else if (window.jsQR) {
            const w = Math.min(video.videoWidth, 1000);
            const h = Math.round(video.videoHeight * w / video.videoWidth);
            canvas.width = w; canvas.height = h;
            ctx.drawImage(video, 0, 0, w, h);
            txt = window.jsQR(ctx.getImageData(0, 0, w, h).data, w, h, { inversionAttempts: 'dontInvert' })?.data;
          }
          if (txt && !stop && (await onText(txt)) === true) { stop = true; break; }
        }
      } catch (e) { /* další snímek */ }
      await new Promise((r) => setTimeout(r, 250));
    }
  })();
  return () => { stop = true; if (window.__ncScan === onText) window.__ncScan = null; };
}

/* rodič: naskenuje nabídku z kamery, ukáže odpověď */
async function parLocalPair() {
  const dlg = $('#lpPar');
  $('#lpParStep1').classList.remove('hidden');
  $('#lpParStep2').classList.add('hidden');
  $('#lpParStatus').textContent = 'Zapínám fotoaparát…';
  dlg.showModal();
  // odemknout přehrávání zvuku v rámci ťuknutí
  const pv = $('#parVideo'); pv.muted = LS.get('muted', false); pv.play().catch(() => {});
  getAudioCtx();
  let cam = null, pc = null, dc = null, stream = null, started = false, stopScan = () => {};
  const v = $('#lpParVideo');
  const stopCam = () => { cam?.getTracks().forEach((t) => t.stop()); cam = null; v.srcObject = null; };
  dlg.onclose = () => { stopScan(); stopCam(); if (!started) { try { pc?.close(); } catch {} } };
  try {
    cam = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'environment', width: { ideal: 1280 } }, audio: false });
  } catch {
    $('#lpParStatus').textContent = 'Bez přístupu k fotoaparátu nejde kód naskenovat.';
    return;
  }
  if (!dlg.open) { stopCam(); return; }
  v.srcObject = cam; v.play().catch(() => {});
  $('#lpParStatus').textContent = 'Namiř fotoaparát na QR kód na mobilu u dítěte.';
  stopScan = scanLoop(v, async (txt) => {
    let desc;
    try { desc = await unpackDesc(txt); } catch { return false; }
    if (desc.type !== 'offer') return false;
    stopCam();
    $('#lpParStep1').classList.add('hidden');
    $('#lpParStep2').classList.remove('hidden');
    $('#lpParQr').innerHTML = '';
    $('#lpParStatus2').textContent = 'Připravuji kód…';
    pc = new RTCPeerConnection({ iceServers: [] });
    pc.ontrack = (e) => { stream = e.streams[0] || stream || new MediaStream(); if (!e.streams[0]) stream.addTrack(e.track); if (started) Par.attach(stream); };
    pc.ondatachannel = (e) => { dc = e.channel; if (started) Par.useDc(dc); };
    pc.onconnectionstatechange = () => {
      if (pc.connectionState === 'connected' && !started) {
        started = true;
        if (dlg.open) dlg.close();
        Par.startLocal(pc, dc, stream);
      } else if (!started && pc.connectionState === 'failed') {
        $('#lpParStatus2').textContent = 'Spojení se nepodařilo. Jsou oba mobily na stejné Wi-Fi?';
      }
    };
    try {
      await pc.setRemoteDescription(desc);
      await pc.setLocalDescription(await pc.createAnswer());
      await gathered(pc);
      const code = await packDesc(pc.localDescription);
      renderQr($('#lpParQr'), code, 'L', true);
      window.NannyCam && (window.NannyCam.lastAnswer = code);
      $('#lpParStatus2').textContent = 'Čekám na spojení…';
    } catch (e) {
      console.warn(e);
      $('#lpParStatus2').textContent = 'Kód z kamery se nepodařilo zpracovat. Začni znovu.';
    }
    return true;
  });
}

/* =====================================================================
   KAMERA (mobil u dítěte)
   ===================================================================== */
const Cam = {
  stopped: true, stream: null, peer: null, parents: new Map(), code: null,
  meter: null, lvlTimer: null, retryT: null, nightT: null,
  facing: LS.get('facing', 'environment'),
  deviceId: LS.get('camDevice', null),
  audioMode: LS.get('audioMode', 'std'),
  quality: LS.get('quality', 'mid'),
  direct: LS.get('camDirect', false),

  constraints() {
    const q = { low: [640, 360, 15], mid: [1280, 720, 24], high: [1920, 1080, 30] }[this.quality] || [1280, 720, 24];
    return {
      video: Object.assign(
        this.deviceId ? { deviceId: { exact: this.deviceId } } : { facingMode: this.facing },
        { width: { ideal: q[0] }, height: { ideal: q[1] }, frameRate: { ideal: q[2], max: q[2] } }),
      // std = standardní zpracování (na Androidu nejspolehlivější zdroj mikrofonu)
      audio: this.audioMode === 'sens'
        ? { echoCancellation: false, noiseSuppression: false, autoGainControl: true }
        : { echoCancellation: true, noiseSuppression: true, autoGainControl: true }
    };
  },

  async start() {
    this.stopped = false;
    this.code = LS.get('camCode', null) || newCode();
    LS.set('camCode', this.code);
    show('camera');
    $('#camName').value = LS.get('camName', '');
    $('#selQuality').value = this.quality;
    $('#chkDirect').checked = this.direct;
    $('#selAudio').value = this.audioMode;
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
    // Android často neotevře druhou kameru, dokud běží první → staré stopy nejdřív zastavit
    const old = this.stream;
    if (old) old.getTracks().forEach((t) => { t.onended = null; t.stop(); });
    let stream;
    try {
      stream = await navigator.mediaDevices.getUserMedia(this.constraints());
    } catch (e) {
      if (!this.deviceId) throw e;
      // uložená kamera už neexistuje → zkusit podle směru
      console.warn('device failed, fallback', e);
      this.deviceId = null; LS.del('camDevice');
      stream = await navigator.mediaDevices.getUserMedia(this.constraints());
    }
    this.stream = stream;
    const vt = stream.getVideoTracks()[0];
    const st = vt?.getSettings?.() || {};
    if (st.facingMode === 'user' || st.facingMode === 'environment') this.facing = st.facingMode;
    else if (/front|user|přední/i.test(vt?.label || '')) this.facing = 'user';
    else if (/back|rear|environment|zadní/i.test(vt?.label || '')) this.facing = 'environment';
    const v = $('#camPreview');
    v.srcObject = stream;
    v.play().catch(() => {});
    v.parentElement.classList.toggle('mirror', this.facing === 'user');
    if ($('#lpCam').open) { $('#lpCamVideo').srcObject = stream; }
    this.meter?.close();
    this.meter = makeLevelMeter(stream);
    stream.getTracks().forEach((t) => {
      t.onended = () => { if (!this.stopped) setPill($('#camStatus'), 'Kamera přerušena – vrať se do appky', 'bad'); };
    });
    const at = stream.getAudioTracks()[0];
    if (!at) toast('Mikrofon se nepodařilo zapnout – rodič neuslyší zvuk', 6000);
    else {
      at.onmute = () => { this.micMuted = true; this.paintMic(); };
      at.onunmute = () => { this.micMuted = false; this.paintMic(); };
    }
    this.micMuted = !!at?.muted;
    this.paintMic();
    this.parents.forEach((p) => this.applyTracks(p));
  },

  connectPeer() {
    clearTimeout(this.retryT);
    try { this.peer?.destroy(); } catch {}
    const peer = new Peer(peerIdFor(this.code), peerOptions(this.direct));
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
      // vysílat začne, až rodič pošle své nastavení (kvůli režimu „jen přímé spojení“)
      p.cfgT = setTimeout(() => { if (!p.cfgOk && !this.direct) this.callParent(p); }, 2500);
      this.updateViewers();
    });
    conn.on('data', (d) => this.handleMsg(p, d));
    const drop = () => {
      clearTimeout(p.cfgT);
      if (this.parents.get(p.id) !== p) return;
      try { p.call?.close(); } catch {}
      this.parents.delete(p.id);
      this.updateViewers();
    };
    conn.on('close', drop);
    conn.on('error', drop);
  },

  handleMsg(p, d) {
    if (!d || typeof d !== 'object') return;
    if (d.t === 'video') { p.videoOn = !!d.on; this.applyTracks(p); }
    if (d.t === 'recall' && !p.local) this.callParent(p);
    if (d.t === 'cfg' && !p.local) {
      p.cfgOk = true;
      clearTimeout(p.cfgT);
      if (this.direct && !d.direct) return; // rodič se po hello sám přepojí bez relay
      if (!p.call) this.callParent(p);
    }
  },

  sendHello(p) {
    try { p.conn.send({ t: 'hello', name: LS.get('camName', ''), direct: this.direct, v: APP_VERSION }); } catch {}
  },

  setDirect(on) {
    this.direct = !!on;
    LS.set('camDirect', this.direct);
    // nové připojení: rodiče se odpojí a připojí znovu s novým nastavením
    this.parents.forEach((p) => { if (!p.local) this.sendHello(p); });
    setTimeout(() => { if (!this.stopped) this.connectPeer(); }, 300);
    toast(this.direct ? 'Obraz půjde jen napřímo, bez cizích serverů' : 'Povoleno spojení přes relay server');
  },

  /* párování bez serveru: nabídka v QR → odpověď naskenovaná kamerou tohoto mobilu */
  async localPair() {
    if (!this.stream) return;
    const dlg = $('#lpCam');
    $('#lpCamQr').innerHTML = '';
    $('#lpCamStatus').textContent = 'Připravuji kód…';
    dlg.showModal();
    const v = $('#lpCamVideo');
    v.srcObject = this.stream;
    v.play().catch(() => {});
    const pc = new RTCPeerConnection({ iceServers: [] });
    const id = 'local-' + Math.random().toString(36).slice(2, 8);
    const dc = pc.createDataChannel('nc', { ordered: true });
    const p = { id, conn: wrapDc(dc), call: { peerConnection: pc, close: () => pc.close() }, videoOn: true, local: true };
    this.stream.getTracks().forEach((t) => preferCodecs(pc.addTransceiver(t, { direction: 'sendonly', streams: [this.stream] }), t.kind));
    let connected = false, stopScan = () => {};
    const drop = () => {
      if (this.parents.get(id) === p) { this.parents.delete(id); this.updateViewers(); }
      try { pc.close(); } catch {}
    };
    dc.onopen = () => {
      this.parents.set(id, p);
      this.sendHello(p);
      this.applyTracks(p);
      setTimeout(() => this.applyTracks(p), 1500);
      this.updateViewers();
    };
    dc.onmessage = (e) => { try { this.handleMsg(p, JSON.parse(e.data)); } catch {} };
    dc.onclose = drop;
    pc.onconnectionstatechange = () => {
      const st = pc.connectionState;
      if (st === 'connected' && !connected) {
        connected = true;
        stopScan();
        if (dlg.open) dlg.close();
        toast('Rodič připojen bez internetu');
      } else if (st === 'failed' || st === 'closed') drop();
    };
    dlg.onclose = () => { stopScan(); v.srcObject = null; if (!connected) drop(); };
    try {
      await pc.setLocalDescription(await pc.createOffer());
      await gathered(pc);
      const code = await packDesc(pc.localDescription);
      if (!dlg.open) return;
      renderQr($('#lpCamQr'), code, 'L', true);
      window.NannyCam && (window.NannyCam.lastOffer = code);
      $('#lpCamStatus').textContent = 'Čekám na kód z mobilu rodiče…';
    } catch (e) {
      console.warn(e);
      $('#lpCamStatus').textContent = 'Kód se nepodařilo vytvořit.';
      return;
    }
    stopScan = scanLoop(v, async (txt) => {
      let desc;
      try { desc = await unpackDesc(txt); } catch { return false; }
      if (desc.type !== 'answer') return false;
      $('#lpCamStatus').textContent = 'Spojuji…';
      try { await pc.setRemoteDescription(desc); } catch (e) { console.warn(e); $('#lpCamStatus').textContent = 'Kód nesedí – začni párování znovu.'; }
      return true;
    });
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
    if (n === 0 && (!this.peer || this.peer.disconnected || this.peer.destroyed)) { text = 'Připojuji…'; kind = 'warn'; }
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

  paintMic() {
    const at = this.stream?.getAudioTracks()[0];
    const el = $('#camMicInfo');
    if (!el) return;
    if (!at) { el.textContent = 'Mikrofon: nepřipojen'; return; }
    el.textContent = 'Mikrofon: ' + (at.label || 'výchozí') + (this.micMuted ? ' – systém ho ztlumil' : '');
  },
  async setAudioMode(m) {
    this.audioMode = m;
    LS.set('audioMode', m);
    try { await this.getMedia(); toast('Zvuk přepnut'); } catch { toast('Mikrofon se nepodařilo přepnout'); }
  },

  // přepnutí na další kameru podle seznamu zařízení (spolehlivější než facingMode na Androidu)
  async flip() {
    const btn = $('#btnFlip');
    btn.disabled = true;
    const prev = { id: this.deviceId, facing: this.facing };
    try {
      const cams = (await navigator.mediaDevices.enumerateDevices()).filter((d) => d.kind === 'videoinput');
      const curId = this.stream?.getVideoTracks()[0]?.getSettings?.().deviceId || this.deviceId;
      const wantFacing = this.facing === 'user' ? 'environment' : 'user';
      const isFront = (d) => /front|user|přední/i.test(d.label);
      const isBack = (d) => /back|rear|environment|zadní/i.test(d.label);
      let next = null;
      if (cams.some((d) => d.label)) {
        // první kamera opačného směru (u telefonů s víc zadními kamerami bere hlavní)
        next = cams.find((d) => d.deviceId !== curId && (wantFacing === 'user' ? isFront(d) : isBack(d)));
      }
      if (!next && cams.length > 1) {
        const i = cams.findIndex((d) => d.deviceId === curId);
        next = cams[(i + 1) % cams.length];
      }
      if (next && next.deviceId) {
        this.deviceId = next.deviceId;
      } else {
        this.deviceId = null; // bez seznamu kamer aspoň podle směru
        this.facing = wantFacing;
      }
      await this.getMedia();
      LS.set('camDevice', this.deviceId);
      LS.set('facing', this.facing);
      toast(this.facing === 'user' ? 'Přední kamera' : 'Zadní kamera', 1500);
    } catch (e) {
      console.warn('flip', e);
      this.deviceId = prev.id; this.facing = prev.facing;
      try { await this.getMedia(); } catch {}
      toast('Kameru se nepodařilo přepnout');
    } finally {
      btn.disabled = false;
    }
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
    this.parents.forEach((p, id) => { if (!p.local) { try { p.conn.close(); } catch {} this.parents.delete(id); } });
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
    this.parents.forEach((p) => { try { p.call?.close(); } catch {} });
    this.parents.clear();
    if ($('#lpCam').open) $('#lpCam').close();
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
  cfg: Object.assign({ thr: 55, dur: 1, sound: true, vibrate: true, loss: true, wake: true, onDemand: false, peekSec: 30, peekOnAlarm: true }, LS.get('alarm', {})),

  start(code) {
    this.local = false;
    this.code = code;
    const saved = LS.get('cams', []).find((c) => c.code === code);
    this.camName = saved?.name || '';
    this.direct = !!saved?.direct;
    this.directHinted = false;
    this.begin();
    this.connect();
  },

  // připojení bez serveru (pc a datový kanál vznikly při párování přes QR)
  startLocal(pc, dc, stream) {
    this.local = true;
    this.code = null;
    this.pc = pc;
    this.camName = '';
    this.begin();
    this.setState('live');
    this.useDc(dc);
    if (stream) this.attach(stream);
    pc.onconnectionstatechange = () => {
      if (this.pc !== pc || this.stopped) return;
      const st = pc.connectionState;
      if (st === 'connected') this.setState('live');
      else if (st === 'disconnected') this.setState('reconnecting');
      else if (st === 'failed' || st === 'closed') this.setState('lostLocal');
    };
  },
  useDc(dc) {
    if (!dc) return;
    this.conn = wrapDc(dc);
    const hello = () => { this.lastData = now(); try { this.conn.send({ t: 'video', on: this.videoOn }); } catch {} };
    if (dc.readyState === 'open') hello(); else dc.onopen = hello;
    dc.onmessage = (e) => { try { this.onData(JSON.parse(e.data)); } catch {} };
  },

  begin() {
    this.stopped = false;
    this.reconnects = 0; this.events = [];
    this.everLive = false; this.lostSince = now(); this.samples = []; this.lastAlarm = 0; this.lastLossAlarm = 0;
    this.startedAt = now();
    this.peekUntil = 0;
    this.videoOn = this.cfg.onDemand ? false : LS.get('videoOn', true);
    show('parent');
    this.loadUi();
    // odemknutí přehrávání zvuku na iOS – musí proběhnout v rámci ťuknutí
    const v = $('#parVideo');
    v.muted = LS.get('muted', false);
    v.play().catch(() => {});
    getAudioCtx();
    if (this.cfg.wake) Wake.on();
    this.applyVideoUi();
    clearInterval(this.tick);
    this.tick = setInterval(() => this.watchdog(), 1000);
  },

  connect() {
    if (this.stopped) return;
    clearTimeout(this.retryT); this.retryT = null;
    // nejdřív zapomenout, pak zavřít – jinak zavření starého hovoru vypadá jako výpadek
    // a naplánuje další připojení (nekonečná smyčka)
    const old = { call: this.call, conn: this.conn, peer: this.peer };
    this.call = null; this.conn = null; this.peer = null;
    try { old.call?.close(); } catch {}
    try { old.conn?.close(); } catch {}
    try { old.peer?.destroy(); } catch {}
    if (this.state !== 'offline') this.setState('connecting');
    const peer = new Peer(peerOptions(this.direct));
    this.peer = peer;
    peer.on('open', () => { if (peer === this.peer) this.openConn(); });
    peer.on('call', (call) => { if (peer === this.peer) this.onCall(call); else call.close(); });
    peer.on('error', (e) => {
      console.warn('parent peer error', e.type, e);
      if (peer !== this.peer || this.stopped) return;
      this.log('Chyba spojení: ' + e.type);
      // výpadek signalizačního serveru: obraz jde napřímo, takže ho neshazovat
      const signalling = ['network', 'server-error', 'socket-error', 'socket-closed', 'disconnected'].includes(e.type);
      if (signalling && (this.state === 'live' || this.state === 'reconnecting') && this.call) {
        this.sigRetry(peer);
        return;
      }
      this.setState(e.type === 'peer-unavailable' ? 'offline' : 'neterr');
      this.retry(e.type === 'peer-unavailable' ? 5000 : 4000);
    });
    peer.on('disconnected', () => {
      if (peer !== this.peer || this.stopped) return;
      this.log('Signalizační server odpojen (obraz běží dál)');
      this.sigRetry(peer);
    });
    this.reconnects = (this.reconnects || 0) + 1;
    this.log(this.reconnects === 1 ? 'Připojuji ke kameře' : 'Nové připojení ke kameře (' + (this.reconnects - 1) + '×)');
  },

  // tiché obnovení signalizace, běžící přenos zůstává
  sigRetry(peer) {
    clearTimeout(this.sigT);
    this.sigT = setTimeout(() => {
      if (peer !== this.peer || this.stopped || peer.destroyed || !peer.disconnected) return;
      try { peer.reconnect(); } catch {}
      this.sigRetry(peer);
    }, 5000);
  },
  log(msg) {
    this.events = this.events || [];
    this.events.unshift({ t: now(), m: msg });
    this.events.length = Math.min(this.events.length, 40);
    if ($('#diagSheet').open) renderDiagLog();
  },

  openConn() {
    const conn = this.peer.connect(peerIdFor(this.code), { reliable: true });
    this.conn = conn;
    const to = setTimeout(() => { if (conn === this.conn && !conn.open) this.retry(0); }, 15000);
    conn.on('open', () => {
      clearTimeout(to);
      this.lastData = now();
      try { conn.send({ t: 'cfg', direct: !!this.direct }); conn.send({ t: 'video', on: this.videoOn }); } catch {}
    });
    conn.on('data', (d) => { if (conn === this.conn) this.onData(d); });
    conn.on('close', () => { if (conn === this.conn) this.retry(1500); });
    conn.on('error', () => { if (conn === this.conn) this.retry(1500); });
  },

  onCall(call) {
    const prev = this.call;
    this.call = call;
    try { if (prev && prev !== call) prev.close(); } catch {}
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
      if (name) { this.camName = name; if (this.code) saveCam(this.code, name); }
      $('#parCamName').textContent = this.camName || 'Kamera';
      // kamera chce jen přímé spojení → přepojit bez relay (a zapamatovat)
      if (!this.local && typeof d.direct === 'boolean' && d.direct !== !!this.direct) {
        this.direct = d.direct;
        saveCam(this.code, '', { direct: d.direct });
        this.retry(200);
      }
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
    if (loud >= 0.7 && t - this.lastAlarm > 20000) {
      this.alarm('🔊 Hluk u dítěte', 'noise');
      if (this.cfg.onDemand && this.cfg.peekOnAlarm) this.peek(true);
    }
  },

  watchdog() {
    if (this.stopped) return;
    const t = now();
    if (this.peekUntil) {
      if (t >= this.peekUntil) this.endPeek();
      else this.applyVideoUi();
    }
    if (this.state === 'live' && t - this.lastData > 8000) {
      this.setState('reconnecting');
      this.retry(0);
    }
    if (!this.local && this.direct && !this.everLive && !this.directHinted && t - this.startedAt > 25000) {
      this.directHinted = true;
      toast('Kamera povoluje jen přímé spojení. Mimo domácí Wi-Fi se to nemusí podařit.', 7000);
    }
    if (this.cfg.loss && this.everLive && this.state !== 'live' && this.lostSince &&
        t - this.lostSince > 20000 && t - this.lastLossAlarm > 60000) {
      this.lastLossAlarm = t;
      this.alarm('⚠️ Spojení s kamerou je přerušené', 'loss');
    }
  },

  retry(ms) {
    if (this.stopped || this.local) return;
    if (this.retryT) return; // už naplánováno
    if (this.state === 'live') this.setState('reconnecting');
    this.retryT = setTimeout(() => { this.retryT = null; this.connect(); }, ms);
  },

  setState(s) {
    const prev = this.state;
    this.state = s;
    if (prev !== s) {
      const names = { live: 'Živě', reconnecting: 'Spojení kolísá, obnovuji', offline: 'Kamera není online', neterr: 'Chyba sítě', lostLocal: 'Spojení bez internetu ztraceno' };
      if (names[s]) this.log(names[s]);
    }
    if (s === 'live') { this.everLive = true; this.lostSince = 0; }
    else if (prev === 'live' || !this.lostSince) this.lostSince = now();
    const map = {
      connecting: ['Připojuji…', 'warn'],
      reconnecting: ['Obnovuji spojení…', 'warn'],
      offline: ['Kamera není online', 'bad'],
      neterr: ['Chyba sítě, zkouším znovu…', 'bad'],
      live: ['Živě', 'ok'],
      lostLocal: ['Spojení ztraceno – spáruj znovu', 'bad']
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

  setVideo(on) {
    this.videoOn = !!on;
    this.applyVideoUi();
    try { this.conn?.open && this.conn.send({ t: 'video', on: this.videoOn }); } catch {}
  },
  toggleVideo() {
    if (this.cfg.onDemand) { this.peekUntil ? this.endPeek() : this.peek(); return; }
    this.setVideo(!this.videoOn);
    LS.set('videoOn', this.videoOn);
  },
  // obraz na vyžádání: zapnout na pár sekund, pak zase jen zvuk
  peek(extend) {
    const until = now() + this.cfg.peekSec * 1000;
    if (extend && this.peekUntil > until) return;
    this.peekUntil = until;
    if (!this.videoOn) { this.setVideo(true); this.log('Obraz zapnut na ' + this.cfg.peekSec + ' s'); }
    else this.applyVideoUi();
    showHud();
  },
  endPeek() {
    this.peekUntil = 0;
    if (this.cfg.onDemand) this.setVideo(false);
    else this.applyVideoUi();
  },
  applyVideoUi() {
    const left = this.peekUntil ? Math.max(0, Math.ceil((this.peekUntil - now()) / 1000)) : 0;
    $('#audioOnly').classList.toggle('hidden', this.videoOn);
    $('#peekSec').textContent = this.cfg.peekSec;
    $('#peekLeft').classList.toggle('hidden', !left);
    $('#peekLeft').textContent = left ? 'Obraz ještě ' + left + ' s' : '';
    if (this.cfg.onDemand) setCtl('#btnVideoToggle', left ? '⏹' : '👁', left ? 'Skrýt obraz' : 'Ukázat obraz', !!left);
    else setCtl('#btnVideoToggle', this.videoOn ? '🎧' : '📺', this.videoOn ? 'Jen zvuk' : 'Obraz', !this.videoOn);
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
    $('#chkOnDemand').checked = c.onDemand;
    $('#selPeek').value = String(c.peekSec);
    $('#chkPeekAlarm').checked = c.peekOnAlarm;
    $('#peekOpts').classList.toggle('hidden', !c.onDemand);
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
    const old = { call: this.call, conn: this.conn, peer: this.peer, pc: this.pc };
    this.peer = this.conn = this.call = this.pc = null;
    try { old.call?.close(); } catch {}
    try { old.conn?.close(); } catch {}
    try { old.peer?.destroy(); } catch {}
    try { old.pc?.close(); } catch {}
    this.local = false;
    this.state = 'idle';
    if ($('#alarmSheet').open) $('#alarmSheet').close();
    if ($('#diagSheet').open) $('#diagSheet').close();
    clearTimeout(hudT); clearTimeout(this.sigT);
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
function saveCam(code, name, extra) {
  if (!code) return;
  const list = LS.get('cams', []);
  const i = list.findIndex((c) => c.code === code);
  if (i >= 0) { if (name) list[i].name = name; Object.assign(list[i], extra || {}); }
  else list.unshift(Object.assign({ code, name: name || '' }, extra || {}));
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
  const th = LS.get('theme', 'dark');
  document.querySelectorAll('input[name=theme]').forEach((r) => { r.checked = r.value === th; });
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
$('#btnLocalWatch').onclick = () => parLocalPair();
$('#btnLocalPair').onclick = () => Cam.localPair();
$('#chkDirect').onchange = (e) => Cam.setDirect(e.target.checked);
$('#selAudio').onchange = (e) => Cam.setAudioMode(e.target.value);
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

/* ---------- diagnostika spojení (rodič) ---------- */
let diagT = null, diagPrev = null;
function fmtKbps(bytes, ms) { return Math.round(bytes * 8 / ms) + ' kb/s'; }
async function renderDiag() {
  const pc = Par.local ? Par.pc : Par.call?.peerConnection;
  const rows = [];
  rows.push(['Stav', $('#parStatus').textContent]);
  rows.push(['Obnovení spojení', String(Math.max(0, (Par.reconnects || 1) - 1)) + '×']);
  if (pc) {
    const st = await pc.getStats();
    let pair = null, inA = null, inV = null;
    st.forEach((x) => {
      if (x.type === 'transport' && x.selectedCandidatePairId) pair = st.get(x.selectedCandidatePairId);
      if (x.type === 'inbound-rtp' && x.kind === 'audio') inA = x;
      if (x.type === 'inbound-rtp' && x.kind === 'video') inV = x;
    });
    if (!pair) st.forEach((x) => { if (x.type === 'candidate-pair' && x.nominated && x.state === 'succeeded') pair = x; });
    if (pair) {
      const lc = st.get(pair.localCandidateId), rc = st.get(pair.remoteCandidateId);
      const types = [lc?.candidateType, rc?.candidateType];
      const how = types.includes('relay') ? 'Přes relay server (šifrovaně)' : types.every((t) => t === 'host') ? 'Napřímo, místní síť' : 'Napřímo přes internet';
      rows.push(['Cesta', how]);
      if (pair.currentRoundTripTime != null) rows.push(['Odezva', Math.round(pair.currentRoundTripTime * 1000) + ' ms']);
    }
    const t = performance.now();
    const prev = diagPrev;
    diagPrev = { t, a: inA?.bytesReceived || 0, v: inV?.bytesReceived || 0 };
    const dt = prev ? t - prev.t : 0;
    if (inV) {
      const lost = inV.packetsLost || 0, rec = inV.packetsReceived || 0;
      rows.push(['Video', (inV.frameWidth ? inV.frameWidth + '×' + inV.frameHeight + ', ' : '') + (inV.framesPerSecond ? Math.round(inV.framesPerSecond) + ' fps' : 'bez snímků') +
        (dt ? ', ' + fmtKbps(diagPrev.v - prev.v, dt) : '')]);
      rows.push(['Ztracené pakety', rec + lost ? (100 * lost / (rec + lost)).toFixed(1) + ' %' : '–']);
    }
    if (inA) {
      const flowing = dt ? diagPrev.a - prev.a > 0 : (inA.bytesReceived || 0) > 0;
      rows.push(['Zvuk', (flowing ? 'přichází' : 'NEPŘICHÁZÍ') + (dt ? ', ' + fmtKbps(diagPrev.a - prev.a, dt) : '')]);
    } else rows.push(['Zvuk', 'žádná zvuková stopa']);
  } else rows.push(['Cesta', 'zatím nespojeno']);
  const v = $('#parVideo');
  rows.push(['Přehrávání zvuku', v.muted ? 'ztlumeno v appce' : 'zapnuto']);
  rows.push(['Hladina z mikrofonu', (parseFloat($('#parMeter').style.width) || 0) + ' / 100']);
  const dl = $('#diagList');
  dl.innerHTML = '';
  rows.forEach(([k, val]) => {
    const dt2 = document.createElement('dt'); dt2.textContent = k;
    const dd = document.createElement('dd'); dd.textContent = val;
    if (/NEPŘICHÁZÍ|ztlumeno/.test(val)) dd.className = 'warn';
    dl.append(dt2, dd);
  });
}
function renderDiagLog() {
  const ol = $('#diagLog');
  ol.innerHTML = '';
  (Par.events || []).forEach((e) => {
    const li = document.createElement('li');
    const tm = document.createElement('time');
    tm.textContent = new Date(e.t).toLocaleTimeString('cs-CZ', { hour: '2-digit', minute: '2-digit', second: '2-digit' });
    const sp = document.createElement('span'); sp.textContent = e.m;
    li.append(tm, sp);
    ol.append(li);
  });
}
$('#btnDiag').onclick = () => {
  diagPrev = null;
  renderDiag(); renderDiagLog();
  $('#diagSheet').showModal();
  clearInterval(diagT);
  diagT = setInterval(() => { if ($('#diagSheet').open) renderDiag(); else clearInterval(diagT); }, 1000);
};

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
$('#chkOnDemand').onchange = (e) => {
  Par.cfg.onDemand = e.target.checked; Par.saveCfg();
  $('#peekOpts').classList.toggle('hidden', !Par.cfg.onDemand);
  Par.peekUntil = 0;
  Par.setVideo(Par.cfg.onDemand ? false : LS.get('videoOn', true));
};
$('#selPeek').onchange = (e) => { Par.cfg.peekSec = +e.target.value; Par.saveCfg(); Par.applyVideoUi(); };
$('#chkPeekAlarm').onchange = (e) => { Par.cfg.peekOnAlarm = e.target.checked; Par.saveCfg(); };
$('#btnPeek').onclick = () => Par.peek();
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

document.querySelectorAll('input[name=theme]').forEach((r) => r.addEventListener('change', () => {
  LS.set('theme', r.value);
  applyTheme(r.value);
}));

/* ---------- start ---------- */
applyTheme(LS.get('theme', 'dark'));
renderSaved();
handleHash();
window.addEventListener('hashchange', handleHash);
if ('serviceWorker' in navigator && location.protocol === 'https:') {
  navigator.serviceWorker.register('sw.js').catch((e) => console.warn('SW', e));
}
// pro testy
window.NannyCam = { Cam, Par, normalizeCode, newCode };
