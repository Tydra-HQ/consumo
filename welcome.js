/* Mi Consumo — bienvenida (primera vez), aviso de cuenta en Inicio y copia de seguridad local */

/* ---------- Bienvenida: cuenta o sin cuenta, y el auto ---------- */
function showWelcome(step, mode) {
  let el = document.getElementById('welcome');
  if (!el) { el = document.createElement('div'); el.id = 'welcome'; el.setAttribute('role', 'dialog'); el.setAttribute('aria-modal', 'true'); document.body.appendChild(el); }
  const logo = '<img src="icon-192.png" alt="" width="64" height="64" style="border-radius:18px">';
  if (step === 'start') {
    el.innerHTML = `<div class="wl-box col gap14">${logo}
      <h1 class="wl-h">Bienvenido a Mi Consumo</h1>
      <p class="wl-p">Registrá tus cargas y tus viajes, y mirá cuánto rinde de verdad tu auto.</p>
      <button class="next" id="wl-new">Crear cuenta</button>
      <span class="muted xs center-text">Tus datos quedan a salvo, en cualquier teléfono, y podés compartir el auto.</span>
      <button class="next ghost" id="wl-login">Ya tengo cuenta: entrar</button>
      <button class="btn2" id="wl-local">Usar sin cuenta</button>
      <span class="muted xs center-text">Los datos quedan solo en este teléfono. Podés crear la cuenta cuando quieras desde Mis autos.</span></div>`;
    $('#wl-new').onclick = () => showWelcome('email', 'new');
    $('#wl-login').onclick = () => showWelcome('email', 'login');
    $('#wl-local').onclick = () => { db.welcomeDone = true; save(); showWelcome('car'); };
  } else if (step === 'email') {
    el.innerHTML = `<div class="wl-box col gap12">${logo}
      <h1 class="wl-h">${mode === 'login' ? 'Entrar a tu cuenta' : 'Crear tu cuenta'}</h1>
      <p class="wl-p">${mode === 'login' ? 'Escribí el correo con el que te registraste. Te mandamos un código para entrar, sin contraseña.' : 'Solo necesitás tu correo: te mandamos un código para confirmarlo, sin contraseña.'}</p>
      <label for="wl-em" class="muted xs b6">Tu correo</label>
      <input id="wl-em" class="field" type="email" inputmode="email" autocomplete="email" placeholder="nombre@gmail.com">
      <button class="next" id="wl-send">Enviarme el código</button>
      <button class="link" id="wl-back">Volver</button></div>`;
    $('#wl-send').onclick = async () => {
      const email = $('#wl-em').value.trim();
      if (!/^\S+@\S+\.\S+$/.test(email)) { toast('Revisá el correo.'); return; }
      $('#wl-send').disabled = true;
      const ok = await sendLoginLink(email);
      $('#wl-send').disabled = false;
      if (ok) { db.welcomeDone = true; save(); showWelcome('code'); }
    };
    $('#wl-back').onclick = () => { if (db.welcomeDone) { document.getElementById('welcome').remove(); renderHome(); } else showWelcome('start'); };
  } else if (step === 'code') {
    el.innerHTML = `<div class="wl-box col gap12">${logo}
      <h1 class="wl-h">Revisá tu correo</h1>
      <p class="wl-p">Te mandamos un código a <b>${esc(pendingEmail)}</b>. Escribilo acá.</p>
      <p class="muted xs" style="margin:0">El mail trae también un enlace: si lo abrís en este mismo teléfono, entrás directo.</p>
      <input id="wl-otp" class="field wl-code" inputmode="numeric" autocomplete="one-time-code" placeholder="Código del correo">
      <button class="next" id="wl-go">Entrar</button>
      <button class="link" id="wl-later">Seguir sin cuenta por ahora</button></div>`;
    $('#wl-go').onclick = async () => {
      const v = $('#wl-otp').value.trim(); if (!v) return;
      $('#wl-go').disabled = true;
      const ok = await verifyLogin(v);
      $('#wl-go').disabled = false;
      if (ok) afterLogin();
    };
    $('#wl-later').onclick = () => { if (db.car && (db.car.brand || db.car.model)) closeWelcome(); else showWelcome('car'); };
  } else if (step === 'car') {
    el.innerHTML = `<div class="wl-box col gap10">
      <h1 class="wl-h">Tu auto</h1>
      <p class="wl-p">Para comparar tu consumo con otros del mismo modelo. Lo podés completar después en Mis autos.</p>
      <div class="grid2"><div class="col gap6"><label for="wl-brand" class="muted xs b6">Marca</label><input id="wl-brand" class="field" placeholder="Fiat"></div>
      <div class="col gap6"><label for="wl-model" class="muted xs b6">Modelo</label><input id="wl-model" class="field" placeholder="Cronos"></div></div>
      <div class="grid2"><div class="col gap6"><label for="wl-year" class="muted xs b6">Año</label><input id="wl-year" class="field" inputmode="numeric" maxlength="4" placeholder="2021"></div>
      <div class="col gap6"><label for="wl-fuel" class="muted xs b6">Combustible</label><select id="wl-fuel" class="field">${COUNTRIES[COUNTRY].fuels.map((f) => `<option value="${esc(f)}">${esc(f)}</option>`).join('')}</select></div></div>
      <button class="next" id="wl-save">Listo</button>
      <button class="link" id="wl-skip">Más tarde</button></div>`;
    const c = db.car || {};
    $('#wl-brand').value = c.brand || ''; $('#wl-model').value = c.model || ''; $('#wl-year').value = c.year || '';
    if (c.fuel) $('#wl-fuel').value = c.fuel;
    $('#wl-save').onclick = () => {
      db.car = Object.assign({}, db.car, { brand: $('#wl-brand').value.trim(), model: $('#wl-model').value.trim(), year: $('#wl-year').value.trim(), fuel: $('#wl-fuel').value });
      draft.fuel = db.car.fuel; db.carDirty = true; save(); if (typeof cloudSoon === 'function') cloudSoon();
      closeWelcome();
    };
    $('#wl-skip').onclick = () => closeWelcome();
  }
  const f = el.querySelector('input'); if (f && step !== 'car') setTimeout(() => f.focus(), 50);
}
// Al entrar con cuenta: se esperan los datos de la nube; si no hay auto cargado, se pregunta
function afterLogin() {
  db.welcomeDone = true; save();
  $('#welcome').innerHTML = '<div class="wl-box col gap12"><h1 class="wl-h">¡Listo!</h1><p class="wl-p">Trayendo tus datos…</p></div>';
  setTimeout(() => { if (!(db.car && (db.car.brand || db.car.model))) showWelcome('car'); else closeWelcome(); }, 2500);
}
function closeWelcome() {
  db.welcomeDone = true; save();
  const el = document.getElementById('welcome'); if (el) el.remove();
  renderHome();
  if (!db.tourDone && !db.loads.length && typeof startTour === 'function') setTimeout(() => { if (current === 'home') startTour(); }, 600);
}
const isNewUser = () => !db.welcomeDone && !db.tourDone && !db.loads.length && !(db.trips || []).length && !(db.garage || []).length;
if (isNewUser()) showWelcome('start'); else if (!db.welcomeDone) { db.welcomeDone = true; save(); }

