/* Mi Consumo — Fase 3: "Modo viaje". Registra cómo manejás (velocidad, tipo de vía, ralentí, arranques y frenadas)
   y lo relaciona con el consumo de cada tanque. Opcional y apagado por defecto. Todo queda en el teléfono. */
'use strict';

/* Umbrales (m/s y m/s²) */
const KMH = 3.6;
const BAND_CITY = 40 / KMH, BAND_HWY = 80 / KMH;          // <40 ciudad · 40-80 avenida · >80 ruta
const START_SPEED = 15 / KMH;                              // empieza un viaje automático
const STOP_SPEED = 2;                                      // detenido
const HARSH_ACC = 3.0, HARSH_BRAKE = -3.5;                 // arranque fuerte / frenada brusca (GPS)
const SENSOR_JERK = 4.0;                                   // movimiento brusco (sensor, sin gravedad)
const END_AFTER_STOP = 4 * 60e3;                           // fin automático tras 4 min detenido
const GAP_SEC = 15;                                       // más de 15 s sin lecturas = la app no estuvo en pantalla
const GAP_CLOSE = 6 * 60e3;                                // si la app estuvo cerrada más de esto, se cierra el viaje

let vBuf = [], lastTrackT = 0, replayMode = null; // replayMode: 'auto' | 'manual' mientras se procesa un viaje grabado por la app Android
let trip = null, tripWatch = null, lastPt = null, stoppedSince = null, wakeLock = null, motionOn = false, charging = null;
const cfg = () => db.tripCfg || (db.tripCfg = { on: false, mode: 'manual', sensor: true });

/* ---------- Ajustes (pantalla Mi auto) ---------- */
function renderTripSettings() {
  const box = $('#trip-settings'); if (!box) return;
  const c = cfg();
  const auto = c.mode === 'auto' || c.mode === 'charging';
  box.innerHTML = `
    <div class="row between center gap10">
      <div class="col gap2"><span class="b6">Modo viaje</span><span class="muted xs">Registrar velocidad, ralentí, arranques y frenadas para estimar el consumo de cada viaje.</span>
      ${NATIVE ? '<span class="xs muted">Registra aunque bloquees el teléfono o uses otras apps.</span>' : '<span class="xs b6 warn-txt">⚠ Solo registra mientras la app está en pantalla. Si pasás a otra app o se apaga la pantalla, ese tramo queda sin registrar.</span>'}</div>
      <button class="toggle ${c.on ? 'on' : ''}" id="tg-trips" role="switch" aria-checked="${c.on}" aria-label="Registrar mis viajes"><span></span></button>
    </div>
    ${c.on ? `
      <div class="row between center gap10">
        <div class="col gap2"><span class="b6 small">Arranque automático</span><span class="muted xs">${NATIVE ? 'Android detecta cuando vas en auto y empieza solo, aunque el teléfono esté bloqueado. Fuera de los viajes no usa el GPS. El botón “Iniciar viaje” sigue disponible.' : 'Empieza y termina solo cuando manejás, mientras la app está en pantalla. El botón “Iniciar viaje” sigue disponible.'}</span></div>
        <button class="toggle ${auto ? 'on' : ''}" id="tg-auto" role="switch" aria-checked="${auto}" aria-label="Arranque automático"><span></span></button>
      </div>
      ${auto ? `<label class="row center gap10 xs muted" style="cursor:pointer"><input type="checkbox" id="tg-charging" ${c.mode === 'charging' ? 'checked' : ''} style="width:20px;height:20px;accent-color:#0B6E5A"> Solo si el teléfono está cargando (en el cargador del auto). Evita registrar Uber o bici.</label>` : ''}
      ${NATIVE ? natSettingsHtml(auto) : ''}
      ${NATIVE ? '' : `<label class="row center gap10 xs muted" style="cursor:pointer"><input type="checkbox" id="tg-sensor" ${c.sensor ? 'checked' : ''} style="width:20px;height:20px;accent-color:#0B6E5A"> Usar el sensor de movimiento (más preciso para arranques y frenadas; teléfono fijo en un soporte)</label>`}
      <span class="muted xs">El recorrido detallado queda solo en este teléfono.${NATIVE ? '' : ' Mientras registra, la pantalla se mantiene encendida: conviene tener el teléfono cargando.'}</span>` : ''}
    ${!NATIVE && /Android/i.test(navigator.userAgent) ? `<div class="card col gap6" style="background:#EAF4F0"><span class="b6 small">¿Usás Android? Instalá la app</span><span class="xs muted">Con la app instalada, los viajes se registran solos aunque bloquees el teléfono. Se descarga directo, sin Google Play.</span><a class="btn2" href="${APK_URL}" style="height:44px;display:flex;align-items:center;justify-content:center;text-decoration:none">Descargar la app para Android</a></div>` : ''}`;
  $('#tg-trips').onclick = () => { c.on = !c.on; if (!c.on) stopTripEngine(true); save(); renderTripSettings(); applyTripMode(); renderTabbars(); };
  const ta = $('#tg-auto'); if (ta) ta.onclick = async () => { c.mode = auto ? 'manual' : 'auto'; save(); renderTripSettings(); applyTripMode(); if (NATIVE && !auto) { await natEnsurePerms(true); natRefresh(true); } };
  const np = $('#nat-perms'); if (np) np.onclick = async () => { await natEnsurePerms(auto); natRefresh(true); };
  const tc = $('#tg-charging'); if (tc) tc.onchange = () => { c.mode = tc.checked ? 'charging' : 'auto'; save(); applyTripMode(); };
  const sen = $('#tg-sensor'); if (sen) sen.onchange = () => { c.sensor = sen.checked; save(); if (trip) setMotion(c.sensor); };
}

/* ---------- Motor de registro ---------- */
function applyTripMode() {
  const c = cfg();
  if (NATIVE) { natConfigure(); renderTripChip(); return; }
  if (!c.on) { stopTripEngine(true); renderTripChip(); return; }
  if (c.mode === 'auto' || c.mode === 'charging') startWatch(); // escucha el GPS esperando que empieces a manejar
  else if (!trip) stopWatch();
  renderTripChip();
}
function startWatch() {
  if (tripWatch != null || !navigator.geolocation) return;
  tripWatch = navigator.geolocation.watchPosition(onTripPos, () => {}, { enableHighAccuracy: true, maximumAge: 1000, timeout: 20000 });
}
function stopWatch() { if (tripWatch != null) { navigator.geolocation.clearWatch(tripWatch); tripWatch = null; } lastPt = null; }
function stopTripEngine(saveTrip) { if (trip) endTrip(saveTrip); stopWatch(); }

function newTrip(t) {
  return { id: 't-' + t + '-' + Math.random().toString(36).slice(2, 5), start: new Date(t).toISOString(), end: null, mode: cfg().mode,
    km: 0, movingSec: 0, idleSec: 0, cityKm: 0, aveKm: 0, hwyKm: 0, citySec: 0, aveSec: 0, hwySec: 0,
    maxKmh: 0, over120Km: 0, starts: 0, hardStarts: 0, hardAccel: 0, hardBrakes: 0, stops: 0, abrupt: 0, kind: null, include: null,
    t0: t, track: [] }; // track: [segundos desde el inicio, lat, lon, velocidad m/s] cada ~2 s (solo en este teléfono)
}
function beginTrip(t) {
  if (NATIVE && !replayMode) { natStart(); return; }
  trip = newTrip(t || Date.now()); stoppedSince = null; lastTrackT = 0;
  startWatch(); keepAwake(true); setMotion(cfg().sensor);
  renderTripChip(); toast('Viaje iniciado. Dejá la app en pantalla para que registre.');
}
function endTrip(keep) {
  if (!trip) return;
  const t = trip; trip = null;
  if (!replayMode) { keepAwake(false); setMotion(false); }
  if (!t.end) t.end = lastPt ? new Date(lastPt.t).toISOString() : new Date().toISOString();
  if (keep && t.km >= 0.3) {
    t.kind = guessKind(t);
    t.include = t.kind === 'auto'; // los viajes que parecen en auto cuentan; el resto, no (se puede cambiar)
    tripVsp(t);
    db.trips.unshift(t); db.trips = db.trips.slice(0, 500);
    db.trips.forEach((x, i) => { if (i >= 30 && x.track) { tripVsp(x); delete x.track; } }); // el recorrido detallado se guarda para los últimos 30 viajes
    if (replayMode) { lastEnded = t; return t; } // lo guarda quien procesa el viaje de la app Android
    save(); if (typeof cloudSoon === 'function') cloudSoon();
    toast(`Viaje guardado: ${fmt(t.km, 1)} km.`);
  }
  if (replayMode) return null;
  if (cfg().mode === 'manual') stopWatch();
  renderTripChip();
  if (current === 'trips') renderTrips();
}
function guessKind(t) {
  const avg = t.movingSec ? t.km / (t.movingSec / 3600) : 0;
  if (t.maxKmh < 14) return 'a pie';
  if (t.maxKmh < 38 && avg < 22) return 'bici';
  return 'auto';
}

