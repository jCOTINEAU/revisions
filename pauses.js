'use strict';
/* Pauses actives : routines courtes de mobilité (nuque, dos, anti-sédentarité)
   guidées pas à pas, avec journal et rappel optionnel.

   Volontairement simple : pas de planning ni de catalogue — quatre routines
   fixes, un bouton GO, un enchaînement minuté, une trace. Les données vivent
   dans db.pauses et suivent l'export/import existant. */
(() => {

const A = window.App;
const $ = sel => document.querySelector(sel);

/* ================= routines =================
   Étapes : { t: titre, c: consigne, s: secondes } ou { t, c, r: répétitions }.
   Règle d'or affichée à l'utilisateur : amplitude confortable, jamais de douleur. */

const ROUTINES = [
  {
    id: 'micro', nom: 'Micro-pause', icone: '⚡',
    sous: 'À répéter dans la journée, debout',
    steps: [
      { t: 'Debout, bouge', c: 'Lève-toi, fais quelques pas, secoue bras et jambes.', s: 40 },
      { t: 'Roulements d’épaules', c: 'Grands cercles vers l’arrière, amples et lents.', r: 10 },
      { t: 'Rentrés de menton', c: 'Recule doucement le menton (double menton), tiens 2 s, relâche.', r: 5 },
      { t: 'Bras au ciel', c: 'Grandis-toi, attrape le ciel, légère extension vers l’arrière.', s: 20 },
      { t: 'Assis-debout', c: 'Lève-toi de ta chaise et rassieds-toi, sans les mains si possible.', r: 10 },
    ],
  },
  {
    id: 'nuque', nom: 'Nuque & épaules', icone: '💆',
    sous: 'Tensions cervicales, assis ou debout',
    steps: [
      { t: 'Rentrés de menton', c: 'Assis grand. Recule doucement le menton, tiens 2 s, relâche. Lentement.', r: 10 },
      { t: 'Inclinaison — droite', c: 'Oreille droite vers l’épaule, épaules basses. La main peut peser doucement, sans tirer.', s: 30 },
      { t: 'Inclinaison — gauche', c: 'Oreille gauche vers l’épaule, épaules basses. Respire dans l’étirement.', s: 30 },
      { t: 'Demi-rotations du cou', c: 'Menton vers une épaule puis l’autre, lentement, amplitude confortable.', r: 8 },
      { t: 'Roulements d’épaules', c: 'Grands cercles vers l’arrière, amples et lents.', r: 15 },
      { t: 'Serre les omoplates', c: 'Rapproche les omoplates comme pour pincer un crayon, tiens 2 s, relâche.', r: 12 },
      { t: 'Ouverture de poitrine', c: 'Debout, mains croisées derrière le dos ou dans l’encadrement d’une porte. Poitrine ouverte, souffle long.', s: 30 },
    ],
  },
  {
    id: 'dos', nom: 'Dos & hanches', icone: '🧍',
    sous: 'Raideurs du dos, au sol et sur chaise',
    steps: [
      { t: 'Chat-vache', c: 'À quatre pattes : dos rond en soufflant, dos creux en inspirant. Au rythme du souffle.', r: 10 },
      { t: 'Extension sur dossier', c: 'Assis, mains derrière la tête : enroule le haut du dos sur le dossier et ouvre vers le plafond.', r: 10 },
      { t: 'Rotation du buste — droite', c: 'Assis, tourne le buste vers la droite, main sur le dossier. Grandis-toi à chaque inspiration.', s: 25 },
      { t: 'Rotation du buste — gauche', c: 'Même chose vers la gauche, sans forcer.', s: 25 },
      { t: 'Fente basse — jambe droite derrière', c: 'Genou droit au sol, l’autre pied devant. Avance doucement le bassin, buste droit.', s: 30 },
      { t: 'Fente basse — jambe gauche derrière', c: 'Genou gauche au sol. Tu dois sentir l’avant de la hanche s’ouvrir, sans douleur.', s: 30 },
      { t: 'Pont fessier', c: 'Allongé, pieds au sol : monte le bassin en serrant les fessiers, redescends lentement.', r: 12 },
      { t: 'Posture de l’enfant', c: 'Assis sur les talons, bras allongés devant, front vers le sol. Souffle long.', s: 45 },
    ],
  },
  {
    id: 'soir', nom: 'Décompression du soir', icone: '🌙',
    sous: 'Au sol, avant le coucher',
    steps: [
      { t: 'Genoux-poitrine', c: 'Allongé sur le dos, ramène les genoux vers la poitrine. Berce-toi légèrement.', s: 45 },
      { t: 'Rotation allongée — droite', c: 'Genoux pliés tombés à droite, épaules au sol, regard à gauche. Laisse peser.', s: 40 },
      { t: 'Rotation allongée — gauche', c: 'Genoux à gauche, regard à droite. Souffle long.', s: 40 },
      { t: 'Figure 4 — droite', c: 'Cheville droite sur le genou gauche, ramène la cuisse gauche vers toi.', s: 30 },
      { t: 'Figure 4 — gauche', c: 'Cheville gauche sur le genou droit, même chose de l’autre côté.', s: 30 },
      { t: 'Chat-vache lent', c: 'Plus lent qu’en journée, au rythme du souffle.', r: 8 },
      { t: 'Respiration ventrale', c: 'Allongé, une main sur le ventre : inspire 4 s par le nez, expire 6 s par la bouche.', s: 60 },
    ],
  },
];
const byId = new Map(ROUTINES.map(r => [r.id, r]));

const REP_SECONDS = 4; // pour estimer la durée d'une étape en répétitions
function dureeMin(r) {
  const s = r.steps.reduce((acc, st) => acc + (st.s || st.r * REP_SECONDS), 0);
  return Math.max(1, Math.round(s / 60));
}

/* ================= données ================= */

function P() {
  const d = A.db;
  d.pauses = d.pauses || {};
  d.pauses.log = Array.isArray(d.pauses.log) ? d.pauses.log : [];
  d.pauses.settings = Object.assign({ remind: 60, from: 9, to: 18 }, d.pauses.settings);
  return d.pauses;
}

function logBetween(from, to) {
  return P().log.filter(e => {
    const k = A.dayKey(e.t);
    return k >= from && k <= to;
  });
}

function streak() {
  const days = new Set(P().log.map(e => A.dayKey(e.t)));
  let s = 0, d = A.today();
  while (days.has(d)) { s++; d = A.addDays(d, -1); }
  return s;
}

/* ================= carte d'accueil ================= */

function renderHomeCard() {
  const t = A.today();
  const auj = logBetween(t, t);
  $('#pauses-today-n').textContent = auj.length;
  $('#pauses-today-min').textContent = Math.round(auj.reduce((a, e) => a + e.ms, 0) / 60000);

  $('#pauses-routines').innerHTML = ROUTINES.map(r => `
    <div class="routine-row">
      <div>
        <b>${r.icone} ${r.nom}</b> <span class="routine-meta">· ~${dureeMin(r)} min</span>
        <div class="routine-meta">${r.sous}</div>
      </div>
      <button class="btn primary small" data-go="${r.id}">GO</button>
    </div>`).join('');

  const cfg = P().settings;
  $('#pauses-remind-line').textContent = nudgeDue()
    ? '⏰ Ça fait un moment — une micro-pause ?'
    : (cfg.remind > 0 ? `Rappel toutes les ${cfg.remind} min (${cfg.from} h – ${cfg.to} h), app ouverte.` : '');
}

/* ================= séance guidée ================= */

let run = null;  // { routine, idx, did, startTs, endAt, remain, paused }
let tick = null;

function startRoutine(id) {
  const r = byId.get(id);
  if (!r) return;
  run = { routine: r, idx: -1, did: 0, startTs: Date.now(), endAt: 0, remain: 0, paused: false };
  $('#pp-done').hidden = true;
  $('#pp-live').hidden = false;
  A.goto('pauses-player');
  nextStep();
}

function step() { return run ? run.routine.steps[run.idx] : null; }

function nextStep(skipped) {
  if (!run) return;
  if (run.idx >= 0 && !skipped) run.did++;
  run.idx++;
  clearInterval(tick); tick = null;
  if (run.idx >= run.routine.steps.length) return finishRun();

  const st = step();
  $('#pp-routine').textContent = run.routine.nom;
  $('#pp-count').textContent = `${run.idx + 1} / ${run.routine.steps.length}`;
  $('#pp-bar').style.width = `${(run.idx / run.routine.steps.length) * 100}%`;
  $('#pp-step').textContent = st.t;
  $('#pp-cue').textContent = st.c;
  const suiv = run.routine.steps[run.idx + 1];
  $('#pp-next').textContent = suiv ? `Ensuite : ${suiv.t}` : 'Dernière étape';

  if (st.s) {
    run.paused = false;
    run.endAt = Date.now() + st.s * 1000;
    $('#pp-main').textContent = 'Pause';
    tick = setInterval(paint, 200);
  } else {
    $('#pp-clock').textContent = `× ${st.r}`;
    $('#pp-main').textContent = 'Fait →';
  }
  requestWakeLock();
  paint();
}

function paint() {
  if (!run || run.idx < 0 || !step()) return;
  const st = step();
  if (!st.s) return; // étape en répétitions : rien à animer
  const remain = run.paused ? run.remain : run.endAt - Date.now();
  if (remain <= 0) { ring(); nextStep(); return; }
  const sec = Math.ceil(remain / 1000);
  $('#pp-clock').textContent = `${Math.floor(sec / 60)}:${String(sec % 60).padStart(2, '0')}`;
}

function mainButton() {
  if (!run || !step()) return;
  const st = step();
  if (!st.s) { nextStep(); return; }          // « Fait → »
  if (run.paused) {                            // « Reprendre »
    run.endAt = Date.now() + run.remain;
    run.paused = false;
    tick = setInterval(paint, 200);
    $('#pp-main').textContent = 'Pause';
  } else {                                     // « Pause »
    run.remain = Math.max(0, run.endAt - Date.now());
    run.paused = true;
    clearInterval(tick); tick = null;
    $('#pp-main').textContent = 'Reprendre';
  }
  paint();
}

function finishRun() {
  if (!run) return;
  clearInterval(tick); tick = null;
  releaseWakeLock();
  const ms = Date.now() - run.startTs;
  const total = run.routine.steps.length;
  if (run.did > 0) {
    P().log.push({ t: Date.now(), r: run.routine.id, ms, did: run.did, total });
    A.save();
  }
  lastNudge = Date.now();
  $('#pp-live').hidden = true;
  $('#pp-done').hidden = false;
  $('#pp-done-tiles').innerHTML = [
    [run.routine.icone, run.routine.nom],
    [`${run.did} / ${total}`, 'étapes faites'],
    [`${Math.max(1, Math.round(ms / 60000))} min`, 'de mouvement'],
  ].map(([v, l]) => `<div class="tile"><div class="tile-value">${v}</div><div class="tile-label">${l}</div></div>`).join('');
  ring();
  run = null;
}

function stopRun() {
  if (!run) { A.goto('home'); return; }
  if (run.did === 0) {
    if (!confirm('Arrêter ? Rien ne sera enregistré.')) return;
    clearInterval(tick); tick = null;
    releaseWakeLock();
    run = null;
    A.goto('home');
    return;
  }
  // au moins une étape faite : on crédite ce qui a été bougé
  run.idx = run.routine.steps.length;
  finishRun();
}

/* ================= historique ================= */

function renderHist() {
  const t = A.today();
  const log = P().log;
  const auj = logBetween(t, t);
  const semaine = logBetween(A.addDays(t, -6), t);
  const minutes = l => Math.round(l.reduce((a, e) => a + e.ms, 0) / 60000);
  const s = streak();

  $('#ph-tiles').innerHTML = [
    [`${auj.length} · ${minutes(auj)} min`, 'aujourd’hui'],
    [`${minutes(semaine)} min`, 'sur 7 jours'],
    [s, `jour${s > 1 ? 's' : ''} d'affilée`],
    [log.length, 'pauses en tout'],
  ].map(([v, l]) => `<div class="tile"><div class="tile-value">${v}</div><div class="tile-label">${l}</div></div>`).join('');

  // minutes par jour, 14 derniers jours
  const byDay = {};
  for (const e of log) {
    const k = A.dayKey(e.t);
    byDay[k] = (byDay[k] || 0) + e.ms;
  }
  const days = [];
  let d = A.addDays(t, -13);
  for (let i = 0; i < 14; i++) { days.push(d); d = A.addDays(d, 1); }
  const max = Math.max(10 * 60000, ...days.map(k => byDay[k] || 0));
  $('#ph-chart').innerHTML = days.map(k => {
    const ms = byDay[k] || 0;
    const mn = Math.round(ms / 60000);
    return `<div class="activity-col" data-tip="${k.slice(8)}/${k.slice(5, 7)} — ${mn} min">
      <div class="seg move" style="height:${(ms / max) * 100}%"></div>
    </div>`;
  }).join('');
  let lab = $('#ph-chart').parentElement.querySelector('.activity-labels');
  if (!lab) {
    lab = document.createElement('div');
    lab.className = 'activity-labels';
    $('#ph-chart').after(lab);
  }
  lab.innerHTML = days.map(k => `<span>${Number(k.slice(8))}</span>`).join('');

  $('#ph-byroutine').innerHTML = ROUTINES.map(r => {
    const l = log.filter(e => e.r === r.id);
    const dernier = l.length ? A.dayKey(l[l.length - 1].t) : null;
    return `<div class="routine-row">
      <div><b>${r.icone} ${r.nom}</b>
        <div class="routine-meta">${l.length} fois · ${minutes(l)} min${dernier ? ` · dernière : ${dernier === t ? 'aujourd’hui' : dernier}` : ''}</div>
      </div>
      <button class="btn ghost small" data-go="${r.id}">GO</button>
    </div>`;
  }).join('');
}

/* ================= rappel (app ouverte) ================= */

let lastNudge = Date.now();   // au lancement : on ne harcèle pas d'entrée de jeu

function lastActivity() {
  const t = A.today();
  const auj = logBetween(t, t);
  return Math.max(lastNudge, auj.length ? auj[auj.length - 1].t : 0);
}

function nudgeDue() {
  const cfg = P().settings;
  if (!cfg.remind) return false;
  const h = new Date().getHours();
  if (h < cfg.from || h >= cfg.to) return false;
  return Date.now() - lastActivity() >= cfg.remind * 60000;
}

function checkReminder() {
  if (!nudgeDue()) return;
  lastNudge = Date.now();
  if ('Notification' in window && Notification.permission === 'granted') {
    try {
      const n = new Notification('Pause active ?', {
        body: 'Ça fait un moment que tu es assis — 2 minutes debout ?',
        icon: './icons/icon-192.png', tag: 'pauses-actives',
      });
      n.onclick = () => { window.focus(); A.goto('home'); n.close(); };
    } catch (e) { /* notifications indisponibles : la ligne sur la carte suffit */ }
  }
  if (!$('#view-home').hidden) renderHomeCard();
}
setInterval(checkReminder, 30000);

/* ================= réveil d'écran & bip ================= */

let wakeLock = null;
async function requestWakeLock() {
  if (!('wakeLock' in navigator)) return;
  try { wakeLock = await navigator.wakeLock.request('screen'); } catch (e) { wakeLock = null; }
}
function releaseWakeLock() {
  if (wakeLock) { wakeLock.release().catch(() => {}); wakeLock = null; }
}
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible' && run && !run.paused) { requestWakeLock(); paint(); }
});

