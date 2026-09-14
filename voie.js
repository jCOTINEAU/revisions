'use strict';
/* Entraînement « La Voie du Mage » : catalogue chiffré, planning manuel,
   suivi des séances et minuteur.

   Le catalogue est publié chiffré (data/exercices.enc.json) : le livre est sous
   droits, seul ce fichier part sur un dépôt public. On le déchiffre ici avec
   WebCrypto, puis on garde le clair dans un localStorage à part — surtout pas
   dans `db`, pour que l'export JSON des révisions reste léger et sans texte.

   Les données de suivi, elles, vivent dans db.training et suivent donc
   l'export/import existant. Elles ne référencent que des ids opaques. */
(() => {

const A = window.App;
const $ = sel => document.querySelector(sel);

const CACHE_KEY = 'voie-cache-v1';
const ENC_URL = './data/exercices.enc.json';
const JOURS = ['dimanche', 'lundi', 'mardi', 'mercredi', 'jeudi', 'vendredi', 'samedi'];

let exercices = [];            // catalogue déchiffré
let byId = new Map();
let paliers = [];              // dans l'ordre du livre
let composing = false;         // le sélecteur du jour est-il ouvert ?
let timer = null;              // séance en cours

/* ================= utilitaires ================= */

const T = () => A.db.training;

function esc(s) {
  return String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
}

function unb64(str) {
  const bin = atob(str);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

/** Lundi de la semaine contenant `date` (le livre raisonne en semaines). */
function weekStart(date) {
  const [y, m, d] = date.split('-').map(Number);
  const dt = new Date(y, m - 1, d);
  return A.addDays(date, -((dt.getDay() + 6) % 7));
}

function fmtDuration(ms) {
  const total = Math.round(ms / 1000);
  const mm = Math.floor(total / 60), ss = total % 60;
  return `${String(mm).padStart(2, '0')}:${String(ss).padStart(2, '0')}`;
}

/** Nombre de séances visées sur une semaine, ou null si l'exercice est libre. */
function weeklyQuota(ex) {
  const f = ex.frequence;
  if (!f || f.per === 'free') return null;
  if (f.per === 'day') return f.n * 7;
  if (f.per === 'month') return Math.max(1, Math.round(f.n / 4));
  return f.n;
}

function palierActif(nom) {
  return T().paliers[nom] === true;
}

/** Un exercice nourrit le planning s'il est dans un palier ouvert et non écarté. */
function isActive(ex) {
  return palierActif(ex.palier) && T().active[ex.id] !== false;
}

function activeExercices() {
  return exercices.filter(isActive);
}

function planOf(date) {
  return T().plan[date] || [];
}

function sessionsBetween(from, to) {
  return T().sessions.filter(s => {
    const k = A.dayKey(s.t);
    return k >= from && k <= to;
  });
}

function doneCount(id, from, to) {
  return sessionsBetween(from, to).filter(s => s.id === id).length;
}

/* ================= déchiffrement ================= */

async function decryptCatalogue(pass) {
  const res = await fetch(ENC_URL, { cache: 'no-cache' });
  if (!res.ok) throw new Error(`catalogue introuvable (${res.status})`);
  const sealed = await res.json();

  const base = await crypto.subtle.importKey(
    'raw', new TextEncoder().encode(pass), 'PBKDF2', false, ['deriveKey']
  );
  const key = await crypto.subtle.deriveKey(
    { name: 'PBKDF2', salt: unb64(sealed.kdf.salt), iterations: sealed.kdf.iter, hash: 'SHA-256' },
    base,
    { name: 'AES-GCM', length: 256 },
    false,
    ['decrypt']
  );
  // AES-GCM est authentifié : une mauvaise phrase de passe lève ici même
  const plain = await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: unb64(sealed.iv) }, key, unb64(sealed.ct)
  );
  return JSON.parse(new TextDecoder().decode(plain));
}

function setCatalogue(payload) {
  exercices = payload.exercices || [];
  byId = new Map(exercices.map(ex => [ex.id, ex]));
  paliers = [];
  for (const ex of exercices) {
    if (ex.palier && !paliers.includes(ex.palier)) paliers.push(ex.palier);
  }
  // premier passage : on ouvre le premier palier, le livre est une progression
  const t = T();
  if (paliers.length && !Object.keys(t.paliers).length) {
    t.paliers[paliers[0]] = true;
    A.save();
  }
}

async function unlock(pass) {
  const payload = await decryptCatalogue(pass);
  setCatalogue(payload);
  try {
    localStorage.setItem(CACHE_KEY, JSON.stringify(payload));
  } catch (e) { /* quota plein : on tournera sans cache, à ressaisir au prochain lancement */ }
}

function forget() {
  localStorage.removeItem(CACHE_KEY);
  exercices = [];
  byId = new Map();
  paliers = [];
}

const unlocked = () => exercices.length > 0;

/* ================= accueil ================= */

function renderHomeCard() {
  $('#voie-lock').hidden = unlocked();
  $('#voie-open').hidden = !unlocked();
  if (!unlocked()) return;

  const t = A.today();
  const plan = planOf(t);
  const faits = new Set(sessionsBetween(t, t).map(s => s.id));
  $('#voie-planned').textContent = plan.length;
  $('#voie-done').textContent = plan.filter(id => faits.has(id)).length;
}

/* ================= aujourd'hui ================= */

function renderToday() {
  const t = A.today();
  const plan = planOf(t);
  const sessionsDuJour = sessionsBetween(t, t);
  const faits = new Set(sessionsDuJour.map(s => s.id));
  const minutes = Math.round(sessionsDuJour.reduce((a, s) => a + s.ms, 0) / 60000);

  $('#voie-today-tiles').innerHTML = [
    [`${plan.filter(id => faits.has(id)).length} / ${plan.length}`, 'séances du jour'],
    [`${minutes} min`, 'de pratique aujourd’hui'],
    [streak(), 'jours d’affilée'],
  ].map(([v, l]) => `<div class="tile"><div class="tile-value">${v}</div><div class="tile-label">${l}</div></div>`).join('');

  const list = $('#voie-today-list');
  if (!plan.length) {
    list.innerHTML = `<div class="chart-card"><p class="deck-sub" style="margin:0">
      Rien de prévu aujourd’hui. « Composer la journée » pour choisir tes exercices${
        (T().template[new Date().getDay()] || []).length ? ', ou applique ton modèle.' : '.'}
      </p></div>`;
  } else {
    list.innerHTML = plan.map(id => {
      const ex = byId.get(id);
      if (!ex) return '';
      const fait = faits.has(id);
      const enCours = timer && timer.id === id;
      const duree = ex.duree_min ? `${ex.duree_min} min` : 'à ton rythme';
      return `<div class="ex-row${fait ? ' done' : ''}">
        <div class="ex-row-main">
          <div class="ex-row-title">${fait ? '✓ ' : ''}${esc(ex.titre)}</div>
          <div class="ex-row-meta">${esc(duree)} · ${esc(ex.frequence_txt || 'libre')}${
            enCours ? ' · <b>en cours</b>' : ''}</div>
        </div>
        <button class="icon-btn" data-timer="${ex.id}" aria-label="Minuteur">⏱</button>
        <button class="icon-btn" data-toggle-done="${ex.id}" aria-label="${fait ? 'Annuler' : 'Marquer fait'}">${fait ? '↺' : '✓'}</button>
      </div>`;
    }).join('');
  }

  const dow = new Date().getDay();
  const modele = T().template[dow] || [];
  $('#voie-apply-template').disabled = !modele.length;
  $('#voie-save-template').disabled = !plan.length;
  $('#voie-today-note').textContent = modele.length
    ? `Ton modèle du ${JOURS[dow]} compte ${modele.length} exercice${modele.length > 1 ? 's' : ''}.`
    : `Aucun modèle enregistré pour le ${JOURS[dow]}.`;

  renderPicker();
}

function renderPicker() {
  $('#voie-picker').hidden = !composing;
  $('#voie-compose').textContent = composing ? 'Fermer le sélecteur' : 'Composer la journée';
  if (!composing) return;

  const plan = new Set(planOf(A.today()));
  const actifs = activeExercices();
  if (!actifs.length) {
    $('#voie-picker-list').innerHTML = `<div class="chart-card"><p class="deck-sub" style="margin:0">
      Aucun exercice actif. Ouvre un palier dans le catalogue.</p></div>`;
    return;
  }
  let html = '';
  let chapitre = null;
  for (const ex of actifs) {
    if (ex.chapitre !== chapitre) {
      chapitre = ex.chapitre;
      html += `<h3 class="section-title">${esc(chapitre || '')}</h3>`;
    }
    const duree = ex.duree_min ? `${ex.duree_min} min` : 'libre';
    html += `<label class="pick-row">
      <input type="checkbox" data-pick="${ex.id}"${plan.has(ex.id) ? ' checked' : ''}>
      <span class="pick-main"><span class="pick-title">${esc(ex.titre)}</span>
      <span class="ex-row-meta">${esc(duree)} · ${esc(ex.frequence_txt || 'libre')}</span></span>
    </label>`;
  }
  $('#voie-picker-list').innerHTML = html;
}

function togglePlan(id, on) {
  const t = A.today();
  const plan = planOf(t).slice();
  const i = plan.indexOf(id);
  if (on && i < 0) plan.push(id);
  if (!on && i >= 0) plan.splice(i, 1);
  T().plan[t] = plan;
  A.save();
}

function streak() {
  const jours = new Set(T().sessions.map(s => A.dayKey(s.t)));
  let n = 0, d = A.today();
  while (jours.has(d)) { n++; d = A.addDays(d, -1); }
  return n;
}

/* ================= catalogue ================= */

function renderCatalog() {
  $('#voie-paliers').innerHTML = paliers.map(p =>
    `<button class="palier${palierActif(p) ? ' active' : ''}" data-palier="${esc(p)}">${esc(p)}</button>`
  ).join('');

  let html = '';
  let palier = null, chapitre = null;
  for (const ex of exercices) {
    if (ex.palier !== palier) {
      palier = ex.palier;
      html += `<h3 class="palier-title">${esc(palier || '')}${
        palierActif(palier) ? '' : ' <span class="palier-off">palier fermé</span>'}</h3>`;
    }
    if (ex.chapitre !== chapitre) {
      chapitre = ex.chapitre;
      html += `<h3 class="section-title">${esc(chapitre || '')}</h3>`;
    }
    const quota = weeklyQuota(ex);
    html += `<details class="ex-detail${isActive(ex) ? '' : ' off'}">
      <summary>
        <span class="ex-row-title">${esc(ex.titre)}</span>
        <span class="ex-row-meta">${ex.duree_min ? `${ex.duree_min} min` : 'à ton rythme'} · ${esc(ex.frequence_txt || 'libre')}</span>
      </summary>
      <p class="ex-objectif">${esc(ex.objectif)}</p>
      <div class="ex-steps">${ex.etapes.map(p => `<p>${esc(p)}</p>`).join('')}</div>
      <div class="deck-actions">
        <button class="btn ghost" data-active="${ex.id}"${palierActif(ex.palier) ? '' : ' disabled'}>${
          T().active[ex.id] === false ? 'Réactiver' : 'Écarter'}</button>
        <button class="btn ghost" data-add-today="${ex.id}"${isActive(ex) ? '' : ' disabled'}>Ajouter à aujourd’hui</button>
      </div>
      <p class="settings-note">${quota ? `Objectif : ${quota} séance${quota > 1 ? 's' : ''} par semaine.` : 'Sans quota : les séances sont simplement comptées.'}</p>
    </details>`;
  }
  $('#voie-catalog-list').innerHTML = html;
}

/* ================= semaine ================= */

function renderWeek() {
  const debut = weekStart(A.today());
  const fin = A.addDays(debut, 6);
  const sem = sessionsBetween(debut, fin);
  const minutes = Math.round(sem.reduce((a, s) => a + s.ms, 0) / 60000);

  const suivis = activeExercices().filter(ex => weeklyQuota(ex) !== null);
  const atteints = suivis.filter(ex => doneCount(ex.id, debut, fin) >= weeklyQuota(ex)).length;

  $('#voie-week-tiles').innerHTML = [
    [sem.length, 'séances cette semaine'],
    [`${minutes} min`, 'de pratique'],
    [`${atteints} / ${suivis.length}`, 'exercices au quota'],
    [streak(), 'jours d’affilée'],
  ].map(([v, l]) => `<div class="tile"><div class="tile-value">${v}</div><div class="tile-label">${l}</div></div>`).join('');

  renderActivity();

  const quotas = $('#voie-quotas');
  if (!activeExercices().length) {
    quotas.innerHTML = `<div class="chart-card"><p class="deck-sub" style="margin:0">
      Aucun exercice actif : ouvre un palier dans le catalogue.</p></div>`;
    return;
  }
  let html = '<div class="chart-card">';
  for (const ex of activeExercices()) {
    const quota = weeklyQuota(ex);
    const fait = doneCount(ex.id, debut, fin);
    const pct = quota ? Math.min(100, (fait / quota) * 100) : (fait ? 100 : 0);
    html += `<div class="quota">
      <div class="quota-head">
        <span class="quota-title">${esc(ex.titre)}</span>
        <span class="quota-count">${fait}${quota ? ` / ${quota}` : ''}</span>
      </div>
      <div class="quota-bar"><div style="width:${pct}%"></div></div>
    </div>`;
  }
  quotas.innerHTML = html + '</div>';
}

function renderActivity() {
  const parJour = {};
  for (const s of T().sessions) {
    const k = A.dayKey(s.t);
    parJour[k] = (parJour[k] || 0) + 1;
  }
  const jours = [];
  let d = A.addDays(A.today(), -13);
  for (let i = 0; i < 14; i++) { jours.push(d); d = A.addDays(d, 1); }
  const max = Math.max(2, ...jours.map(k => parJour[k] || 0));

  $('#voie-activity').innerHTML = jours.map(k => {
    const v = parJour[k] || 0;
    return `<div class="activity-col" data-tip="${k.slice(8)}/${k.slice(5, 7)} — ${v} séance${v > 1 ? 's' : ''}">
      <div class="seg good" style="height:${(v / max) * 100}%"></div>
    </div>`;
  }).join('');

  let lab = $('#voie-activity').parentElement.querySelector('.activity-labels');
  if (!lab) {
    lab = document.createElement('div');
    lab.className = 'activity-labels';
    $('#voie-activity').after(lab);
  }
  lab.innerHTML = jours.map(k => `<span>${Number(k.slice(8))}</span>`).join('');
}

/* ================= minuteur =================
   Le temps se calcule à partir d'un horodatage, jamais par accumulation de
   setInterval : les navigateurs bridant les timers en arrière-plan, un compteur
   incrémental dériverait dès que l'écran s'éteint — précisément ce qui arrive
   pendant un exercice de respiration. */

function elapsed() {
  if (!timer) return 0;
  return timer.accumulated + (timer.running ? Date.now() - timer.startedAt : 0);
}

function openTimer(id) {
  const ex = byId.get(id);
  if (!ex) return;
  if (timer && timer.id !== id && timer.running && !confirm('Une séance est en cours. La remplacer ?')) return;
  if (!timer || timer.id !== id) {
    timer = {
      id,
      target: ex.duree_min ? ex.duree_min * 60000 : null,  // null => chronomètre
      accumulated: 0, startedAt: 0, running: false, done: false,
    };
  }
  $('#timer-chapter').textContent = ex.chapitre || '';
  $('#timer-title').textContent = ex.titre;
  $('#timer-goal').textContent = timer.target
    ? `Objectif : ${ex.duree_min} minutes · ${ex.frequence_txt || 'libre'}`
    : `À ton rythme · ${ex.frequence_txt || 'libre'}`;
  $('#timer-steps-body').innerHTML =
    `<p class="ex-objectif">${esc(ex.objectif)}</p>` + ex.etapes.map(p => `<p>${esc(p)}</p>`).join('');
  $('#timer-log').hidden = true;
  $('#timer-note').value = '';
  A.goto('voie-timer');
  paintTimer();
}

function paintTimer() {
  if (!timer) return;
  const ms = elapsed();
  const reste = timer.target ? timer.target - ms : null;
  const clock = $('#timer-clock');
  clock.textContent = fmtDuration(reste !== null ? Math.max(0, reste) : ms);
  clock.classList.toggle('over', reste !== null && reste <= 0);
  $('#timer-toggle').textContent = timer.running ? 'Pause' : (ms ? 'Reprendre' : 'Démarrer');

  if (reste !== null && reste <= 0 && !timer.done) {
    timer.done = true;
    stopTimer();
    // l'écran a pu rester éteint bien après la sonnerie — et c'est le cas normal
    // sur un exercice de respiration. Seule la durée visée compte, sinon la
    // séance serait créditée de tout le temps de veille.
    timer.accumulated = timer.target;
    ring();
    finishTimer();
    paintTimer();
  }
}

let tick = null;
function startTimer() {
  if (!timer || timer.running) return;
  timer.startedAt = Date.now();
  timer.running = true;
  clearInterval(tick);
  tick = setInterval(paintTimer, 250);
  requestWakeLock();
  paintTimer();
}

function stopTimer() {
  if (!timer || !timer.running) return;
  timer.accumulated = elapsed();
  timer.running = false;
  clearInterval(tick);
  tick = null;
  releaseWakeLock();
  paintTimer();
}

function finishTimer() {
  if (!timer) return;
  stopTimer();
  const ms = elapsed();
  $('#timer-log-sub').textContent =
    `${fmtDuration(ms)} de pratique. Enregistrer cette séance ?`;
  $('#timer-log').hidden = false;
  $('#timer-log').scrollIntoView({ behavior: 'smooth', block: 'nearest' });
}

function saveSession(id, ms, note) {
  T().sessions.push({ t: Date.now(), id, ms, note: note || '' });
  // une séance faite hors planning rejoint le planning du jour : la vue
  // « aujourd'hui » doit refléter ce qui a réellement été pratiqué
  if (!planOf(A.today()).includes(id)) togglePlan(id, true);
  A.save();
}

/* réveil de l'écran pendant la séance, ignoré si le navigateur ne sait pas faire */
let wakeLock = null;
async function requestWakeLock() {
  if (!('wakeLock' in navigator)) return;
  try { wakeLock = await navigator.wakeLock.request('screen'); } catch (e) { wakeLock = null; }
}
function releaseWakeLock() {
  if (wakeLock) { wakeLock.release().catch(() => {}); wakeLock = null; }
}
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') {
    if (timer && timer.running) { requestWakeLock(); paintTimer(); }
  }
});

