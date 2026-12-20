// Volitelná výchozí konfigurace pro všechny mobily, které appku otevřou.
// iceServers: null = použije se výchozí PeerJS (Google STUN + bezplatný PeerJS TURN).
// Pro vlastní TURN server (spolehlivější spojení přes mobilní data) např.:
// iceServers: [
//   { urls: 'stun:stun.l.google.com:19302' },
//   { urls: ['turn:global.relay.metered.ca:80', 'turn:global.relay.metered.ca:443?transport=tcp'],
//     username: 'TVUJ_USER', credential: 'TVOJE_HESLO' }
// ]
// Pozor: repo je veřejné, takže TURN heslo zde bude vidět. Alternativou je zadat ho
// v appce přes ⚙️ Nastavení (uloží se jen v daném mobilu).
window.NANNYCAM_CONFIG = {
  iceServers: null,
  // PeerJS signalizační server. null = bezplatný cloud 0.peerjs.com
  peerServer: null // např. { host: 'muj-peer.example.com', port: 443, path: '/', secure: true }
};