/* ---------- Inicio: aviso para crear cuenta (si no hay) ---------- */
function renderNudge() {
  const box = document.getElementById('cloud-nudge'); if (!box) return;
  const hide = user || !db.welcomeDone || (db.nudgeUntil && Date.now() < db.nudgeUntil) || document.getElementById('welcome');
  if (hide) { box.innerHTML = ''; return; }
  box.innerHTML = `<div class="card row center gap12 nudge">
    <span class="ico-box">${ICON.cloud}</span>
    <span class="col gap2 grow"><span class="b6 small">Tus datos están solo en este teléfono</span><span class="muted xs">Con una cuenta quedan a salvo y los ves en cualquier teléfono.</span>
    <span class="row gap14"><button class="link left" id="ng-go" style="padding:0">Crear cuenta</button><button class="link left" id="ng-in" style="padding:0">Entrar</button><button class="link left muted" id="ng-no" style="padding:0">Ahora no</button></span></span></div>`;
  $('#ng-in').onclick = () => showWelcome('email', 'login');
  $('#ng-go').onclick = () => showWelcome('email', 'new');
  $('#ng-no').onclick = () => { db.nudgeUntil = Date.now() + 30 * 864e5; save(); renderNudge(); };
}

/* ---------- Copia de seguridad local (para usar sin cuenta) ---------- */
$('#btn-backup').onclick = () => {
  const data = JSON.stringify({ app: 'mi-consumo', version: 1, saved: new Date().toISOString(), db });
  const name = 'mi-consumo-copia-' + new Date().toISOString().slice(0, 10) + '.json';
  // Descarga directa (Chrome no deja compartir archivos .json); en la app instalada se ofrece compartir como texto
  if (typeof NATIVE !== 'undefined' && NATIVE) {
    const file = new File([data], name.replace('.json', '.txt'), { type: 'text/plain' });
    if (navigator.canShare && navigator.canShare({ files: [file] })) { navigator.share({ files: [file], title: 'Copia de Mi Consumo' }).catch(() => {}); return; }
    toast('En la app instalada, la copia es tu cuenta en la nube.'); return;
  }
  const a = document.createElement('a');
  a.href = 'data:application/octet-stream;base64,' + btoa(unescape(encodeURIComponent(data)));
  a.download = name; a.rel = 'noopener';
  document.body.appendChild(a); a.click(); setTimeout(() => a.remove(), 1000);
  toast('Copia guardada en Descargas: ' + name);
};
$('#btn-restore').onclick = () => $('#file-restore').click();
$('#file-restore').onchange = async (e) => {
  const f = e.target.files[0]; e.target.value = ''; if (!f) return;
  let d;
  try { d = JSON.parse(await f.text()); } catch (err) { toast('Ese archivo no es una copia de Mi Consumo.'); return; }
  const nd = d && d.app === 'mi-consumo' && d.db;
  if (!nd || !Array.isArray(nd.loads)) { toast('Ese archivo no es una copia de Mi Consumo.'); return; }
  const n = nd.loads.length, nt = (nd.trips || []).length;
  sheet('¿Restaurar la copia?',
    `<p class="small" style="margin:0">Copia del ${shortDate(d.saved)}: ${n} ${n === 1 ? 'carga' : 'cargas'} y ${nt} ${nt === 1 ? 'viaje' : 'viajes'}.<br><b>Sumar lo que falta</b> agrega cargas, viajes y recorridos que no están en este teléfono, sin tocar lo demás. <b>Reemplazar todo</b> deja este teléfono igual a la copia.</p>`,
    [{ label: 'Sumar lo que falta', primary: true, run: () => { mergeBackup(nd); } },
     { label: 'Reemplazar todo', run: () => {
      nd.welcomeDone = true; nd.tourDone = true;
      try { localStorage.setItem(KEY, JSON.stringify(nd)); } catch (err) { toast('No se pudo guardar la copia.'); return; }
      location.reload();
    } }, { label: 'Cancelar' }]);
};
if (current === "home") renderNudge();