function onTripPos(p) {
  const c = cfg();
  const pt = { lat: p.coords.latitude, lon: p.coords.longitude, acc: p.coords.accuracy, t: p.timestamp, v: p.coords.speed };
  if (pt.acc > 50) return; // lectura imprecisa: se descarta
  if (lastPt && pt.t - lastPt.t > GAP_CLOSE && trip) { trip.end = new Date(lastPt.t).toISOString(); endTrip(true); }
  let v = pt.v;
  const dt = lastPt ? (pt.t - lastPt.t) / 1000 : 0;
  const d = lastPt ? distM(lastPt, pt) : 0;
  if ((v == null || isNaN(v)) && dt > 0) v = d / dt;
  if (v == null || isNaN(v)) v = 0;
  pt.v = v;
  // Velocidad suavizada (promedio de las últimas 3 lecturas): el GPS "salta" y falsearía aceleraciones
  vBuf.push(v); if (vBuf.length > 3) vBuf.shift();
  pt.vs = vBuf.reduce((a, b) => a + b, 0) / vBuf.length;

  // Inicio automático
  const autoMode = replayMode ? replayMode === 'auto' : (c.mode === 'auto' || c.mode === 'charging');
  if (!trip && !replayMode && autoMode && v > START_SPEED && (!lastPt || lastPt.v > START_SPEED)) {
    if (c.mode === 'charging' && charging === false) { lastPt = pt; return; }
    beginTrip(lastPt ? lastPt.t : pt.t);
  }
  if (trip && lastPt && dt > 0 && dt < 30) {
    const vAvg = (v + lastPt.v) / 2, km = d / 1000;
    if (vAvg < STOP_SPEED) trip.idleSec += dt;
    else {
      trip.km += km; trip.movingSec += dt;
      if (vAvg < BAND_CITY) { trip.cityKm += km; trip.citySec += dt; }
      else if (vAvg < BAND_HWY) { trip.aveKm += km; trip.aveSec += dt; }
      else { trip.hwyKm += km; trip.hwySec += dt; }
      if (vAvg * KMH > 120) trip.over120Km += km;
    }
    trip.maxKmh = Math.max(trip.maxKmh, v * KMH);
    if (dt >= 0.8 && dt <= 3) { // aceleración entre lecturas cercanas, con velocidad suavizada
      const a = (pt.vs - (lastPt.vs ?? lastPt.v)) / dt;
      const fromStop = lastPt.v < STOP_SPEED && v >= STOP_SPEED;
      if (fromStop) { trip.starts++; if (a > HARSH_ACC) trip.hardStarts++; }
      else if (a > HARSH_ACC) trip.hardAccel++;
      if (a < HARSH_BRAKE) trip.hardBrakes++;
    }
    if (lastPt.v >= STOP_SPEED && v < STOP_SPEED) trip.stops++;
    // Fin automático: detenido un rato
    if (v < STOP_SPEED) { stoppedSince = stoppedSince || pt.t; if (autoMode && pt.t - stoppedSince > END_AFTER_STOP) { trip.end = new Date(stoppedSince).toISOString(); lastPt = pt; endTrip(true); return; } }
    else stoppedSince = null;
    if (pt.t - lastTrackT >= 2000) { trip.track.push([Math.round((pt.t - trip.t0) / 1000), +pt.lat.toFixed(5), +pt.lon.toFixed(5), +pt.vs.toFixed(1)]); lastTrackT = pt.t; }
    if (current === 'home' && !replayMode) renderTripChip();
  }
  lastPt = pt;
}

/* Sensor de movimiento: cuenta sacudones fuertes (arranques, frenadas o curvas bruscas) */
let lastJerk = 0;
function onMotion(e) {
  if (!trip || !e.acceleration) return;
  const a = e.acceleration, m = Math.hypot(a.x || 0, a.y || 0, a.z || 0);
  const now = Date.now();
  if (m > SENSOR_JERK && now - lastJerk > 1500) { trip.abrupt++; lastJerk = now; }
}
function setMotion(on) {
  if (on && !motionOn && 'DeviceMotionEvent' in window) { window.addEventListener('devicemotion', onMotion); motionOn = true; }
  if (!on && motionOn) { window.removeEventListener('devicemotion', onMotion); motionOn = false; }
}
async function keepAwake(on) {
  try {
    if (on && 'wakeLock' in navigator && !wakeLock) { wakeLock = await navigator.wakeLock.request('screen'); wakeLock.addEventListener('release', () => { wakeLock = null; }); }
    if (!on && wakeLock) { await wakeLock.release(); wakeLock = null; }
  } catch (e) { /* sin permiso: sigue igual */ }
}
// La pantalla encendida se pierde al salir de la app: se pide de nuevo al volver
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible' && trip) keepAwake(true); });
if (navigator.getBattery) navigator.getBattery().then((b) => { charging = b.charging; b.addEventListener('chargingchange', () => { charging = b.charging; }); }).catch(() => {});

/* ---------- Indicador en Inicio ---------- */
function renderTripChip() {
  const el = $('#trip-chip'); if (!el) return;
  const c = cfg();
  if (!c.on) { el.innerHTML = ''; return; }
  if (NATIVE) { renderNativeChip(el, c); return; }
  if (trip) {
    const min = Math.round((Date.now() - new Date(trip.start)) / 60000);
    el.innerHTML = `<div class="trip-live"><span class="live-dot"></span><span class="grow col gap2"><span>Viaje en curso · ${fmt(trip.km, 1)} km · ${min} min</span><span class="xs muted">Dejá la app en pantalla mientras manejás</span></span><button class="btn2" id="trip-stop" style="height:40px;padding:0 14px">Terminar</button></div>`;
    $('#trip-stop').onclick = () => endTrip(true);
  } else {
    const auto = c.mode === 'auto' || c.mode === 'charging';
    el.innerHTML = `<button class="trip-start" id="trip-go"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M8 5v14l11-7z"/></svg> Iniciar viaje</button>` +
      (auto ? `<span class="xs muted center-text" style="display:block;margin-top:4px">${c.mode === 'charging' ? 'Arranque automático activado: también empieza solo cuando manejás con el teléfono cargando.' : 'Arranque automático activado: también empieza solo cuando manejás.'}</span>` : '');
    $('#trip-go').onclick = () => beginTrip();
  }
}

/* ---------- ¿En qué auto fue el viaje? ---------- */
const otherCars = () => (typeof db.garage !== 'undefined' && db.garage ? db.garage : []).filter((g) => !g.carMeta.archived);
// Pasa un viaje del auto activo a otro auto (también en la nube, si hay cuenta)
function moveTrip(t, to) {
  const i = db.trips.indexOf(t); if (i < 0) return;
  db.trips.splice(i, 1);
  const copy = Object.assign({}, t);
  to.trips = (to.trips || []).concat([copy]).sort((a, b) => (a.start < b.start ? 1 : -1));
  const direct = typeof user !== 'undefined' && user && typeof sb !== 'undefined' && sb && db.carId && to.carId;
  if (direct) {
    sb.from('trips').update({ car_id: to.carId }).eq('id', t.id).then(({ error }) => { if (error) { copy.up = false; (db.tripTomb = db.tripTomb || []).push(t.id); save(); } });
  } else if (t.up) { copy.up = false; (db.tripTomb = db.tripTomb || []).push(t.id); }
  save(); renderTabbars();
  toast(`Viaje pasado a ${carName(to.car)}.`);
  if (current === 'trip' || current === 'trips') go('trips'); else if (current === 'home') renderHome();
}
let askQueue = [];
function nextAsk() { const t = askQueue.shift(); if (t && db.trips.includes(t)) askTripCar(t, true); }
// Un viaje grabado que incluye paradas largas (dejar el auto, caminar, esperar el colectivo) se separa en tramos
function splitNative(n) {
  const pts = n.points || [], SLOW = 2.8, PAUSE = 5 * 60000, parts = [];
  let cur = [], slowFrom = null, slowIdx = 0;
  const sp = (i) => { const p = pts[i]; if (p[3] >= 0) return p[3]; if (!i) return 0; const q = pts[i - 1]; return distM({ lat: q[1], lon: q[2] }, { lat: p[1], lon: p[2] }) / Math.max(1, (p[0] - q[0]) / 1000); };
  // velocidad suavizada (promedio de ~45 s), para que un salto del GPS no cuente como movimiento
  const win = []; let sum = 0;
  for (let i = 0; i < pts.length; i++) {
    const v = pts[i][4] > 40 ? 0 : sp(i);
    win.push([pts[i][0], v]); sum += v;
    while (win.length && pts[i][0] - win[0][0] > 45000) sum -= win.shift()[1];
    const avg = sum / win.length;
    cur.push(pts[i]);
    if (avg < SLOW) { if (slowFrom == null) { slowFrom = pts[i][0]; slowIdx = cur.length - 1; } }
    else {
      if (slowFrom != null && pts[i][0] - slowFrom >= PAUSE) {
        // cortar: lo anterior a la pausa es un tramo; lo de ahora empieza otro
        const before = cur.slice(0, slowIdx + 1), after = cur.slice(-1);
        if (before.length > 3) parts.push(before);
        cur = after;
      }
      slowFrom = null;
    }
  }
  if (slowFrom != null && cur.length) cur = cur.slice(0, slowIdx + 1); // al final: se descarta la parte quieta o caminando
  if (cur.length > 3) parts.push(cur);
  if (parts.length <= 1) return [Object.assign({}, n, { points: parts[0] || pts })];
  return parts.map((p, k) => ({ id: n.id + '-' + (k + 1), manual: n.manual, departure: k === 0 ? n.departure : null, points: p }));
}
function askTripCar(t, afterTrip) {
  const d = new Date(t.start), others = otherCars();
  const acts = (afterTrip ? [{ label: carName(db.car), primary: true, run: () => {} }] : [])
    .concat(others.map((g) => ({ label: carName(g.car), primary: !afterTrip && others.length === 1, run: () => moveTrip(t, g) })))
    .concat([{ label: 'Otro auto (nuevo)', run: () => { setTimeout(() => newCarForTrip(t), 250); } }])
    .concat(afterTrip ? [{ label: 'Fui de pasajero (colectivo, taxi, Uber…)', run: () => toPassenger(t) }] : [])
    .concat(afterTrip ? [] : [{ label: 'Cancelar' }]);
  if (afterTrip) acts.forEach((a) => { const r = a.run; a.run = () => { const x = r && r(); setTimeout(nextAsk, 400); return x; }; });
  sheet(afterTrip ? '¿En qué auto fue?' : 'Mover el viaje',
    `<p class="small" style="margin:0">Viaje del <span>${shortDate(d.toISOString())}</span> a las ${hhmm(d)} · <span>${fmt(t.km, 1)} km</span>.${afterTrip ? ' Se guardó en ' + esc(carName(db.car)) + '.' : ''}</p>`, acts);
}
function dropTrip(t) {
  db.trips = db.trips.filter((x) => x !== t);
  if (t.up) (db.tripTomb = db.tripTomb || []).push(t.id);
  save(); if (typeof cloudSoon === 'function') cloudSoon(); renderTabbars();
  toast('Viaje descartado.'); if (current === 'home') renderHome(); else if (current === 'trips') renderTrips();
}
// Auto nuevo para un viaje: se crea el auto (queda activo) y el viaje pasa a él
function newCarForTrip(t) {
  const fromKey = db.carMeta.key;
  openNewCar({}, () => {
    const from = db.garage.find((g) => g.carMeta.key === fromKey); if (!from) return;
    const i = from.trips.findIndex((x) => x.id === t.id); if (i < 0) return;
    const tr = from.trips.splice(i, 1)[0];
    if (tr.up) { tr.up = false; (from.tripTomb = from.tripTomb || []).push(tr.id); }
    db.trips = (db.trips || []).concat([tr]).sort((a, b) => (a.start < b.start ? 1 : -1));
    save(); renderTabbars(); if (current === 'home') renderHome(); else go('trips');
  });
}