/* bip de fin, synthétisé : pas de fichier son à embarquer */
function ring() {
  if (navigator.vibrate) navigator.vibrate([200, 100, 200]);
  try {
    const ctx = new (window.AudioContext || window.webkitAudioContext)();
    const gain = ctx.createGain();
    gain.connect(ctx.destination);
    gain.gain.setValueAtTime(0.0001, ctx.currentTime);
    gain.gain.exponentialRampToValueAtTime(0.25, ctx.currentTime + 0.02);
    gain.gain.exponentialRampToValueAtTime(0.0001, ctx.currentTime + 1.1);
    const osc = ctx.createOscillator();
    osc.type = 'sine';
    osc.frequency.setValueAtTime(660, ctx.currentTime);
    osc.frequency.setValueAtTime(880, ctx.currentTime + 0.25);
    osc.connect(gain);
    osc.start();
    osc.stop(ctx.currentTime + 1.2);
    osc.onended = () => ctx.close();
  } catch (e) { /* audio indisponible : la vibration suffira */ }
}

/* ================= branchements ================= */

$('#voie-unlock').addEventListener('submit', async e => {
  e.preventDefault();
  const btn = $('#voie-unlock-btn');
  const msg = $('#voie-lock-msg');
  const pass = $('#voie-pass').value;
  if (!pass) return;
  if (!window.isSecureContext || !crypto.subtle) {
    msg.textContent = 'Le déchiffrement exige une origine sûre (https, ou 127.0.0.1 en local).';
    return;
  }
  btn.disabled = true;
  btn.textContent = 'Ouverture…';
  msg.textContent = 'Dérivation de la clé…';
  try {
    await unlock(pass);
    $('#voie-pass').value = '';
    msg.textContent = 'Catalogue chiffré. Saisis la phrase de passe pour l’ouvrir.';
    renderHomeCard();
  } catch (err) {
    msg.textContent = err instanceof TypeError || /introuvable/.test(err.message)
      ? 'Catalogue introuvable — le fichier chiffré n’a pas pu être chargé.'
      : 'Phrase de passe incorrecte.';
  } finally {
    btn.disabled = false;
    btn.textContent = 'Ouvrir';
  }
});

