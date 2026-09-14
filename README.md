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
- **Ma semaine** — « Remplir ma semaine » répartit les exercices des paliers ouverts sur
  deux créneaux quotidiens (1 h le matin, 1 h le soir par défaut, réglables). Chaque
  exercice porte une préférence *matin / soir / indifférent / au fil de l'eau*, et une
  durée personnalisable si celle du livre ne convient pas. Tout se déplace ensuite au
  doigt, d'un jour et d'un créneau à l'autre.
- **Aujourd'hui** — le jour en cours, découpé par créneau. Composable entièrement à la
  main, avec un modèle de semaine enregistré par jour.
- **Minuteur** — préréglé sur la durée indiquée par le livre, ou chronomètre pour les
  exercices « à votre rythme ». Il garde l'écran allumé, sonne et vibre à la fin, puis
  propose d'enregistrer la séance avec un ressenti. Le temps se calcule sur horodatage :
  il reste juste même si l'écran s'éteint pendant l'exercice.
- **Bilan** — nombre total de séances par exercice, avancement face au quota
  hebdomadaire déduit de sa « Fréquence », activité sur 14 jours, série de jours
  consécutifs.

### Comment la semaine se remplit

Une semaine n'a pas à couvrir un palier entier : la progression se fait semaine après
semaine. Le remplissage ne cherche donc pas à tout caser, mais à prendre ce qui est le
plus en retard, d'après ce qui a réellement été pratiqué :

```
intervalIdéal = 7 / quota hebdomadaire      (4 fois/semaine -> 1,75 jour)
dette         = jours depuis la dernière séance / intervalIdéal
```

Les créneaux sont parcourus dans l'ordre et prennent à chaque fois l'exercice le plus
endetté **qui rentre dans le temps restant**. Placer un exercice remet sa dette à zéro,
si bien qu'un 3×/semaine se répartit tout seul sur trois jours distincts sans qu'aucune
règle ne le demande, et qu'un exercice délaissé remonte mécaniquement la semaine
suivante. Ce qui n'a pas pu être placé est affiché, en distinguant « pas la place cette
semaine » de « trop long pour tes créneaux », qui lui ne se résoudra pas tout seul.

Un exercice demandant plus d'une séance par jour ne peut pas tenir dans deux créneaux :
il passe au fil de l'eau, tous les jours, hors budget.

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