/* ---------- App Android: el teléfono graba en segundo plano y la app procesa los viajes al abrirse ---------- */
const NATIVE = !!(window.Capacitor && window.Capacitor.isNativePlatform && window.Capacitor.isNativePlatform() && window.Capacitor.nativePromise);
const APK_URL = 'https://github.com/Tydra-HQ/consumo/releases/download/android/MiConsumo.apk';
const nat = (m, o) => window.Capacitor.nativePromise('TripRecorder', m, o || {});
let natStat = null, natPerm = null, natBusy = false, natNewer = false;

function natInit() {
  natRefresh();
  setInterval(() => { if (document.visibilityState === 'visible') natRefresh(); }, 5000);
  // Al volver a la app, el estado anterior puede ser viejo: se muestra "comprobando" hasta tener el actual
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') { natStat = null; if (current === 'home') renderTripChip(); natRefresh(true); }
  });
  // ¿Hay una versión nueva del APK?
  Promise.all([nat('info'), fetch('android-app/version.json', { cache: 'no-store' }).then((r) => r.json())])
    .then(([i, v]) => { natNewer = v.code > (i.versionCode || 0); if (natNewer) { toast('Hay una versión nueva de la app Android. Bajala desde Mis autos.'); renderTripSettings(); } })
    .catch(() => {});
}
async function natRefresh(perms) {
  try {
    const was = natStat && natStat.recording;
    natStat = await nat('status');
    if (perms || !natPerm) natPerm = await nat('permState');
    if (!natStat.recording || !was) await natImport();
    if (current === 'home') renderTripChip();
    if (perms && current === 'car') renderTripSettings();
  } catch (e) { /* el puente nativo no respondió: se reintenta en 5 s */ }
}
function natConfigure() {
  const c = cfg();
  // Bluetooth de cada auto (solo en este teléfono): { mac: clave del auto }
  const btCars = {};
  (typeof allCars === 'function' ? allCars() : []).forEach((e) => { if (e.carMeta && e.carMeta.bt && e.carMeta.bt.mac) btCars[e.carMeta.bt.mac] = e.carMeta.key; });
  nat('configure', { auto: !!c.on && (c.mode === 'auto' || c.mode === 'charging'), chargingOnly: c.mode === 'charging', btCars }).catch(() => {});
}
// Permisos: ubicación + actividad + avisos; "todo el tiempo" y batería sin restricciones para el arranque automático
async function natEnsurePerms(forAuto) {
  natPerm = await nat('permState');
  if (!natPerm.location || !natPerm.activity || !natPerm.notifications) natPerm = await nat('askPerms');
  if (!natPerm.location) { toast('Sin permiso de ubicación no se pueden registrar viajes.'); return false; }
  if (forAuto && !natPerm.background) {
    await new Promise((ok) => sheet('Ubicación “todo el tiempo”',
      '<p class="small" style="margin:0">Para que el viaje empiece solo con el teléfono bloqueado, en la pantalla que se abre elegí <b>Permitir todo el tiempo</b>.</p>',
      [{ label: 'Abrir permisos', primary: true, run: () => nat('askBackground').finally(ok) }, { label: 'Ahora no', run: ok }]));
  }
  if (forAuto && !natPerm.battery) {
    await new Promise((ok) => sheet('Sin límite de batería',
      '<p class="small" style="margin:0">Para que Android no frene la app mientras registra, aceptá que funcione <b>sin restricciones de batería</b>. Solo usa el GPS durante los viajes.</p>',
      [{ label: 'Permitir', primary: true, run: () => nat('askBattery').finally(ok) }, { label: 'Ahora no', run: ok }]));
  }
  return true;
}
async function natStart() {
  if (!(await natEnsurePerms(false))) return;
  await nat('start'); toast('Viaje iniciado. Podés bloquear el teléfono o usar otras apps.');
  natRefresh();
}
// Al guardar una carga se cierra el viaje en curso: lo manejado antes queda en el tanque anterior
function endTripForLoad() {
  if (NATIVE) { if (natStat && natStat.recording) natStop(); return; }
  if (trip) endTrip(true);
}
async function natStop() { await nat('stop'); setTimeout(() => natRefresh(), 1500); }

// Procesa los viajes que grabó el teléfono con el mismo cálculo que la versión web
async function natImport() {
  if (natBusy) return; natBusy = true;
  try {
    const r = await nat('listFinished'), done = [];
    for (const n of (r.trips || [])) {
      if (!db.trips.some((x) => x.id === n.id || x.id.startsWith(n.id + '-'))) {
        const parts = splitNative(n);
        for (const part of parts) {
          const t = await replayNative(part);
          if (!t) continue;
          if (!db.trips.includes(t)) db.trips.push(t);
          // Grabado con el Bluetooth de un auto conectado: va directo a ese auto, sin preguntar
          if (n.car) {
            t.btCar = true;
            const g = n.car !== db.carMeta.key && (db.garage || []).find((x) => x.carMeta.key === n.car);
            if (g) moveTrip(t, g);
            toast(`Viaje guardado en ${carName(g ? g.car : db.car)}: ${fmt(t.km, 1)} km.`);
          } else toast(`Viaje guardado: ${fmt(t.km, 1)} km.`);
        }
      }
      done.push(n.id);
    }
    if (done.length) {
      db.trips.sort((a, b) => (a.start < b.start ? 1 : -1));
      db.trips.forEach((x, i) => { if (i >= 30 && x.track) { tripVsp(x); delete x.track; } });
      save(); if (typeof cloudSoon === 'function') cloudSoon();
      await nat('ack', { ids: done });
      { const auto = db.trips.filter((x) => done.some((id) => x.id === id || x.id.startsWith(id + '-')) && x.mode === 'auto' && x.kind === 'auto' && !x.btCar)
          .sort((a, b) => (a.start < b.start ? -1 : 1));
        // No se pregunta cada vez: se guarda en el auto activo y el inicio muestra un aviso chico para cambiarlo si fue otro
        if (auto.length) {
          const prev = db.tripNote && Date.now() - db.tripNote.t < 864e5 ? db.tripNote.ids : [];
          db.tripNote = { t: Date.now(), ids: prev.concat(auto.map((x) => x.id)) }; save();
        } }
      renderTabbars(); if (current === 'trips') renderTrips(); if (current === 'home') renderHome();
    }
  } catch (e) { /* se reintenta en la próxima actualización */ } finally { natBusy = false; }
}
async function replayNative(n) {
  const pts = (n.points || []).filter((p) => p[4] <= 50);
  if (pts.length < 3) return null;
  const keep = { trip, lastPt, stoppedSince, vBuf, lastTrackT };
  let out = null;
  try {
    replayMode = n.manual ? 'manual' : 'auto'; lastEnded = null;
    trip = newTrip(pts[0][0]); trip.id = n.id; trip.mode = n.manual ? 'manual' : 'auto'; trip.src = 'android';
    lastPt = null; stoppedSince = null; vBuf = []; lastTrackT = 0;
    for (const p of pts) {
      onTripPos({ coords: { latitude: p[1], longitude: p[2], accuracy: p[4], speed: p[3] >= 0 ? p[3] : null }, timestamp: p[0] });
      if (!trip) break; // terminó solo (quedó detenido)
    }
    if (trip) { trip.end = new Date(lastPt ? lastPt.t : pts[pts.length - 1][0]).toISOString(); endTrip(true); }
    out = lastEnded;
  } finally {
    replayMode = null;
    ({ trip, lastPt, stoppedSince, vBuf, lastTrackT } = keep);
  }
  if (out && !n.manual) {
    await addStartEstimate(out, n.departure, pts[0]);
    // lo arrancó la detección "en vehículo" de Android: si se movió a velocidad de vehículo, es un viaje en auto (aunque se haya grabado solo un tramo lento)
    if (out.kind !== 'auto' && (out.maxKmh >= 14 || out.estStart)) { out.kind = 'auto'; out.include = true; }
  }
  return out;
}
// Tramo inicial: desde donde estabas quieto hasta que el teléfono detectó el auto (camino más probable por calles)
async function addStartEstimate(t, dep, p0) {
  if (!dep || dep.lat == null || dep.t == null) return;
  let sec = (p0[0] - dep.t) / 1000;
  if (sec < 15 || sec > 20 * 60) return;
  const straight = distM({ lat: dep.lat, lon: dep.lon }, { lat: p0[1], lon: p0[2] }) / 1000;
  if (straight < 0.1 || straight > 15) return;
  let km = straight * 1.3;
  try {
    const ctl = new AbortController(); setTimeout(() => ctl.abort(), 6000);
    const r = await fetch(`https://router.project-osrm.org/route/v1/driving/${dep.lon},${dep.lat};${p0[2]},${p0[1]}?overview=false`, { signal: ctl.signal });
    const j = await r.json(); if (j.routes && j.routes[0] && j.routes[0].distance > 0) km = j.routes[0].distance / 1000;
  } catch (e) { /* sin conexión: queda la línea recta × 1,3 */ }
  let s2 = sec;
  const kmh = km / (sec / 3600);
  if (kmh < 10) return;            // demasiado lento para ir en auto (caminaba o esperaba): no se estima
  if (kmh > 60) s2 = km / 30 * 3600; // el tiempo no cierra: se toma ciudad a 30 km/h
  if (km > 5) return;              // un arranque no detectado nunca es tan largo
  t.estStart = { km: +km.toFixed(2), sec: Math.round(s2), lat: +dep.lat.toFixed(5), lon: +dep.lon.toFixed(5) };
  sec = s2;
  dep = Object.assign({}, dep, { t: p0[0] - s2 * 1000 });
  t.km += km; t.movingSec += sec;
  t.start = new Date(dep.t).toISOString();
  t.vsp = null; tripVsp(t);
}
let lastEnded = null;

