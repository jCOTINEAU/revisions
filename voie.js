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
const JOURS_COURT = ['D', 'L', 'M', 'M', 'J', 'V', 'S'];
const SLOTS = ['am', 'pm', 'flow'];
const SLOT_LABEL = { am: 'Matin', pm: 'Soir', flow: 'Au fil de l’eau' };
const PREFS = [
  ['any', 'Indifférent'], ['am', 'Matin'], ['pm', 'Soir'], ['flow', 'Au fil de l’eau'],
];

let exercices = [];            // catalogue déchiffré
let byId = new Map();
let paliers = [];              // dans l'ordre du livre
let composing = false;         // le sélecteur du jour est-il ouvert ?
let timer = null;              // séance en cours
let moving = null;             // { date, slot, id } en cours de déplacement
let weekOffset = 0;            // 0 = semaine courante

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

/** Le planning d'un jour, toujours sous sa forme à créneaux. */
function planOf(date) {
  const p = T().plan[date];
  if (!p) return { am: [], pm: [], flow: [] };
  if (Array.isArray(p)) return { am: p, pm: [], flow: [] };   // ancienne forme
  return Object.assign({ am: [], pm: [], flow: [] }, p);
}

/** Tous les exercices d'un jour, créneaux confondus. */
function dayIds(date) {
  const p = planOf(date);
  return [...p.am, ...p.pm, ...p.flow];
}

function writePlan(date, plan) {
  T().plan[date] = plan;
  A.save();
}

/** Durée retenue pour le budget : perso, sinon celle du livre, sinon le défaut. */
function dureeOf(ex) {
  const perso = T().duree[ex.id];
  if (typeof perso === 'number' && perso > 0) return perso;
  return ex.duree_min || T().defaultDuree;
}

/** Un exercice à plus d'une séance par jour ne peut pas tenir dans deux créneaux :
    il va au fil de l'eau, qu'on l'ait réglé ou non. */