// Suma una copia a los datos actuales: cargas y viajes que faltan, y recorridos de viajes que ya están (por ejemplo, bajados de la nube sin recorrido)
function mergeBackup(nd) {
  let nl = 0, nt = 0, nr = 0;
  const merge = (dst, src) => {
    (src.loads || []).forEach((l) => { if (!dst.loads.some((x) => x.id === l.id)) { dst.loads.push(l); (dst.dirty = dst.dirty || []).push(l.id); nl++; } });
    dst.trips = dst.trips || [];
    (src.trips || []).forEach((t) => {
      const cur = dst.trips.find((x) => x.id === t.id);
      if (!cur) { dst.trips.push(Object.assign({}, t, { up: false })); nt++; }
      else if (!cur.track && t.track) { cur.track = t.track; if (cur.t0 == null) cur.t0 = t.t0; nr++; }
    });
    dst.trips.sort((a, b) => (a.start < b.start ? 1 : -1));
  };
  // Mismo auto: por su identificador en la nube, o el activo si la copia no tiene otros
  const entries = [nd].concat(nd.garage || []);
  const mine = allCars();
  entries.forEach((e) => {
    const target = mine.find((m) => (e.carId && m.carId === e.carId) || (e.carMeta && m.carMeta && m.carMeta.key === e.carMeta.key)) || (e === nd ? db : null);
    if (!target) return;
    merge(target === mine[0] ? db : target, e);
  });
  save(); if (typeof cloudSoon === 'function') cloudSoon();
  renderTabbars(); if (current === 'trips') renderTrips();
  toast(`Listo: ${nl} cargas, ${nt} viajes y ${nr} recorridos sumados.`);
}