function natSettingsHtml(auto) {
  const p = natPerm, miss = [];
  if (p) {
    if (!p.location) miss.push('ubicación');
    if (auto && !p.background) miss.push('ubicación “todo el tiempo”');
    if (auto && !p.activity) miss.push('actividad física');
    if (!p.notifications) miss.push('notificaciones');
    if (auto && !p.battery) miss.push('batería sin restricciones');
  }
  return (miss.length ? `<div class="col gap6"><span class="xs b6 warn-txt">⚠ Falta permitir: ${miss.join(', ')}.</span><button class="btn2" id="nat-perms" style="height:40px">Revisar permisos</button></div>` : '') +
    (natNewer ? `<a class="btn2" href="${APK_URL}" style="height:44px;display:flex;align-items:center;justify-content:center;text-decoration:none">Hay una versión nueva de la app: descargar</a>` : '');
}
function renderNativeChip(el, c) {
  if (natNewer && !document.getElementById('apk-new')) {
    const b = document.createElement('a'); b.id = 'apk-new'; b.className = 'card row center gap10'; b.href = APK_URL;
    b.style.cssText = 'text-decoration:none;color:inherit;background:#FFF4DE;margin-bottom:10px';
    b.innerHTML = '<span class="grow col gap2"><span class="b6 small">Hay una versión nueva de la app</span><span class="xs muted">Tocá para descargarla e instalala encima: no se pierde nada.</span></span><span class="b6 small" style="color:var(--green)">Descargar</span>';
    el.parentNode.insertBefore(b, el);
  }
  const st = natStat;
  if (!st) { el.innerHTML = '<div class="trip-live" style="opacity:.7"><span class="grow small muted">Comprobando si hay un viaje en curso…</span></div>'; return; }
  if (st && st.recording) {
    const min = Math.max(0, Math.round((Date.now() - st.startT) / 60000));
    el.innerHTML = `<div class="trip-live"><span class="live-dot"></span><span class="grow col gap2"><span>Viaje en curso · <span>${fmt(st.km, 1)} km</span> · <span>${min} min</span></span><span class="xs muted">Sigue registrando aunque bloquees el teléfono</span></span><button class="btn2" id="trip-stop" style="height:40px;padding:0 14px">Terminar</button></div>`;
    $('#trip-stop').onclick = () => natStop();
    return;
  }
  const auto = c.mode === 'auto' || c.mode === 'charging';
  el.innerHTML = `<button class="trip-start" id="trip-go"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M8 5v14l11-7z"/></svg> Iniciar viaje</button>` +
    (auto ? `<span class="xs muted center-text" style="display:block;margin-top:4px">${c.mode === 'charging' ? 'Arranque automático: empieza solo cuando vas en auto con el teléfono cargando, aunque esté bloqueado.' : 'Arranque automático: empieza solo cuando vas en auto, aunque el teléfono esté bloqueado.'}</span>` : '');
  $('#trip-go').onclick = () => natStart();
}

/* ---------- Evaluación ---------- */
function aggregate(list) {
  const s = { n: list.length, km: 0, movingSec: 0, idleSec: 0, cityKm: 0, aveKm: 0, hwyKm: 0, over120Km: 0, starts: 0, hardStarts: 0, hardAccel: 0, hardBrakes: 0, abrupt: 0, maxKmh: 0 };
  list.forEach((t) => { for (const k in s) if (k !== 'n' && k !== 'maxKmh') s[k] += t[k] || 0; s.maxKmh = Math.max(s.maxKmh, t.maxKmh); });
  return s;
}
// Puntaje 0-100: parte de 100 y descuenta por eventos cada 100 km, ralentí y exceso de velocidad
function score(s) {
  if (s.km < 1) return null;
  const per100 = (x) => x / s.km * 100;
  const idlePct = s.idleSec / Math.max(1, s.idleSec + s.movingSec) * 100;
  let p = 100 - Math.min(35, per100(s.hardStarts + s.hardAccel) * 1) - Math.min(30, per100(s.hardBrakes) * 1.5) - Math.min(10, per100(s.abrupt) * 0.3)
    - Math.min(15, Math.max(0, idlePct - 10) * 0.5) - Math.min(10, (s.over120Km / s.km * 100) * 0.3);
  return Math.max(0, Math.min(100, Math.round(p)));
}
function tips(s) {
  const out = [], per100 = (x) => x / s.km * 100;
  if (per100(s.hardStarts + s.hardAccel) > 10) out.push('Arrancá más suave: muchas aceleraciones fuertes.');
  if (per100(s.hardBrakes) > 8) out.push('Anticipá las frenadas: dejá rodar el auto antes de frenar.');
  const idle = s.idleSec / Math.max(1, s.idleSec + s.movingSec);
  if (idle > 0.2) out.push('Mucho tiempo detenido con el motor en marcha: el ralentí gasta sin avanzar.');
  if (s.over120Km / s.km > 0.1) out.push('Por encima de 120 km/h el consumo sube mucho.');
  if (!out.length) out.push('¡Manejo parejo! Seguí así.');
  return out;
}
const pct = (a, b) => (b ? Math.round(a / b * 100) : 0);
function bandBar(s) {
  const tot = s.cityKm + s.aveKm + s.hwyKm || 1;
  return `<div class="bands" role="img" aria-label="Ciudad ${pct(s.cityKm, tot)} %, avenida ${pct(s.aveKm, tot)} %, ruta ${pct(s.hwyKm, tot)} %">
    <i style="width:${s.cityKm / tot * 100}%;background:#E8A33D"></i><i style="width:${s.aveKm / tot * 100}%;background:#5BA48F"></i><i style="width:${s.hwyKm / tot * 100}%;background:#0B6E5A"></i></div>
    <div class="row between xs muted"><span><b style="color:#E8A33D">■</b> Ciudad ${pct(s.cityKm, tot)} %</span><span><b style="color:#5BA48F">■</b> Avenida ${pct(s.aveKm, tot)} %</span><span><b style="color:#0B6E5A">■</b> Ruta ${pct(s.hwyKm, tot)} %</span></div>`;
}
// Qué parte de los km de un tanque quedó registrada en viajes (los que cuentan)
function coverage(from, to, tankKm) {
  const km = tripsInRange(from, to).filter((t) => t.kind === 'auto').reduce((a, t) => a + t.km, 0);
  return { km, total: tankKm || null, pct: tankKm ? Math.min(100, Math.round(km / tankKm * 100)) : null };
}
const covTxt = (c) => (c.total ? `<span>${fmt(c.km, 0)} de ${fmt(c.total, 0)} km en viajes (${c.pct} %)</span>` : `<span>${fmt(c.km, 0)} km en viajes</span>`);
const tripsInRange = (from, to) => db.trips.filter((t) => t.include && t.start >= from && t.start < to);
// Línea para la pantalla de resultado: cómo se manejó mientras se usaba ese combustible
function tankDrivingLine(seg) {
  if (!db.trips || !db.trips.length) return '';
  const s = aggregate(tripsInRange(seg.fromDate, seg.date));
  if (s.km < 5) return '';
  const e = estKml(tripsInRange(seg.fromDate, seg.date));
  return `<span class="xs center-text" style="color:#CDE9E0">🚗 Puntaje de manejo ${score(s) ?? '—'}/100${e ? `<br>Tus viajes estimaban ${fmt(e, 1)} km/l: ${diffTxt(e, seg.kml)} vs. el real` : ''}</span>`;
}

/* ---------- Consumo estimado por viaje ----------
   Modelo: tu rendimiento promedio (K) ajustado por tipo de vía, ralentí y estilo.
   Ciudad rinde ~20 % menos que K, ruta ~12 % más; >120 km/h ~10 % menos; ralentí ≈ 0,8 l/h;
   cada arranque fuerte / frenada brusca cada 100 km suma ~0,5 % (tope 10 %).
   Al cerrar cada tanque se compara con el real y se calibra (promedio de los últimos 5 tanques). */
const baseK = () => summary(segments()).kml || 10;
/* Consumo instantáneo con "potencia específica del vehículo" (VSP, modelo de la EPA de EE. UU.):
   VSP [kW/t] = v·(1,1·a + 0,132) + 0,000302·v³   → energía para acelerar, rodar y vencer el aire.
   Combustible [ml/s] ≈ 0,22 (ralentí, ~0,8 l/h) + 0,16 · VSP positiva. Luego se escala a TU rendimiento real. */