function ring() {
  if (navigator.vibrate) navigator.vibrate([150, 80, 150]);
  try {
    const ctx = new (window.AudioContext || window.webkitAudioContext)();
    const gain = ctx.createGain();
    gain.connect(ctx.destination);
    gain.gain.setValueAtTime(0.0001, ctx.currentTime);
    gain.gain.exponentialRampToValueAtTime(0.2, ctx.currentTime + 0.02);
    gain.gain.exponentialRampToValueAtTime(0.0001, ctx.currentTime + 0.8);
    const osc = ctx.createOscillator();
    osc.type = 'sine';
    osc.frequency.setValueAtTime(880, ctx.currentTime);
    osc.connect(gain);
    osc.start();
    osc.stop(ctx.currentTime + 0.9);
    osc.onended = () => ctx.close();
  } catch (e) { /* pas de son : la vibration suffira */ }
}

/* ================= réglages ================= */

function renderPausesSettings() {
  const cfg = P().settings;
  document.querySelectorAll('[data-pauses-key]').forEach(inp => {
    inp.value = cfg[inp.dataset.pausesKey];
  });
}

document.querySelectorAll('[data-pauses-key]').forEach(inp => {
  inp.addEventListener('change', () => {
    const key = inp.dataset.pausesKey;
    const v = parseInt(inp.value, 10);
    if (isNaN(v) || v < 0) return renderPausesSettings();
    P().settings[key] = v;
    A.save();
    if (key === 'remind' && v > 0 && 'Notification' in window && Notification.permission === 'default') {
      Notification.requestPermission();
    }
  });
});