function prefOf(ex) {
  const f = ex.frequence || {};
  if (f.per === 'day' && f.n > 1) return 'flow';
  return T().pref[ex.id] || 'any';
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

/** Un seul passage sur le journal : id -> { total, last }. Sert à l'ordonnanceur
    comme à l'affichage des compteurs. */
function stats() {
  const m = new Map();
  for (const s of T().sessions) {
    const e = m.get(s.id) || { total: 0, last: null };
    e.total++;
    const k = A.dayKey(s.t);
    if (!e.last || k > e.last) e.last = k;
    m.set(s.id, e);
  }
  return m;
}

function daysBetween(from, to) {
  const [y1, m1, d1] = from.split('-').map(Number);
  const [y2, m2, d2] = to.split('-').map(Number);
  return Math.round((new Date(y2, m2 - 1, d2) - new Date(y1, m1 - 1, d1)) / 86400000);
}

/* ================= ordonnanceur à dette =================
   Une semaine n'a pas à couvrir le palier : la progression se fait semaine après
   semaine. On ne cherche donc pas à tout caser, mais à prendre ce qui est le plus
   en retard sur sa cadence.

     intervalIdeal = 7 / quota hebdo        (4 fois/semaine -> 1,75 jour)
     dette         = jours depuis la dernière séance / intervalIdeal

   Placer un exercice remet sa date à jour, sa dette retombe, et il laisse la place
   aux autres : c'est ce qui espace un 3x/semaine sur trois jours distincts sans
   qu'aucune règle ne le demande. */

const JAMAIS_FAIT = 1e6;   // priorité d'introduction des exercices neufs

function dette(ex, dernier, jour) {
  if (!dernier) return JAMAIS_FAIT;
  const quota = weeklyQuota(ex);
  if (!quota) return 0;
  return daysBetween(dernier, jour) / (7 / quota);
}

/** Calcule le planning d'une semaine sans rien écrire — testable seule. */
function planifierSemaine(debut) {
  const st = stats();
  const candidats = activeExercices();
  const dernier = new Map(candidats.map(ex => [ex.id, (st.get(ex.id) || {}).last || null]));
  const posesSemaine = new Map(candidats.map(ex => [ex.id, 0]));
  const plan = {};
  const nonPlaces = [];

  const jours = [];
  for (let i = 0; i < 7; i++) jours.push(A.addDays(debut, i));

  // 1. au fil de l'eau : tous les jours, hors budget
  const flow = candidats.filter(ex => prefOf(ex) === 'flow');
  for (const jour of jours) plan[jour] = { am: [], pm: [], flow: flow.map(ex => ex.id) };

  // 2. créneaux, dans l'ordre chronologique
  for (const jour of jours) {
    for (const slot of ['am', 'pm']) {
      let reste = T().slots[slot] || 0;
      for (;;) {
        const pris = new Set([...plan[jour].am, ...plan[jour].pm]);
        const possibles = candidats.filter(ex => {
          if (prefOf(ex) === 'flow') return false;
          const p = prefOf(ex);
          if (p !== 'any' && p !== slot) return false;
          if (pris.has(ex.id)) return false;                       // pas deux fois le même jour
          const quota = weeklyQuota(ex);
          if (quota && posesSemaine.get(ex.id) >= quota) return false;  // plafond hebdo
          if (!quota && posesSemaine.get(ex.id) >= 1) return false;     // libre : une fois
          return dureeOf(ex) <= reste;
        });
        if (!possibles.length) break;
        // le plus endetté *qui rentre* : les gros morceaux passent quand le créneau
        // est frais, les courts comblent les miettes
        possibles.sort((a, b) =>
          dette(b, dernier.get(b.id), jour) - dette(a, dernier.get(a.id), jour)
          || dureeOf(b) - dureeOf(a));
        const ex = possibles[0];
        plan[jour][slot].push(ex.id);
        reste -= dureeOf(ex);
        dernier.set(ex.id, jour);
        posesSemaine.set(ex.id, posesSemaine.get(ex.id) + 1);
      }
    }
  }

  // 3. ce qui n'a pas trouvé de place, pour que le débordement ne soit pas muet.
  //    Un exercice plus long que le créneau qui pourrait l'accueillir ne rentrera
  //    jamais : ce n'est pas un manque de place cette semaine, c'est un réglage à
  //    revoir, et le dire évite de promettre un rattrapage qui n'arrivera pas.
  for (const ex of candidats) {
    const quota = weeklyQuota(ex);
    if (prefOf(ex) === 'flow' || !quota) continue;
    const manque = quota - posesSemaine.get(ex.id);
    if (manque <= 0) continue;
    const p = prefOf(ex);
    const plafond = p === 'any'
      ? Math.max(T().slots.am || 0, T().slots.pm || 0)
      : (T().slots[p] || 0);
    nonPlaces.push({ ex, manque, tropLong: dureeOf(ex) > plafond });
  }
  return { plan, nonPlaces };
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
  const ids = dayIds(t);
  const faits = new Set(sessionsBetween(t, t).map(s => s.id));
  $('#voie-planned').textContent = ids.length;
  $('#voie-done').textContent = ids.filter(id => faits.has(id)).length;
}

/** Une ligne d'exercice, réutilisée par « aujourd'hui » et par le planning. */
function exRow(id, { date, slot, fait = false, actions = true }) {
  const ex = byId.get(id);
  if (!ex) return '';
  const enCours = timer && timer.id === id;
  const duree = ex.duree_min || T().duree[id] ? `${dureeOf(ex)} min` : 'à ton rythme';
  return `<div class="ex-row${fait ? ' done' : ''}">
    <div class="ex-row-main">
      <div class="ex-row-title">${fait ? '✓ ' : ''}${esc(ex.titre)}</div>
      <div class="ex-row-meta">${esc(duree)} · ${esc(ex.frequence_txt || 'libre')}${
        enCours ? ' · <b>en cours</b>' : ''}</div>
    </div>
    ${actions ? `<button class="icon-btn" data-timer="${id}" aria-label="Minuteur">⏱</button>
    <button class="icon-btn" data-toggle-done="${id}" aria-label="${fait ? 'Annuler' : 'Marquer fait'}">${fait ? '↺' : '✓'}</button>` : ''}
    <button class="icon-btn" data-move="${id}" data-date="${date}" data-slot="${slot}" aria-label="Déplacer">⇄</button>
    <button class="icon-btn danger" data-remove="${id}" data-date="${date}" aria-label="Retirer du planning">✕</button>
  </div>${moving && moving.id === id && moving.date === date && moving.slot === slot ? moverHtml() : ''}`;
}

/** Sélecteur de déplacement : pastilles de jour + choix du créneau. */
function moverHtml() {
  const debut = weekStart(moving.date);
  const jours = [];
  for (let i = 0; i < 7; i++) jours.push(A.addDays(debut, i));
  return `<div class="mover">
    <div class="mover-days">${jours.map(d => {
      const dow = new Date(...d.split('-').map((v, i) => i === 1 ? v - 1 : +v)).getDay();
      return `<button class="day-chip${d === moving.date ? ' active' : ''}" data-move-date="${d}">${JOURS_COURT[dow]}</button>`;
    }).join('')}</div>
    <div class="seg mover-slots">${SLOTS.map(s =>
      `<button class="${s === moving.slot ? 'active' : ''}" data-move-slot="${s}">${SLOT_LABEL[s]}</button>`
    ).join('')}</div>
    <button class="btn ghost" data-move-cancel>Fermer</button>
  </div>`;
}

function moveTo(date, slot) {
  const from = planOf(moving.date);
  from[moving.slot] = from[moving.slot].filter(x => x !== moving.id);
  writePlan(moving.date, from);
  const to = planOf(date);
  if (!to[slot].includes(moving.id)) to[slot].push(moving.id);
  writePlan(date, to);
  moving = { id: moving.id, date, slot };
}

/* ================= aujourd'hui ================= */

function renderToday() {
  const t = A.today();
  const plan = planOf(t);
  const ids = dayIds(t);
  const sessionsDuJour = sessionsBetween(t, t);
  const faits = new Set(sessionsDuJour.map(s => s.id));
  const minutes = Math.round(sessionsDuJour.reduce((a, s) => a + s.ms, 0) / 60000);

  $('#voie-today-tiles').innerHTML = [
    [`${ids.filter(id => faits.has(id)).length} / ${ids.length}`, 'séances du jour'],
    [`${minutes} min`, 'de pratique aujourd’hui'],
    [streak(), 'jours d’affilée'],
  ].map(([v, l]) => `<div class="tile"><div class="tile-value">${v}</div><div class="tile-label">${l}</div></div>`).join('');

  const list = $('#voie-today-list');
  if (!ids.length) {
    list.innerHTML = `<div class="chart-card"><p class="deck-sub" style="margin:0">
      Rien de prévu aujourd’hui. « Composer la journée » pour choisir tes exercices,
      ou « Remplir ma semaine » depuis Ma semaine.</p></div>`;
  } else {
    list.innerHTML = SLOTS.filter(s => plan[s].length).map(slot => {
      const charge = slot === 'flow' ? '' :
        ` <span class="slot-load">${plan[slot].reduce((a, id) =>
          a + (byId.get(id) ? dureeOf(byId.get(id)) : 0), 0)} / ${T().slots[slot]} min</span>`;
      return `<h3 class="section-title">${SLOT_LABEL[slot]}${charge}</h3>` +
        plan[slot].map(id => exRow(id, { date: t, slot, fait: faits.has(id) })).join('');
    }).join('');
  }

  const dow = new Date().getDay();
  const modele = T().template[dow] || { am: [], pm: [], flow: [] };
  const nModele = SLOTS.reduce((a, s) => a + (modele[s] || []).length, 0);
  $('#voie-apply-template').disabled = !nModele;
  $('#voie-save-template').disabled = !ids.length;
  $('#voie-today-note').textContent = nModele
    ? `Ton modèle du ${JOURS[dow]} compte ${nModele} exercice${nModele > 1 ? 's' : ''}.`
    : `Aucun modèle enregistré pour le ${JOURS[dow]}.`;

  renderPicker();
}

function renderPicker() {
  $('#voie-picker').hidden = !composing;
  $('#voie-compose').textContent = composing ? 'Fermer le sélecteur' : 'Composer la journée';
  if (!composing) return;

  const plan = new Set(dayIds(A.today()));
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

/** Ajoute ou retire un exercice du jour. Le créneau suit sa préférence. */
function togglePlan(id, on, date = A.today()) {
  const plan = planOf(date);
  const ex = byId.get(id);
  for (const s of SLOTS) plan[s] = plan[s].filter(x => x !== id);
  if (on) {
    const p = ex ? prefOf(ex) : 'any';
    plan[p === 'any' ? 'am' : p].push(id);
  }
  writePlan(date, plan);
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

  const compteurs = stats();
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
    const st = compteurs.get(ex.id) || { total: 0, last: null };
    const fige = (ex.frequence || {}).per === 'day' && ex.frequence.n > 1;
    html += `<details class="ex-detail${isActive(ex) ? '' : ' off'}">
      <summary>
        <span class="ex-row-title">${esc(ex.titre)}</span>
        <span class="ex-row-meta">${ex.duree_min ? `${ex.duree_min} min` : 'à ton rythme'} · ${esc(ex.frequence_txt || 'libre')} · fait ${st.total} fois</span>
      </summary>
      <p class="ex-objectif">${esc(ex.objectif)}</p>
      <div class="ex-steps">${ex.etapes.map(p => `<p>${esc(p)}</p>`).join('')}</div>

      <h3 class="section-title">Quand le placer</h3>
      <div class="seg pref-seg">${PREFS.map(([v, l]) =>
        `<button data-pref="${ex.id}" data-pref-val="${v}"${prefOf(ex) === v ? ' class="active"' : ''}${
          fige ? ' disabled' : ''}>${l}</button>`).join('')}</div>
      ${fige ? '<p class="settings-note">Plus d’une séance par jour : toujours au fil de l’eau, deux créneaux n’y suffiraient pas.</p>' : ''}

      <label class="duree-label">Durée retenue pour le planning
        <input type="number" min="1" max="180" data-duree="${ex.id}"
               value="${dureeOf(ex)}" placeholder="${ex.duree_min || T().defaultDuree}">
      </label>

      <div class="deck-actions">
        <button class="btn ghost" data-active="${ex.id}"${palierActif(ex.palier) ? '' : ' disabled'}>${
          T().active[ex.id] === false ? 'Réactiver' : 'Écarter'}</button>
        <button class="btn ghost" data-add-today="${ex.id}"${isActive(ex) ? '' : ' disabled'}>Ajouter à aujourd’hui</button>
      </div>
      <p class="settings-note">${quota ? `Objectif : ${quota} séance${quota > 1 ? 's' : ''} par semaine.` : 'Sans quota : les séances sont simplement comptées.'}
        Fait ${st.total} fois${st.last ? `, la dernière le ${fmtDate(st.last)}` : ' — jamais encore'}.</p>
    </details>`;
  }
  $('#voie-catalog-list').innerHTML = html;
}

function fmtDate(d) {
  return `${d.slice(8)}/${d.slice(5, 7)}`;
}

/* ================= semaine ================= */

function semaineCourante() {
  return A.addDays(weekStart(A.today()), weekOffset * 7);
}

function renderWeek() {
  const debut = semaineCourante();
  const fin = A.addDays(debut, 6);
  const sem = sessionsBetween(debut, fin);
  const minutes = Math.round(sem.reduce((a, s) => a + s.ms, 0) / 60000);
  const aujourdhui = A.today();

  const suivis = activeExercices().filter(ex => weeklyQuota(ex) !== null);
  const atteints = suivis.filter(ex => doneCount(ex.id, debut, fin) >= weeklyQuota(ex)).length;

  $('#voie-week-label').textContent = weekOffset === 0
    ? `Semaine du ${fmtDate(debut)}`
    : `Semaine du ${fmtDate(debut)} (${weekOffset > 0 ? '+' : ''}${weekOffset})`;

  $('#voie-week-tiles').innerHTML = [
    [sem.length, 'séances cette semaine'],
    [`${minutes} min`, 'de pratique'],
    [`${atteints} / ${suivis.length}`, 'exercices au quota'],
    [streak(), 'jours d’affilée'],
  ].map(([v, l]) => `<div class="tile"><div class="tile-value">${v}</div><div class="tile-label">${l}</div></div>`).join('');

  // le planning, jour par jour
  const grille = $('#voie-week-grid');
  let vide = true;
  let html = '';
  for (let i = 0; i < 7; i++) {
    const date = A.addDays(debut, i);
    const plan = planOf(date);
    const faits = new Set(sessionsBetween(date, date).map(s => s.id));
    const n = dayIds(date).length;
    if (n) vide = false;
    html += `<div class="day-card${date === aujourdhui ? ' today' : ''}">
      <div class="day-head"><b>${JOURS[new Date(date.slice(0, 4), +date.slice(5, 7) - 1, date.slice(8)).getDay()]}</b>
        <span class="ex-row-meta">${fmtDate(date)}${date === aujourdhui ? ' · aujourd’hui' : ''}</span></div>`;
    if (!n) {
      html += `<p class="settings-note" style="margin:6px 0 0">Rien de prévu.</p>`;
    } else {
      for (const slot of SLOTS) {
        if (!plan[slot].length) continue;
        const charge = plan[slot].reduce((a, id) =>
          a + (byId.get(id) ? dureeOf(byId.get(id)) : 0), 0);
        const budget = T().slots[slot];
        html += `<div class="slot">
          <div class="slot-head">${SLOT_LABEL[slot]}${
            budget ? `<span class="slot-load${charge > budget ? ' over' : ''}">${charge} / ${budget} min</span>` : ''}</div>`;
        html += plan[slot].map(id => exRow(id, { date, slot, fait: faits.has(id), actions: false })).join('');
        html += `</div>`;
      }
    }
    html += `</div>`;
  }
  grille.innerHTML = html;
  $('#voie-week-empty').hidden = !vide;

  renderActivity();

  // bilan : ce qui a été fait, au total et sur la semaine
  const compteurs = stats();
  const bilan = $('#voie-quotas');
  if (!activeExercices().length) {
    bilan.innerHTML = `<div class="chart-card"><p class="deck-sub" style="margin:0">
      Aucun exercice actif : ouvre un palier dans le catalogue.</p></div>`;
    return;
  }
  let b = '<div class="chart-card">';
  for (const ex of activeExercices()) {
    const quota = weeklyQuota(ex);
    const fait = doneCount(ex.id, debut, fin);
    const st = compteurs.get(ex.id) || { total: 0, last: null };
    const pct = quota ? Math.min(100, (fait / quota) * 100) : (fait ? 100 : 0);
    b += `<div class="quota">
      <div class="quota-head">
        <span class="quota-title">${esc(ex.titre)}</span>
        <span class="quota-count">${fait}${quota ? ` / ${quota}` : ''}</span>
      </div>
      <div class="quota-bar"><div style="width:${pct}%"></div></div>
      <div class="quota-sub">${st.total} au total${st.last ? ` · dernière le ${fmtDate(st.last)}` : ' · jamais fait'}</div>
    </div>`;
  }
  bilan.innerHTML = b + '</div>';
}

/** « Remplir ma semaine » : remplace la semaine par une répartition neuve. */
function remplirSemaine() {
  const debut = semaineCourante();
  if (!activeExercices().length) {
    alert('Aucun exercice actif : ouvre un palier dans le catalogue.');
    return;
  }
  const occupee = Array.from({ length: 7 }, (_, i) => dayIds(A.addDays(debut, i)).length)
    .some(n => n > 0);
  if (occupee && !confirm('Remplacer toute la semaine par une nouvelle répartition ?')) return;

  const { plan, nonPlaces } = planifierSemaine(debut);
  for (const date of Object.keys(plan)) T().plan[date] = plan[date];
  A.save();
  moving = null;
  renderWeek();

  const total = Object.values(plan).reduce((a, p) => a + p.am.length + p.pm.length, 0);
  const trop = nonPlaces.filter(n => n.tropLong);
  const serre = nonPlaces.filter(n => !n.tropLong);
  const bouts = [`${total} séances placées.`];
  if (serre.length) {
    bouts.push('Pas la place cette semaine pour ' +
      serre.slice(0, 3).map(n => `${n.ex.titre} (−${n.manque})`).join(', ') +
      (serre.length > 3 ? `, et ${serre.length - 3} autres` : '') +
      ' — la semaine prochaine les fera remonter en premier.');
  }
  if (trop.length) {
    bouts.push('Trop long pour tes créneaux, donc jamais programmable en l’état : ' +
      trop.map(n => `${n.ex.titre} (${dureeOf(n.ex)} min)`).join(', ') +
      '. Allonge le créneau dans les réglages, ou fixe-lui une durée plus courte dans le catalogue.');
  }
  if (!nonPlaces.length) bouts.push('Tous les quotas de la semaine sont couverts.');
  $('#voie-week-report').textContent = bouts.join(' ');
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
  if (!dayIds(A.today()).includes(id)) togglePlan(id, true);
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
  const modele = T().template[new Date().getDay()] || {};
  const plan = planOf(A.today());
  for (const s of SLOTS) {
    for (const id of modele[s] || []) if (!plan[s].includes(id)) plan[s].push(id);
  }
  writePlan(A.today(), plan);
  renderToday();
});