// Huecos del recorrido: ratos en que la app no estuvo en pantalla (sin lecturas del GPS)
function gapsOf(track) {
  const g = [];
  for (let i = 1; i < (track || []).length; i++) {
    const a = track[i - 1], b = track[i];
    if (b[0] - a[0] > GAP_SEC) g.push({ t0: a[0], t1: b[0], la0: a[1], lo0: a[2], la1: b[1], lo1: b[2], km: distM({ lat: a[1], lon: a[2] }, { lat: b[1], lon: b[2] }) / 1000 });
  }
  return g;
}
function trackSeries(track) {
  const out = []; let ml = 0, m = 0;
  for (let i = 1; i < (track || []).length; i++) {
    const [t0, la0, lo0, v0] = track[i - 1], [t1, la1, lo1, v1] = track[i];
    const dt = t1 - t0; if (dt <= 0 || dt > GAP_SEC) continue; // hueco: la app no estaba en pantalla
    const v = (v0 + v1) / 2, a = (v1 - v0) / dt, d = distM({ lat: la0, lon: lo0 }, { lat: la1, lon: lo1 });
    const vsp = v * (1.1 * a + 0.132) + 0.000302 * v * v * v;
    const f = (0.22 + 0.16 * Math.max(0, vsp)) * dt; // ml en este tramo
    ml += f; m += d;
    out.push({ t: t1, v, d, ml: f, la0, lo0, la1, lo1 });
  }
  return { km: m / 1000, liters: ml / 1000, pts: out };
}
// Referencia fija: lo que da el modelo en un recorrido "típico" (ciudad con semáforos + avenida + ruta).
// Cada viaje se compara contra ese recorrido típico y se lleva a TU km/l real; las cargas de combustible
// después corrigen cualquier sesgo (calibración).
let _ref = null;
function vspRef() {
  if (_ref) return _ref;
  const tr = []; let t = 0, x = 0, v = 0;
  const go = (target, acc, secs) => { // acelera/frena hasta target y lo mantiene secs segundos
    while (Math.abs(v - target) > 0.01) { v = v < target ? Math.min(target, v + acc * 2) : Math.max(target, v - 1.5 * 2); x += v * 2; t += 2; tr.push([t, -34 - x / 111000, -58, v]); }
    for (let i = 0; i < secs / 2; i++) { x += v * 2; t += 2; tr.push([t, -34 - x / 111000, -58, v]); }
  };
  tr.push([0, -34, -58, 0]);
  for (let i = 0; i < 6; i++) { go(11, 1.2, 20); go(0, 1, 16); } // ciudad: hasta 40 km/h y semáforo
  go(17, 1, 120); go(0, 1, 10);                                   // avenida a 60 km/h
  go(28, 0.9, 300); go(0, 1, 6);                                  // ruta a 100 km/h
  const sres = trackSeries(tr);
  _ref = sres.km / sres.liters;
  return _ref;
}
// Litros del modelo instantáneo × referencia (no depende de tu rendimiento): se guarda en el viaje
// para poder estimar aunque el recorrido ya no esté (viajes viejos o vistos desde otro dispositivo)
function tripVsp(t) {
  if (t.vsp == null && t.track && t.track.length > 3) { const s = trackSeries(t.track), ref = vspRef(); if (s.liters > 0 && ref) t.vsp = +(s.liters * ref).toFixed(4); }
  return t.vsp;
}
function rawLiters(t) {
  const K = baseK();
  const v = tripVsp(t);
  const startL = t.estStart ? t.estStart.km / (K * 0.75) : 0; // arranque en frío, en ciudad: ~25 % más que tu promedio
  if (v) return v / K + startL;
  const hwyNormal = Math.max(0, t.hwyKm - (t.over120Km || 0));
  let l = t.cityKm / (K * 0.8) + t.aveKm / K + hwyNormal / (K * 1.12) + (t.over120Km || 0) / (K * 0.9) + t.idleSec / 3600 * 0.8;
  const ev = t.km ? (t.hardStarts + t.hardAccel + t.hardBrakes) / t.km * 100 : 0;
  return l * (1 + Math.min(0.10, ev * 0.005)) + startL;
}
let _cal = null;
function calibration() {
  if (_cal && Date.now() - _cal.t < 1500) return _cal.v;
  const v = calibrationNow(); _cal = { t: Date.now(), v }; return v;
}
function calibrationNow() {
  const ratios = [];
  for (const g of segments()) {
    const list = tripsInRange(g.fromDate, g.date), km = list.reduce((a, t) => a + t.km, 0);
    if (km < g.km * 0.5) continue; // pocos viajes registrados en ese tanque: no sirve para calibrar
    const raw = list.reduce((a, t) => a + rawLiters(t), 0);
    if (raw > 0) ratios.push(g.kml / (km / raw));
  }
  const last = ratios.slice(-5);
  return last.length ? last.reduce((a, b) => a + b, 0) / last.length : 1;
}
// km/l estimado para un conjunto de viajes
function estKml(list) {
  const km = list.reduce((a, t) => a + t.km, 0), raw = list.reduce((a, t) => a + rawLiters(t), 0);
  return km > 0 && raw > 0 ? (km / raw) * calibration() : null;
}
function recentPpl() {
  if (!db.loads.length) return null;
  const since = Date.now() - 30 * 864e5;
  let r = db.loads.filter((l) => new Date(l.date).getTime() >= since);
  if (!r.length) r = [db.loads.slice().sort((a, b) => new Date(b.date) - new Date(a.date))[0]];
  return r.reduce((a, l) => a + l.total, 0) / r.reduce((a, l) => a + l.liters, 0);
}
const diffTxt = (est, real) => { const d = (est / real - 1) * 100; return Math.abs(d) < 1 ? 'casi exacto' : (d > 0 ? '+' : '−') + fmt(Math.abs(d), 0) + ' %'; };

/* ---------- Pantalla "Mis viajes" ---------- */
// Viajes como pasajero (colectivo, taxi, Uber…): quedan aparte, sin auto y sin contar en ningún consumo
let tripSrc = 'car';
const passTrips = () => (db.passTrips = db.passTrips || []);
const srcTrips = () => (tripSrc === 'pass' ? passTrips() : db.trips);
function toPassenger(t) {
  db.trips = db.trips.filter((x) => x !== t);
  if (t.up) (db.tripTomb = db.tripTomb || []).push(t.id);
  passTrips().push(Object.assign({}, t, { include: false, kind: 'pasajero', up: false }));
  db.passTrips.sort((a, b) => (a.start < b.start ? 1 : -1));
  save(); if (typeof cloudSoon === 'function') cloudSoon(); renderTabbars();
  toast('Pasado a viajes como pasajero.');
  if (current === 'trip' || current === 'trips') go('trips'); else if (current === 'home') renderHome();
}
function fromPassenger(t) {
  db.passTrips = passTrips().filter((x) => x !== t);
  db.trips.push(Object.assign({}, t, { include: true, kind: 'auto', up: false }));
  db.trips.sort((a, b) => (a.start < b.start ? 1 : -1));
  save(); if (typeof cloudSoon === 'function') cloudSoon();
  toast(`Pasado a ${carName(db.car)}.`); tripSrc = 'car'; go('trips');
}
function carPicker() {
  const cars = [db].concat(otherCars()), np = passTrips().length;
  if (cars.length < 2 && !np) return '';
  return `<div class="car-pick" role="tablist" aria-label="Auto"><button role="tab" aria-selected="${tripSrc === 'all'}" class="${tripSrc === 'all' ? 'on' : ''}" data-carkey="__all">Todos</button>${cars.map((e, i) => {
    const on = tripSrc === 'car' && i === 0;
    return `<button role="tab" aria-selected="${on}" class="${on ? 'on' : ''}" data-carkey="${esc(e.carMeta.key)}">${esc(carName(e.car))}</button>`;
  }).join('')}${np ? `<button role="tab" aria-selected="${tripSrc === 'pass'}" class="${tripSrc === 'pass' ? 'on' : ''}" data-carkey="__pass">🚌 Como pasajero</button>` : ''}</div>`;
}
function bindCarPicker(root, then) {
  const pick = root.querySelector('.car-pick'), on = pick && pick.querySelector('.on');
  if (on) pick.scrollLeft = Math.max(0, on.offsetLeft - (pick.clientWidth - on.offsetWidth) / 2);
  root.querySelectorAll('[data-carkey]').forEach((b) => b.onclick = () => {
    const k = b.dataset.carkey;
    if (k === '__pass') tripSrc = 'pass';
    else if (k === '__all') tripSrc = 'all';
    else { tripSrc = 'car'; if (k !== db.carMeta.key) switchToCar(k); }
    then();
  });
}
function renderTrips() {
  const body = $('#trips-body');
  const c = cfg();
  if (tripSrc === 'all') {
    // Todos los viajes juntos, con una marca de qué auto (o pasajero) fue cada uno
    const cars = [db].concat(otherCars()), rows = [];
    cars.forEach((e, ci) => (e.trips || []).forEach((t) => rows.push({ t, key: e.carMeta.key, ci, name: e.car.model || e.car.brand || carName(e.car) })));
    passTrips().forEach((t) => rows.push({ t, key: '__pass', ci: -1, name: 'Pasajero' }));
    rows.sort((a, b) => (a.t.start < b.t.start ? 1 : -1));
    body.innerHTML = carPicker() + `<div class="row between baseline"><h2 class="h2">Todos los viajes</h2><span class="muted xs">${rows.length} viajes</span></div>` +
      (rows.length ? `<div class="card trows">${rows.slice(0, 120).map((r) => tripRow(r.t, r)).join('')}</div>` : '<div class="empty">Todavía no hay viajes registrados.</div>');
    bindCarPicker(body, renderTrips);
    body.querySelectorAll('[data-topen]').forEach((b) => b.onclick = () => {
      const k = b.dataset.src;
      if (k === '__pass') tripSrc = 'pass'; else { tripSrc = 'car'; if (k !== db.carMeta.key) switchToCar(k, true); }
      tripView = b.dataset.topen; go('trip');
    });
    return;
  }
  if (tripSrc === 'pass') {
    const pl = passTrips();
    body.innerHTML = carPicker() + `<div class="row between baseline"><h2 class="h2">Como pasajero</h2><span class="muted xs">No cuentan en ningún auto</span></div>` +
      (pl.length ? `<div class="card trows">${pl.slice(0, 80).map((t) => tripRow(t)).join('')}</div>` : '<div class="empty">No hay viajes como pasajero.</div>');
    bindCarPicker(body, renderTrips); bindTripRows(body);
    return;
  }
  if (!db.trips.length) {
    body.innerHTML = carPicker() + `<div class="empty">${c.on ? 'Todavía no hay viajes registrados.' : 'El modo viaje está apagado. Activalo en Mi auto → Modo viaje.'}</div>`;
    bindCarPicker(body, renderTrips);
    return;
  }
  // Por tanque: viajes incluidos entre una carga llena y la siguiente
  const segs = segments().slice().reverse();
  const cur = currentTankId(), curLoad = db.loads.find((l) => l.id === cur);
  const tanks = [];
  if (curLoad) tanks.push({ label: 'Tanque actual (en uso)', from: curLoad.date, to: '9999', kml: null });
  segs.slice(0, 6).forEach((g) => tanks.push({ label: `${esc(g.fromName)} · ${shortDate(g.fromDate)}`, from: g.fromDate, to: g.date, kml: g.kml, km: g.km }));
  const tankHtml = tanks.map((tk, i) => {
    const s = aggregate(tripsInRange(tk.from, tk.to));
    if (s.km < 1) return '';
    const sc = score(s), e = estKml(tripsInRange(tk.from, tk.to));
    return `<div class="card col gap4">
      <div class="row between center gap8"><span class="b6 small ellipsis">${tk.label}</span>${tk.kml ? `<span class="b6" style="flex-shrink:0">${fmt(tk.kml, 1)} km/l</span>` : '<span class="muted xs">midiendo…</span>'}</div>
      ${e ? (tk.kml ? `<span class="small">Estimado por tus viajes: <b>${fmt(e, 1)} km/l</b> · real ${fmt(tk.kml, 1)} (${diffTxt(e, tk.kml)})</span>`
        : `<span class="small">Estimado hasta ahora: <b>${fmt(e, 1)} km/l</b> · se compara en la próxima carga</span>`) : ''}
      <span class="small">📏 ${covTxt(coverage(tk.from, tk.to, tk.km))}</span>
      <span class="muted xs"><span>puntaje ${sc ?? '—'}/100</span> · <span>${s.hardStarts + s.hardAccel} arranques fuertes</span> · <span>${s.hardBrakes} frenadas bruscas</span></span>
      ${i === 0 ? tips(s).map((t) => `<span class="xs">💡 ${t}</span>`).join('') : ''}
    </div>`;
  }).join('');
  const list = db.trips.slice(0, 80).map((t) => tripRow(t)).join('');
  body.innerHTML = carPicker() + `<div class="row between baseline"><h2 class="h2">Viajes</h2><span class="muted xs">Tocá un viaje para ver el detalle</span></div><div class="card trows">${list}</div>` +
    (tankHtml ? `<h2 class="h2">Por tanque</h2>${tankHtml}` : '');
  bindCarPicker(body, renderTrips);
  bindTripRows(body);
}
const KIND_ICON = { bici: '🚲', 'a pie': '🚶', pasajero: '🚌' };
const hhmm = (d) => String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0');
// Una fila (máx. dos líneas) por viaje; toda la fila abre el detalle
const CAR_COLORS = ['#0B6E5A', '#8E5BD6', '#E8A33D', '#3B82C4', '#C0504D'];
function carBadge(src) {
  if (!src) return '';
  if (src.ci < 0) return '<span class="cbadge pas">🚌</span>';
  const short = src.name.split(' ')[0];
  return `<span class="cbadge" style="background:${CAR_COLORS[src.ci % CAR_COLORS.length]}">${esc(short.slice(0, 10))}</span>`;
}
function tripRow(t, src) {
  const d = new Date(t.start), min = Math.max(1, Math.round((new Date(t.end) - d) / 60000));
  const e = t.kind === 'auto' ? estKml([t]) : null, l = e ? t.km / e : null, ppl = recentPpl();
  const sc = score(aggregate([t])), pause = t.track && gapsOf(t.track).length;
  const pas = t.kind === 'pasajero';
  return `<button class="trow ${t.include || pas ? '' : 'trip-off'}" data-topen="${t.id}"${src ? ` data-src="${esc(src.key)}"` : ''}>
    <span class="col gap2 grow" style="min-width:0">
      <span class="t ellipsis">${src ? carBadge(src) : (KIND_ICON[t.kind] ? KIND_ICON[t.kind] + ' ' : '')}<span>${shortDate(d.toISOString())}</span> · ${hhmm(d)}<span class="tkm"> · <span>${fmt(t.km, 1)} km</span> · <span>${min} min</span></span></span>
      <span class="s ellipsis">${l ? `<span>${fmt(l, 1)} l</span> · ` : ''}${l && ppl ? money(l * ppl) + ' · ' : ''}<span>máx. ${Math.round(t.maxKmh)} km/h</span>${pause ? ' · <span>⚠ con pausas</span>' : ''}</span>
    </span>
    <span class="col gap2" style="align-items:flex-end;flex-shrink:0"><span class="v">${e ? fmt(e, 1) : '—'}<small> km/l</small></span><span class="xs muted">${pas ? '<span>pasajero</span>' : t.include ? (sc != null ? `<span>${sc} pts</span>` : '') : '<span>no cuenta</span>'}</span></span>
    <svg class="chev" viewBox="0 0 24 24" aria-hidden="true"><path d="M9 6l6 6-6 6"/></svg>
  </button>`;
}
function bindTripRows(root) {
  const fromHome = root.id === 'home-trips';
  root.querySelectorAll('[data-topen]').forEach((b) => b.onclick = () => { if (fromHome) tripSrc = 'car'; tripView = b.dataset.topen; go('trip'); });
}