$('#voie-go-today').addEventListener('click', () => A.goto('voie-today'));
$('#voie-go-catalog').addEventListener('click', () => A.goto('voie-catalog'));
$('#voie-go-week').addEventListener('click', () => A.goto('voie-week'));

$('#voie-compose').addEventListener('click', () => { composing = !composing; renderToday(); });
$('#voie-picker-done').addEventListener('click', () => { composing = false; renderToday(); });

$('#voie-picker-list').addEventListener('change', e => {
  const id = e.target.dataset && e.target.dataset.pick;
  if (!id) return;
  togglePlan(id, e.target.checked);
  renderHomeCard();
});

$('#voie-apply-template').addEventListener('click', () => {
  const modele = T().template[new Date().getDay()] || [];
  const plan = planOf(A.today()).slice();
  for (const id of modele) if (!plan.includes(id)) plan.push(id);
  T().plan[A.today()] = plan;
  A.save();
  renderToday();
});

$('#voie-save-template').addEventListener('click', () => {
  const dow = new Date().getDay();
  T().template[dow] = planOf(A.today()).slice();
  A.save();
  renderToday();
});

$('#voie-today-list').addEventListener('click', e => {
  const btn = e.target.closest('button');
  if (!btn) return;
  if (btn.dataset.timer) { openTimer(btn.dataset.timer); return; }
  const id = btn.dataset.toggleDone;
  if (!id) return;
  const t = A.today();
  const faite = sessionsBetween(t, t).find(s => s.id === id);
  if (faite) {
    T().sessions = T().sessions.filter(s => s !== faite);
  } else {
    const ex = byId.get(id);
    T().sessions.push({ t: Date.now(), id, ms: (ex && ex.duree_min ? ex.duree_min * 60000 : 0), note: '' });
  }
  A.save();
  renderToday();
});