$('#voie-save-template').addEventListener('click', () => {
  const plan = planOf(A.today());
  T().template[new Date().getDay()] = { am: [...plan.am], pm: [...plan.pm], flow: [...plan.flow] };
  A.save();
  renderToday();
});

/** Gestes communs aux lignes d'exercice : minuteur, fait/défait, déplacement. */
function onRowClick(e, apres) {
  const btn = e.target.closest('button');
  if (!btn) return false;
  const d = btn.dataset;

  if (d.timer) { openTimer(d.timer); return true; }

  if (d.move !== undefined) {
    const meme = moving && moving.id === d.move && moving.date === d.date && moving.slot === d.slot;
    moving = meme ? null : { id: d.move, date: d.date, slot: d.slot };
    apres(); return true;
  }
  if (d.moveCancel !== undefined) { moving = null; apres(); return true; }

  if (d.remove) {
    // retire l'exercice de ce jour-là seulement ; la séance déjà enregistrée,
    // elle, reste : elle raconte ce qui a eu lieu
    togglePlan(d.remove, false, d.date);
    if (moving && moving.id === d.remove && moving.date === d.date) moving = null;
    apres(); return true;
  }
  if (d.moveDate) { moveTo(d.moveDate, moving.slot); apres(); return true; }
  if (d.moveSlot) { moveTo(moving.date, d.moveSlot); apres(); return true; }

  if (d.toggleDone) {
    const t = A.today();
    const faite = sessionsBetween(t, t).find(s => s.id === d.toggleDone);
    if (faite) {
      T().sessions = T().sessions.filter(s => s !== faite);
    } else {
      const ex = byId.get(d.toggleDone);
      T().sessions.push({ t: Date.now(), id: d.toggleDone, ms: (ex ? dureeOf(ex) : 0) * 60000, note: '' });
    }
    A.save();
    apres(); return true;
  }
  return false;
}

