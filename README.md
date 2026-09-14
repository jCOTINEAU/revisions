# Révisions

Mini PWA sobre pour réviser :

- **les tables de multiplication** (1 à 12) — on tape le résultat sur un pavé numérique intégré ;
- **l'alphabet** (quelle lettre vient après ?) — clavier AZERTY intégré, dont l'ordre ne révèle pas la réponse ;
- **le code secret César +1** (`lune → mvof`) — coder et décoder des mots français
  (liste embarquée, classée par longueur puis difficulté, nombre de mots actifs réglable).

Chaque réponse est chronométrée. Un système de répétition espacée type Anki (SM-2 simplifié)
planifie les révisions quotidiennes : la note d'une carte dépend de la justesse **et** du temps
de réaction (faux / juste mais lent / juste / juste et rapide). Les statistiques détaillées
montrent l'activité, la précision, les temps moyens et une carte de maîtrise par
multiplication / par lettre.

Installable sur Android/iOS (« Ajouter à l'écran d'accueil ») et utilisable hors-ligne.

## Entraînement — La Voie du Mage

Second usage, indépendant des révisions : suivre le programme d'exercices du livre
*La Voie du Mage* (Arnaud Thuly, Alliance Magique, 2015).

- **Catalogue** — 64 exercices extraits du livre, groupés par palier et par chapitre,
  avec objectif, durée, fréquence et déroulé complet. Les 5 paliers du livre
  (Cheminement → Renaissance) s'ouvrent un par un : seuls les paliers actifs
  alimentent le planning.
- **Aujourd'hui** — planning composé à la main. Un modèle de semaine enregistré par
  jour évite de tout re-choisir chaque matin ; il reste modifiable au coup par coup.
- **Minuteur** — préréglé sur la durée indiquée par le livre, ou chronomètre pour les
  exercices « à votre rythme ». Il garde l'écran allumé, sonne et vibre à la fin, puis
  propose d'enregistrer la séance avec un ressenti. Le temps se calcule sur horodatage :
  il reste juste même si l'écran s'éteint pendant l'exercice.
- **Ma semaine** — avancement de chaque exercice face au quota hebdomadaire déduit de
  sa « Fréquence », activité sur 14 jours, série de jours consécutifs.

### Le catalogue est chiffré

Le livre est sous droits et ce dépôt est public : seul `data/exercices.enc.json`
(AES-256-GCM, clé dérivée par PBKDF2-SHA256 à 600 000 itérations) est commité. L'app le
déchiffre avec une phrase de passe demandée au premier lancement, puis garde le clair
dans un `localStorage` à part — jamais dans les données de révision, pour que l'export
JSON reste sans une ligne du livre.

Cette protection sert à ne rien publier en clair, pas à résister à quelqu'un qui a déjà
l'appareil en main : une fois déverrouillé, le texte est en clair sur le téléphone. Et
comme le chiffré est public, la solidité tient entièrement à la longueur de la phrase
de passe.

### Régénérer le catalogue

Nécessite l'EPUB dans `data/` (gitignoré, jamais commité) et Node pour le scellement.

```sh
# 1. phrase de passe, une fois par clone (gitignorée).
#    Longue : le chiffré est public, elle seule tient. Le hook refuse de
#    commiter un catalogue scellé avec une des phrases d'exemple ci-dessous.
printf %s 'REMPLACE-MOI' > tools/.sealkey && chmod 600 tools/.sealkey

# 2. garde-fou anti-fuite, une fois par clone
git config core.hooksPath tools/hooks

# 3. EPUB -> data/exercices.json (en clair, gitignoré)
python3 -I tools/extract_exercices.py --check   # diagnostic : 64 exercices attendus
python3 -I tools/extract_exercices.py

# 4. chiffrement -> data/exercices.enc.json (le seul fichier publié)
node tools/seal.mjs
node tools/seal.mjs --verify                    # aller-retour identique à la source
```

Le hook `tools/hooks/pre-commit` refuse tout commit contenant l'EPUB ou le JSON en clair,
et rescelle automatiquement dès que le clair a changé.

## Sécurité / supply chain

Ce projet est volontairement **sans aucune dépendance** :

- pas de `package.json`, pas de npm — HTML/CSS/JS vanilla servis tels quels ;
  le seul outillage est `tools/` (stdlib Python, et `node:crypto` pour le scellement) ;
- pas de GitHub Actions — déploiement GitHub Pages directement depuis la branche `main` ;
- aucune ressource externe (fonts, CDN, analytics) : tout est servi depuis le dépôt ;
- les données restent dans le `localStorage` de l'appareil, rien n'est envoyé en ligne ;
- les icônes PNG sont générées par `tools/gen_icons.py` (stdlib Python uniquement).

## Développement

```sh
python3 -m http.server 8917   # puis http://127.0.0.1:8917/
```