/* ---------- Inicio: el consumo de los viajes, junto con el de los tanques ---------- */
const autoTrips = () => (db.trips || []).filter((t) => t.include && t.kind === 'auto');
function tripHero() {
  const list = autoTrips();
  if (!list.length) return null;
  const last = list[0], e = estKml([last]), d = new Date(last.start);
  const segs = segments(), lastSeg = segs[segs.length - 1];
  const curLoad = db.loads.find((l) => l.id === currentTankId());
  const curEst = curLoad ? estKml(tripsInRange(curLoad.date, '9999')) : null;
  return `
    <div class="row between center gap8"><span class="lbl">Último viaje</span><span class="lbl"><span>${shortDate(d.toISOString())}</span> · ${hhmm(d)}</span></div>
    <div class="row baseline gap12" style="flex-wrap:wrap">
      <div class="row baseline gap6"><span class="big">${e ? fmt(e, 1) : '—'}</span><span class="unit">km/l</span></div>
      <span class="lbl"><span>${fmt(last.km, 1)} km</span>${e ? ` · <span>${fmt(last.km / e, 1)} l</span>` : ''}</span>
    </div>
    <div class="hkpis">
      <div class="col gap2"><span class="lbl">Tanque actual</span><b>${curEst ? '≈ ' + fmt(curEst, 1) + ' km/l' : '—'}</b>${curLoad ? `<span class="lbl xs">${covTxt(coverage(curLoad.date, '9999'))}</span>` : ''}</div>
      <div class="col gap2"><span class="lbl">Último tanque</span><b>${lastSeg ? fmt(lastSeg.kml, 1) + ' km/l' : '—'}</b>${lastSeg ? `<span class="lbl xs">${covTxt(coverage(lastSeg.fromDate, lastSeg.date, lastSeg.km))}</span>` : ''}</div>
    </div>
    ${heroChart(list, segs, curLoad, curEst)}
    <div class="row gap12 hleg"><span><i style="background:#F2B85B"></i> Viajes (estimado)</span><span><i style="background:#fff"></i> Tanques (real)</span>${curEst ? '<span><i class="dash"></i> Tanque actual</span>' : ''}</div>`;
}
// Cada tanque es un tramo del gráfico: su línea horizontal (km/l real; el actual, estimado y punteado)
// y debajo, repartidos a lo ancho, los viajes que se hicieron con ese combustible.
function heroChart(list, segs, curLoad, curEst) {
  const groups = segs.slice(-4).map((g) => ({ from: g.fromDate, to: g.date, v: g.kml, real: true, km: g.km }));
  if (curLoad) groups.push({ from: curLoad.date, to: '9999', v: curEst, real: false });
  if (!groups.length) groups.push({ from: '0000', to: '9999', v: null, real: false });
  groups.forEach((g) => {
    g.trips = list.filter((t) => t.start >= g.from && t.start < g.to).reverse()
      .map((t) => ({ t, v: estKml([t]) })).filter((p) => p.v && p.v > 2 && p.v < 45).slice(-15);
  });
  const vals = [];
  groups.forEach((g) => { if (g.v) vals.push(g.v); g.trips.forEach((p) => vals.push(p.v)); });
  if (vals.length < 2) return '';
  const W = 350, H = 118, L0 = 24, R0 = 4, T = 8, B = 22, GAP = 8;
  const lo = Math.floor(Math.min(...vals) - 0.5), hi = Math.ceil(Math.max(...vals) + 0.5);
  const y = (v) => (T + (hi - v) / (hi - lo) * (H - T - B)).toFixed(1);
  // Ancho de cada tramo según cuántos viajes tiene (los tanques sin viajes quedan angostos)
  const wt = groups.map((g) => 1.5 + g.trips.length), tot = wt.reduce((a, b) => a + b, 0);
  const usable = W - L0 - R0 - GAP * (groups.length - 1);
  let x0 = L0, out = '';
  groups.forEach((g, k) => {
    const w = usable * wt[k] / tot, x1 = x0 + w;
    if (k) out += `<line x1="${(x0 - GAP / 2).toFixed(1)}" x2="${(x0 - GAP / 2).toFixed(1)}" y1="${T}" y2="${H - B}" stroke="rgba(255,255,255,.12)"/>`;
    if (g.v) out += `<line x1="${x0.toFixed(1)}" x2="${x1.toFixed(1)}" y1="${y(g.v)}" y2="${y(g.v)}" stroke="#fff" stroke-width="${g.real ? 3 : 2}" stroke-linecap="round"${g.real ? '' : ' stroke-dasharray="5 5" opacity=".85"'}/>`;
    const n = g.trips.length, px = (i) => (x0 + w * (i + 0.5) / n).toFixed(1);
    if (n > 1) out += `<polyline points="${g.trips.map((p, i) => px(i) + ',' + y(p.v)).join(' ')}" fill="none" stroke="#F2B85B" stroke-width="2" stroke-linejoin="round" opacity=".9"/>`;
    out += g.trips.map((p, i) => `<circle cx="${px(i)}" cy="${y(p.v)}" r="3" fill="#F2B85B"/>`).join('');
    const pc = g.real && g.trips.length ? coverage(g.from, g.to, g.km).pct : null;
    const lab = g.real ? shortDate(g.from) + (pc != null && w > 70 ? ' · ' + pc + ' %' : '') : 'actual';
    if (w > 34) out += `<text x="${((x0 + x1) / 2).toFixed(1)}" y="${H - 6}" font-size="9" fill="#CDE9E0" text-anchor="middle">${lab}</text>`;
    x0 = x1 + GAP;
  });
  const grid = [lo, hi].map((v) => `<line x1="${L0}" x2="${W}" y1="${y(v)}" y2="${y(v)}" stroke="rgba(255,255,255,.15)"/><text x="${L0 - 4}" y="${+y(v) + 3}" font-size="9" fill="#CDE9E0" text-anchor="end">${v}</text>`).join('');
  return `<svg class="hchart" viewBox="0 0 ${W} ${H}" role="img" aria-label="Consumo de cada tanque y de los viajes hechos con ese combustible">${grid}${out}</svg>`;
}
// Bloque "Últimos viajes" de Inicio (o la invitación a activar el modo viaje)
function renderHomeTrips() {
  const box = $('#home-trips'); if (!box) return false;
  const c = cfg();
  if (!c.on && !(db.trips || []).length) {
    box.innerHTML = `<div class="card col gap8"><span class="b6">Medí el consumo de cada viaje</span>
      <span class="muted small">Usás el auto todos los días y cargás cada tanto: con el modo viaje ves cuánto gastó cada viaje, sin esperar a la próxima carga.</span>
      <button class="btn2" id="trips-on" style="height:44px">Activar modo viaje</button></div>`;
    $('#trips-on').onclick = () => { c.on = true; save(); applyTripMode(); renderHome(); };
    return false;
  }
  const list = db.trips.slice(0, 3);
  // Aviso de viajes nuevos guardados en el auto activo (por si fue otro auto)
  const note = db.tripNote && Date.now() - db.tripNote.t < 864e5 ? db.trips.filter((t) => db.tripNote.ids.includes(t.id)) : [];
  if (db.tripNote && !note.length) { delete db.tripNote; save(); }
  const noteHtml = note.length ? `<div class="card row center gap10" id="trip-note" style="padding:10px 14px">
      <span class="grow small">${note.length === 1 ? '1 viaje nuevo guardado en' : note.length + ' viajes nuevos guardados en'} ${esc(carName(db.car))}.</span>
      <button class="link small" id="trip-note-other">¿Otro auto?</button>
      <button class="link" id="trip-note-x" aria-label="Cerrar" style="padding:0 4px">✕</button></div>` : '';
  box.innerHTML = noteHtml + `<div class="row between baseline"><h2 class="h2">Últimos viajes</h2>${db.trips.length ? '<button class="link" data-go="trips">Ver todo</button>' : ''}</div>` +
    (list.length ? `<div class="card trows">${list.map((t) => tripRow(t)).join('')}</div>` : '<div class="empty">Todavía no hay viajes registrados.</div>');
  if (note.length) {
    $('#trip-note-x').onclick = () => { delete db.tripNote; save(); renderHome(); };
    $('#trip-note-other').onclick = () => { delete db.tripNote; save(); askQueue = askQueue.concat(note.slice().reverse()); nextAsk(); };
  }
  bindTripRows(box);
  const vt = box.querySelector('[data-go]'); if (vt) vt.onclick = () => { tripSrc = 'car'; go('trips'); };
  return true;
}