$('#voie-today-list').addEventListener('click', e => onRowClick(e, renderToday));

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
  const d = btn.dataset;
  if (d.active) {
    T().active[d.active] = T().active[d.active] === false ? true : false;
    A.save();
    renderCatalog();
  } else if (d.addToday) {
    togglePlan(d.addToday, true);
    A.goto('voie-today');
  } else if (d.pref) {
    T().pref[d.pref] = d.prefVal;
    A.save();
    renderCatalog();
  }
});

// durée personnalisée : vidée, on retombe sur celle du livre
$('#voie-catalog-list').addEventListener('change', e => {
  const id = e.target.dataset && e.target.dataset.duree;
  if (!id) return;
  const v = parseInt(e.target.value, 10);
  if (!v || v < 1) delete T().duree[id]; else T().duree[id] = v;
  A.save();
});

$('#voie-fill-week').addEventListener('click', remplirSemaine);
$('#voie-week-prev').addEventListener('click', () => { weekOffset--; moving = null; renderWeek(); });
$('#voie-week-next').addEventListener('click', () => { weekOffset++; moving = null; renderWeek(); });
$('#voie-week-grid').addEventListener('click', e => onRowClick(e, renderWeek));

document.querySelectorAll('[data-slot-budget]').forEach(inp => {
  inp.addEventListener('change', () => {
    const v = parseInt(inp.value, 10);
    if (isNaN(v) || v < 0) return renderVoieSettings();
    T().slots[inp.dataset.slotBudget] = v;
    A.save();
  });
});
$('#voie-default-duree').addEventListener('change', e => {
  const v = parseInt(e.target.value, 10);
  if (isNaN(v) || v < 1) return renderVoieSettings();
  T().defaultDuree = v;
  A.save();
});

function renderVoieSettings() {
  document.querySelectorAll('[data-slot-budget]').forEach(inp => {
    inp.value = T().slots[inp.dataset.slotBudget];
  });
  $('#voie-default-duree').value = T().defaultDuree;
}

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
    if (view === 'settings') renderVoieSettings();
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
