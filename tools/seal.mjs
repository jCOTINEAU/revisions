#!/usr/bin/env node
/**
 * Scelle data/exercices.json (en clair, gitignoré) vers data/exercices.enc.json
 * (chiffré, commité). Le livre est sous droits : seul le chiffré est publié.
 *
 * PBKDF2-SHA256 600 000 itérations -> clé AES-256-GCM. GCM est authentifié :
 * un mauvais mot de passe échoue proprement, sans code de détection maison.
 * (`openssl enc` ne sait pas faire de GCM, d'où Node ici plutôt que Python.)
 *
 * Node seul, aucun paquet npm.
 *
 *   node tools/seal.mjs            # scelle si le contenu a changé
 *   node tools/seal.mjs --verify   # déchiffre et compare à la source
 *   node tools/seal.mjs --force    # rescelle même si le contenu est identique
 *
 * Mot de passe : tools/.sealkey (gitignoré, chmod 600), sinon demandé au terminal.
 */

import { webcrypto as crypto } from 'node:crypto';
import { readFileSync, writeFileSync, existsSync, openSync, closeSync, readSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const PLAIN = join(ROOT, 'data', 'exercices.json');
const SEALED = join(ROOT, 'data', 'exercices.enc.json');
const KEYFILE = join(ROOT, 'tools', '.sealkey');
const ITER = 600000;

const b64 = buf => Buffer.from(buf).toString('base64');
const unb64 = str => new Uint8Array(Buffer.from(str, 'base64'));

function die(msg) {
  console.error(`seal: ${msg}`);
  process.exit(1);
}

/** Lit la phrase de passe : fichier de clé, sinon saisie masquée au terminal. */
function passphrase() {
  if (existsSync(KEYFILE)) {
    const pass = readFileSync(KEYFILE, 'utf8').trim();
    if (!pass) die(`${KEYFILE} est vide`);
    return pass;
  }
  let fd;
  try {
    fd = openSync('/dev/tty', 'r');
  } catch {
    die(
      'pas de tools/.sealkey et pas de terminal pour la demander.\n' +
      '  Crée-la avec :  printf %s \'ta phrase de passe\' > tools/.sealkey && chmod 600 tools/.sealkey'
    );
  }
  process.stderr.write('Phrase de passe : ');
  // saisie masquée : on lit octet par octet en mode brut
  const wasRaw = process.stdin.isTTY && process.stdin.isRaw;
  try {
    if (process.stdin.isTTY) process.stdin.setRawMode(true);
  } catch { /* pas de TTY exploitable, on lira en clair */ }
  const buf = Buffer.alloc(1);
  let pass = '';
  while (true) {
    const n = readSync(fd, buf, 0, 1, null);
    if (n === 0) break;
    const ch = buf[0];
    if (ch === 0x0a || ch === 0x0d) break;          // Entrée
    if (ch === 0x03) { closeSync(fd); process.exit(130); } // Ctrl-C
    if (ch === 0x7f || ch === 0x08) { pass = pass.slice(0, -1); continue; }
    pass += String.fromCharCode(ch);
  }
  try {
    if (process.stdin.isTTY) process.stdin.setRawMode(wasRaw);
  } catch { /* ignore */ }
  closeSync(fd);
  process.stderr.write('\n');
  if (!pass) die('phrase de passe vide');
  return pass;
}

async function deriveKey(pass, salt, iter) {
  const base = await crypto.subtle.importKey(
    'raw', new TextEncoder().encode(pass), 'PBKDF2', false, ['deriveKey']
  );
  return crypto.subtle.deriveKey(
    { name: 'PBKDF2', salt, iterations: iter, hash: 'SHA-256' },
    base,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt']
  );
}

async function encrypt(plaintext, pass) {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const key = await deriveKey(pass, salt, ITER);
  const ct = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv }, key, new TextEncoder().encode(plaintext)
  );
  return { v: 1, kdf: { iter: ITER, salt: b64(salt) }, iv: b64(iv), ct: b64(ct) };
}

async function decrypt(sealed, pass) {
  const key = await deriveKey(pass, unb64(sealed.kdf.salt), sealed.kdf.iter);
  const plain = await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: unb64(sealed.iv) }, key, unb64(sealed.ct)
  );
  return new TextDecoder().decode(plain);
}

/** Le scellé existant contient-il déjà exactement ce texte ? */
async function alreadySealed(plaintext, pass) {
  if (!existsSync(SEALED)) return false;
  try {
    const sealed = JSON.parse(readFileSync(SEALED, 'utf8'));
    return (await decrypt(sealed, pass)) === plaintext;
  } catch {
    // mauvais mot de passe ou fichier illisible : on rescelle
    return false;
  }
}

async function main() {
  const args = process.argv.slice(2);
  const verify = args.includes('--verify');
  const force = args.includes('--force');

  if (!existsSync(PLAIN)) {
    die('data/exercices.json absent. Lance d\'abord :\n' +
        '  python3 -I tools/extract_exercices.py');
  }
  const plaintext = readFileSync(PLAIN, 'utf8');
  const pass = passphrase();

  if (verify) {
    if (!existsSync(SEALED)) die('data/exercices.enc.json absent, rien à vérifier');
    const sealed = JSON.parse(readFileSync(SEALED, 'utf8'));
    let out;
    try {
      out = await decrypt(sealed, pass);
    } catch {
      die('déchiffrement impossible : mauvaise phrase de passe, ou fichier altéré');
    }
    if (out !== plaintext) die('le scellé ne correspond pas à data/exercices.json');
    const n = JSON.parse(out).exercices.length;
    console.log(`vérifié ✓ ${n} exercices, aller-retour identique à la source`);
    return;
  }

  if (!force && (await alreadySealed(plaintext, pass))) {
    console.log('inchangé, scellé déjà à jour');
    return;
  }

  const sealed = await encrypt(plaintext, pass);
  writeFileSync(SEALED, JSON.stringify(sealed) + '\n');
  const kb = Math.round(JSON.stringify(sealed).length / 1024);
  const n = JSON.parse(plaintext).exercices.length;
  console.log(`scellé ✓ ${n} exercices -> data/exercices.enc.json (${kb} Ko)`);
}

main().catch(err => die(err.message));