/* ---------- Detalle de un viaje: mapa coloreado + velocidad + consumo instantáneo ---------- */
let tripView = null, tmap = null, tLayer = null;
function instColor(kml, K) { // verde = rinde más que tu promedio; rojo = mucho menos
  if (kml == null) return '#9AA6AE';
  return kml >= K * 1.15 ? '#0B6E5A' : kml >= K * 0.85 ? '#5BA48F' : kml >= K * 0.55 ? '#E8A33D' : '#D6001C';
}
// Ir al viaje anterior/siguiente (la lista va del más nuevo al más viejo)
function stepTrip(dir) {
  const L = srcTrips(), i = L.findIndex((x) => x.id === tripView), j = i + dir;
  if (i < 0 || j < 0 || j >= L.length) return;
  tripView = L[j].id;
  const box = $('#trip-body'); box.classList.remove('slide-l', 'slide-r'); void box.offsetWidth;
  box.classList.add(dir > 0 ? 'slide-l' : 'slide-r');
  renderTripDetail(); const sc = $('#s-trip .scroll'); if (sc) sc.scrollTop = 0;
}
(function () {
  let x0 = null, y0 = 0, t0 = 0;
  const scr = document.getElementById('s-trip'); if (!scr) return;
  scr.addEventListener('touchstart', (e) => {
    if (e.touches.length !== 1 || e.target.closest('.leaflet-container, svg, input, button')) { x0 = null; return; }
    x0 = e.touches[0].clientX; y0 = e.touches[0].clientY; t0 = Date.now();
  }, { passive: true });
  scr.addEventListener('touchend', (e) => {
    if (x0 == null) return;
    const dx = e.changedTouches[0].clientX - x0, dy = e.changedTouches[0].clientY - y0; x0 = null;
    if (Math.abs(dx) > 70 && Math.abs(dx) > Math.abs(dy) * 1.8 && Date.now() - t0 < 700) stepTrip(dx < 0 ? 1 : -1);
  }, { passive: true });
})();
function tripNav(t) {
  const idx = srcTrips().indexOf(t), N = srcTrips().length;
  return N > 1 ? `<div class="row between center trip-nav">
      <button class="icon-nav" data-step="-1" ${idx === 0 ? 'disabled' : ''} aria-label="Viaje más nuevo"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M15 18l-6-6 6-6"/></svg></button>
      <span class="xs muted">Viaje <span>${idx + 1}</span> de <span>${N}</span> · deslizá para cambiar</span>
      <button class="icon-nav" data-step="1" ${idx === N - 1 ? 'disabled' : ''} aria-label="Viaje más viejo"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M9 6l6 6-6 6"/></svg></button></div>` : '';
}
function bindTripNav(body) { body.querySelectorAll('[data-step]').forEach((b) => b.onclick = () => stepTrip(+b.dataset.step)); }
function renderTripDetail() {
  const t = srcTrips().find((x) => x.id === tripView);
  const body = $('#trip-body');
  if (!t) { body.innerHTML = '<div class="empty">Este viaje ya no existe.</div>'; return; }
  const pass = tripSrc === 'pass';
  const ctl = pass ? `<div class="card col gap8">
      <span class="small">🚌 Viaje como pasajero: no cuenta en el consumo de ningún auto.</span>
      <button class="link left" id="t-back" style="padding:0;min-height:36px">Lo manejé yo: pasarlo a ${esc(carName(db.car))}</button>
      <button class="link left" id="t-del" style="padding:0;min-height:36px;color:#B3261E">Borrar viaje</button></div>` : `<div class="card col gap8">
      <label class="row center gap10 xs" style="cursor:pointer"><input type="checkbox" id="t-inc" ${t.include ? 'checked' : ''} style="width:20px;height:20px;accent-color:#0B6E5A"> Manejé yo este auto (contar en la evaluación)</label>
      ${otherCars().length ? '<button class="link left" id="t-move" style="padding:0;min-height:36px">Mover a otro auto</button>' : '<button class="link left" id="t-move" style="padding:0;min-height:36px">Fue en otro auto</button>'}
      <button class="link left" id="t-pass" style="padding:0;min-height:36px">Fui de pasajero (colectivo, taxi, Uber…)</button>
      <button class="link left" id="t-del" style="padding:0;min-height:36px;color:#B3261E">Borrar viaje</button></div>`;
  const bindCtl = () => {
    if (pass) {
      $('#t-back').onclick = () => fromPassenger(t);
      $('#t-del').onclick = () => sheet('¿Borrar este viaje?', '<p class="muted small" style="margin:0">No se puede deshacer.</p>',
        [{ label: 'Borrar', primary: true, run: () => { db.passTrips = passTrips().filter((x) => x !== t); save(); go('trips'); } }, { label: 'Cancelar' }]);
      return;
    }
    $('#t-inc').onchange = (ev) => { t.include = ev.target.checked; if (t.include && t.kind !== 'auto') { t.kind = 'auto'; t.vsp = null; tripVsp(t); } t.up = false; save(); cloudSoon(); if (t.include) renderTripDetail(); };
    $('#t-move').onclick = () => askTripCar(t, false);
    $('#t-pass').onclick = () => toPassenger(t);
    $('#t-del').onclick = () => sheet('¿Borrar este viaje?', '<p class="muted small" style="margin:0">No se puede deshacer.</p>',
      [{ label: 'Borrar', primary: true, run: () => { db.trips = db.trips.filter((x) => x.id !== t.id); (db.tripTomb = db.tripTomb || []).push(t.id); save(); cloudSoon(); go('trips'); } }, { label: 'Cancelar' }]);
  };
  if (!t.track || t.track.length < 4) {
    const e = t.kind === 'auto' ? estKml([t]) : null, d0 = new Date(t.start);
    body.innerHTML = tripNav(t) + `<div class="card col gap6"><span class="b6"><span>${shortDate(d0.toISOString())}</span> · ${hhmm(d0)} · <span>${fmt(t.km, 1)} km</span></span>
      ${e && !pass ? `<span class="small">Consumo estimado <b>${fmt(e, 1)} km/l</b></span>` : ''}
      <span class="muted xs">Este viaje no tiene recorrido guardado (se guarda el de los últimos 30 viajes).</span></div>` + ctl;
    bindCtl(); bindTripNav(body); return;
  }
  const ser = trackSeries(t.track), ref = vspRef() || (ser.km / ser.liters), K = baseK(), scale = K / ref;
  const est = estKml([t]), ppl = recentPpl(), d = new Date(t.start);
  const gaps = gapsOf(t.track), gapMin = Math.round(gaps.reduce((a, g) => a + g.t1 - g.t0, 0) / 60), gapKm = gaps.reduce((a, g) => a + g.km, 0);
  // km/l instantáneo de cada tramo (escalado a tu rendimiento real); detenido = sin dato
  // km/l instantáneo suavizado: ventana de ~8 s (4 lecturas) para quitar el "ruido" del GPS, como el display del auto
  const pts = ser.pts.map((p, i, arr) => {
    if (p.v < 1) return { ...p, kml: null };
    let d = 0, ml = 0;
    for (let j = Math.max(0, i - 2); j <= Math.min(arr.length - 1, i + 1); j++) { d += arr[j].d; ml += arr[j].ml; }
    return { ...p, kml: Math.min(40, (d / 1000) / (ml / 1000) * scale) };
  });
  body.innerHTML = tripNav(t) + `
    <div class="card col gap6">
      <span class="b6">${shortDate(d.toISOString())} · ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')} · ${fmt(t.km, 1)} km · ${Math.round((new Date(t.end) - d) / 60000)} min</span>
      ${pass ? '<span class="small">🚌 Como pasajero</span>' : `<span class="small">Consumo estimado <b>${est ? fmt(est, 1) + ' km/l' : '—'}</b>${est && ppl ? ' · ' + money(t.km / est * ppl) : ''} · puntaje ${score(aggregate([t])) ?? '—'}/100</span>`}
    </div>
    ${t.estStart ? `<div class="card col gap4"><span class="b6">Inicio estimado: ${fmt(t.estStart.km, 1)} km · ${Math.max(1, Math.round(t.estStart.sec / 60))} min</span>
      <span class="small muted">El teléfono tardó un poco en darse cuenta de que ibas en auto. Ese primer tramo se calculó por el camino más probable y está sumado a los km y al consumo (línea punteada en el mapa).</span></div>` : ''}
    ${gaps.length && t.src === 'android' ? `<div class="card col gap4"><span class="b6">Señal de GPS perdida: ${gaps.length === 1 ? '1 vez' : gaps.length + ' veces'} (${gapSec(gaps)})</span>
      <span class="small muted">Pasa bajo puentes, túneles o entre edificios altos. Esos ${fmt(gapKm, 1)} km se unieron en línea recta (gris punteado en el mapa).</span></div>`
    : gaps.length ? `<div class="card warn col gap4"><span class="b6">⚠ ${gaps.length === 1 ? 'Hubo 1 pausa' : 'Hubo ' + gaps.length + ' pausas'} sin registrar (${gapMin} min en total)</span>
      <span class="small">La app no estuvo en pantalla (otra app abierta o pantalla apagada). Faltan unos ${fmt(gapKm, 1)} km en línea recta, marcados con línea gris punteada en el mapa y en gris en los gráficos. El consumo y el puntaje se calculan solo con lo registrado.</span></div>` : ''}
    <div class="trip-map-wrap"><div id="trip-map"></div></div>
    <div class="row gap10 xs muted" style="flex-wrap:wrap"><span><b style="color:#0B6E5A">━</b> rinde más que tu promedio</span><span><b style="color:#5BA48F">━</b> normal</span><span><b style="color:#E8A33D">━</b> gasta más</span><span><b style="color:#D6001C">━</b> gasta mucho (aceleración)</span><span><b style="color:#9AA6AE">━</b> detenido</span></div>
    <div class="card col gap6"><span class="b6">Velocidad (km/h)</span>${seriesChart(pts, (p) => p.v * 3.6, null, '#14212B', null, gaps, t.track)}</div>
    <div class="card col gap6"><span class="b6">Consumo instantáneo (km/l)</span>${seriesChart(pts, (p) => p.kml, K, null, K, gaps, t.track)}
      <span class="muted xs">La línea punteada es tu promedio (${fmt(K, 1)} km/l). Las caídas fuertes son aceleraciones; los huecos, momentos detenido (gasta en ralentí sin avanzar).</span></div>` + ctl;
  bindCtl(); bindTripNav(body);
  // Mapa
  setTimeout(() => {
    if (typeof L === 'undefined') return;
    if (tmap) { tmap.remove(); tmap = null; }
    tmap = L.map('trip-map', { zoomControl: false, attributionControl: false });
    L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', { maxZoom: 19 }).addTo(tmap);
    pts.forEach((p) => L.polyline([[p.la0, p.lo0], [p.la1, p.lo1]], { color: instColor(p.kml, K), weight: 6, opacity: .9, interactive: false }).addTo(tmap));
    if (t.estStart && t.estStart.lat != null) L.polyline([[t.estStart.lat, t.estStart.lon], [t.track[0][1], t.track[0][2]]], { color: '#E8A33D', weight: 4, dashArray: '4 8', opacity: .9, interactive: false }).addTo(tmap);
    gaps.forEach((g) => L.polyline([[g.la0, g.lo0], [g.la1, g.lo1]], { color: '#7A8790', weight: 4, dashArray: '4 8', opacity: .9, interactive: false }).addTo(tmap)
      .bindTooltip(`Sin registrar · ${Math.round((g.t1 - g.t0) / 60)} min`));
    const tr = t.track, a = tr[0], z = tr[tr.length - 1];
    L.circleMarker([a[1], a[2]], { radius: 7, color: '#fff', weight: 3, fillColor: '#0B6E5A', fillOpacity: 1 }).addTo(tmap).bindTooltip('Inicio');
    L.circleMarker([z[1], z[2]], { radius: 7, color: '#fff', weight: 3, fillColor: '#14212B', fillOpacity: 1 }).addTo(tmap).bindTooltip('Fin');
    tmap.fitBounds(tr.map((q) => [q[1], q[2]]), { padding: [24, 24] });
  }, 450);
}
// Gráfico de línea a lo largo del tiempo (minutos). colorBy: si se da K, colorea cada tramo como el mapa
function gapSec(gaps) { const sec = Math.round(gaps.reduce((a, g) => a + g.t1 - g.t0, 0)); return sec < 90 ? sec + ' s en total' : Math.round(sec / 60) + ' min en total'; }
function seriesChart(pts, val, avg, color, K, gaps, track) {
  const W = 326, H = 120, L0 = 26, B = 18, T = 8;
  const step = Math.max(1, Math.ceil(pts.length / 300)), sp = pts.filter((_, i) => i % step === 0);
  const vals = sp.map(val).filter((x) => x != null);
  if (!vals.length) return '<span class="muted xs">Sin datos.</span>';
  const hi = Math.max(avg || 0, ...vals) * 1.08, tEnd = Math.max(sp[sp.length - 1].t || 1, track && track.length ? track[track.length - 1][0] : 0);
  const x = (t) => L0 + t / tEnd * (W - L0 - 4), y = (v) => T + (1 - v / hi) * (H - T - B);
  let segs = '';
  for (let i = 1; i < sp.length; i++) {
    const a = val(sp[i - 1]), b = val(sp[i]);
    if (a == null || b == null) continue;
    if ((gaps || []).some((g) => sp[i - 1].t <= g.t0 + 2 && sp[i].t >= g.t1 - 2)) continue; // no unir a través de una pausa
    segs += `<line x1="${x(sp[i - 1].t).toFixed(1)}" y1="${y(a).toFixed(1)}" x2="${x(sp[i].t).toFixed(1)}" y2="${y(b).toFixed(1)}" stroke="${color || instColor(b, K)}" stroke-width="2.2" stroke-linecap="round"/>`;
  }
  const bands = (gaps || []).map((g) => `<rect x="${x(g.t0).toFixed(1)}" y="${T}" width="${Math.max(2, x(g.t1) - x(g.t0)).toFixed(1)}" height="${H - T - B}" fill="#9AA6AE" opacity=".22"/>`).join('');
  const ticks = bands + [0, hi / 2, hi].map((v) => `<line x1="${L0}" x2="${W}" y1="${y(v)}" y2="${y(v)}" stroke="#EEF2EF"/><text x="${L0 - 4}" y="${y(v) + 3}" font-size="9" fill="#5A6772" text-anchor="end">${Math.round(v)}</text>`).join('');
  const mins = Math.round(tEnd / 60);
  return `<svg class="tchart" viewBox="0 0 ${W} ${H}" role="img" aria-label="Gráfico a lo largo del viaje">${ticks}
    ${avg ? `<line x1="${L0}" x2="${W}" y1="${y(avg)}" y2="${y(avg)}" stroke="#E8A33D" stroke-width="1.5" stroke-dasharray="4 4"/>` : ''}
    ${segs}<text x="${L0}" y="${H - 4}" font-size="9" fill="#5A6772">0 min</text><text x="${W}" y="${H - 4}" font-size="9" fill="#5A6772" text-anchor="end">${mins} min</text></svg>`;
}

/* ---------- Enganches con el resto de la app ---------- */
(function hook() {
  const rc = RENDER.car, rh = RENDER.history;
  RENDER.trip = () => renderTripDetail();
  RENDER.car = () => { rc(); renderTripSettings(); };
  RENDER.history = () => { rh(); $('#trips-link').classList.toggle('hidden', !(cfg().on || db.trips.length)); };
  if (!db.trips) db.trips = [];
  if (NATIVE) natInit();
  applyTripMode();
  if (current === 'home') renderHome(); // Inicio se dibujó antes de cargar este archivo
})();

// Al volver a la app durante un viaje: avisar cuánto tiempo quedó sin registrar
let hiddenAt = null;
document.addEventListener('visibilitychange', () => {
  if (!trip) { hiddenAt = null; return; }
  if (document.hidden) { hiddenAt = Date.now(); return; }
  if (hiddenAt) {
    const m = Math.round((Date.now() - hiddenAt) / 60000);
    if (Date.now() - hiddenAt > GAP_SEC * 1000) toast(m >= 1 ? `El viaje quedó en pausa ${m} min mientras la app no estaba en pantalla.` : 'El viaje quedó en pausa unos segundos mientras la app no estaba en pantalla.');
    hiddenAt = null;
  }
});