$('#voie-paliers').addEventListener('click', e => {
  const btn = e.target.closest('[data-palier]');
  if (!btn) return;
  const p = btn.dataset.palier;
  T().paliers[p] = !palierActif(p);
  A.save();
  renderCatalog();
});

$('#voie-catalog-list').addEventListener('click', e => {
  const btn = e.target.closest('button');
  if (!btn) return;
  if (btn.dataset.active) {
    const id = btn.dataset.active;
    T().active[id] = T().active[id] === false ? true : false;
    A.save();
    renderCatalog();
  } else if (btn.dataset.addToday) {
    togglePlan(btn.dataset.addToday, true);
    A.goto('voie-today');
  }
});

$('#timer-toggle').addEventListener('click', () => {
  if (!timer) return;
  timer.running ? stopTimer() : startTimer();
});
$('#timer-finish').addEventListener('click', finishTimer);
$('#timer-save').addEventListener('click', () => {
  if (!timer) return;
  saveSession(timer.id, elapsed(), $('#timer-note').value.trim());
  timer = null;
  A.goto('voie-today');
});
$('#timer-discard').addEventListener('click', () => {
  timer = null;
  A.goto('voie-today');
});

$('#voie-forget').addEventListener('click', () => {
  if (!confirm('Oublier la phrase de passe et purger le catalogue de cet appareil ?')) return;
  forget();
  renderHomeCard();
  A.goto('home');
});

/* ================= interface exposée à app.js ================= */

window.Voie = {
  onShow(view) {
    if (view === 'home') renderHomeCard();
    if (!unlocked() && view.startsWith('voie-')) { A.goto('home'); return; }
    if (view === 'voie-today') renderToday();
    if (view === 'voie-catalog') renderCatalog();
    if (view === 'voie-week') renderWeek();
    if (view !== 'voie-timer') { clearInterval(tick); tick = null; }
    if (view === 'voie-timer' && timer && timer.running) {
      clearInterval(tick);
      tick = setInterval(paintTimer, 250);
      paintTimer();
    }
  },
  /** Retour : les vues d'entraînement remontent d'un cran. */
  back(view) {
    if (view === 'voie-timer' || view === 'voie-week') { A.goto('voie-today'); return true; }
    return false;
  },
};

/* ================= démarrage ================= */

try {
  const cached = localStorage.getItem(CACHE_KEY);
  if (cached) setCatalogue(JSON.parse(cached));
} catch (e) {
  localStorage.removeItem(CACHE_KEY);   // cache corrompu : on redemandera la passe
}
renderHomeCard();

})();
