# 🌙 Nanny Cam

Chůvička ze dvou (nebo více) mobilů. Jeden mobil u dítěte vysílá obraz a zvuk, rodiče sledují na svých mobilech. Funguje na Androidu i iPhonu, přímo v prohlížeči nebo jako aplikace přidaná na plochu (PWA). Nic se neinstaluje z obchodu.

## Jak to použít

1. **Mobil u dítěte:** otevři appku → *Tento mobil je u dítěte*. Povol kameru a mikrofon. Dej mobil na nabíječku a zapni 🌙 noční režim (černá obrazovka).
2. **Mobil rodiče:** naskenuj QR kód z kamery fotoaparátem, nebo opiš 12místný kód → *Připojit*. Kamera se uloží, příště stačí ťuknout na *Sledovat*.
3. Připojit se může víc rodičů najednou.

### Funkce
- živý obraz a zvuk, i přes mobilní data (TURN relay)
- upozornění na hluk/pláč: nastavitelný práh a délka, pípnutí, vibrace (Android), notifikace
- upozornění na ztrátu spojení (po 20 s)
- režim *Jen zvuk* pro daného rodiče: kamera mu přestane posílat obraz a šetří data
- *Obraz jen na vyžádání*: běží jen zvuk (≈ 15 MB/h), obraz se ťuknutím zapne na 15 s – 3 min a pak se sám vypne. Při hluku se může ukázat automaticky.
- zesvětlení obrazu v noci, přepnutí přední/zadní kamery, volba kvality
- automatické obnovení spojení po výpadku Wi-Fi/dat nebo restartu kamery

## Omezení webové appky (hlavně iPhone)
- **Mobil u dítěte musí mít appku otevřenou a displej zapnutý.** Appka drží displej rozsvícený, v nočním režimu je černý. Na iPhonu pro jistotu nastav *Nastavení → Displej a jas → Automatický zámek → Nikdy*.
- **Mobil rodiče musí mít appku v popředí**, jinak iOS zvuk i upozornění uspí. Android v pozadí chvíli vydrží, ale spolehlivé to není.
- Notifikace na iPhonu fungují jen v appce přidané na plochu (iOS 16.4+).
- Spotřeba dat: nízká kvalita ≈ 0,15 GB/h, střední ≈ 0,4 GB/h, vysoká ≈ 0,9 GB/h, *Jen zvuk* minimum.

## Soukromí
- Obraz jde přímo mezi mobily (WebRTC) a je vždy šifrovaný. Nikde se neukládá.
- Server PeerJS jen pomůže mobilům se najít (kód kamery a IP adresy), obraz přes něj nejde.
- Když se mobily nedokážou spojit napřímo, jde šifrovaný přenos přes TURN relay. Ten obsah nevidí.
- **Jen přímé spojení** (Nastavení kamery): relay se nepoužije nikdy. Rodičovský mobil se přizpůsobí sám. Mimo domácí Wi-Fi se ale někdy nespojí.
- **Bez internetu (jen doma)**: mobily si navzájem naskenují QR kódy a spojí se jen přes domácí Wi-Fi, bez jakéhokoli serveru. Po výpadku Wi-Fi je potřeba spárovat znovu.
- Kdo zná kód kamery, může se připojit. Kód je náhodný (60 bitů). Když ho chceš zneplatnit, dej na kameře *♻️ Nový kód*.

## Technika
- Čisté HTML/CSS/JS, žádný build. Knihovny jsou ve složce `vendor/` ([PeerJS](https://peerjs.com) 1.5.5, qrcode-generator, jsQR), písmo Nunito (OFL) ve `fonts/`.
- Signalizace: bezplatný cloud `0.peerjs.com`. TURN: výchozí bezplatný od PeerJS. Pro spolehlivější spojení zvenku zadej vlastní TURN v ⚙️ Nastavení (na obou mobilech) nebo v `config.js`.
- Hosting: GitHub Pages (HTTPS je pro kameru povinné).

## Nasazení na GitHub Pages
Settings → Pages → *Deploy from a branch* → `main` / `/ (root)` → Save. Za minutu běží na `https://<uzivatel>.github.io/nanny-cam/`.