/* ================= branchements ================= */

$('#pauses-routines').addEventListener('click', e => {
  const btn = e.target.closest('[data-go]');
  if (btn) startRoutine(btn.dataset.go);
});
$('#ph-byroutine').addEventListener('click', e => {
  const btn = e.target.closest('[data-go]');
  if (btn) startRoutine(btn.dataset.go);
});
$('#pauses-hist-btn').addEventListener('click', () => A.goto('pauses-hist'));
$('#pp-main').addEventListener('click', mainButton);
$('#pp-skip').addEventListener('click', () => { if (run) nextStep(true); });
$('#pp-stop').addEventListener('click', stopRun);
$('#pp-done-home').addEventListener('click', () => A.goto('home'));
$('#pp-done-hist').addEventListener('click', () => A.goto('pauses-hist'));

/* ================= interface exposée à app.js ================= */

window.Pauses = {
  onShow(view) {
    if (view === 'home') renderHomeCard();
    if (view === 'settings') renderPausesSettings();
    if (view === 'pauses-hist') renderHist();
    if (view === 'pauses-player' && !run && $('#pp-done').hidden) { A.goto('home'); return; }
    if (view !== 'pauses-player' && run) {
      // on a quitté le lecteur pendant une séance : on ne compte rien
      clearInterval(tick); tick = null;
      releaseWakeLock();
      run = null;
    }
  },
  back(view) {
    if (view === 'pauses-player' && run && !confirm('Quitter la pause en cours ?')) return true;
    if (view === 'pauses-player') {
      clearInterval(tick); tick = null;
      releaseWakeLock();
      run = null;
    }
    return false;
  },
};

renderHomeCard();

})();
