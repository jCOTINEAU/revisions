#!/usr/bin/env python3
"""Extrait le catalogue d'exercices depuis l'EPUB vers data/exercices.json.

Le livre suit une structure très régulière, qu'on exploite telle quelle :

    <b>Exercice 1 : Titre</b>                       <- titre
    <i>Objectifs : ...</i>                           <- marqueur de début de bloc
    <i>Durée : 5 minutes</i>
    <i>Fréquence : 3 fois / jour</i>
    <p>déroulé...</p>                                <- étapes, jusqu'au bloc suivant

Le rattachement chapitre/palier se fait par position : le sommaire (toc.ncx)
pointe vers des ancres réelles dans les fichiers, on classe donc chaque
exercice sous la dernière entrée de sommaire qui le précède.

Stdlib uniquement, comme gen_icons.py. Aucune dépendance.

    python3 -I tools/extract_exercices.py --check   # diagnostic, n'écrit rien
    python3 -I tools/extract_exercices.py           # écrit data/exercices.json
"""

import html
import json
import re
import sys
import unicodedata
import zipfile
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
DATA = ROOT / "data"
OUT = DATA / "exercices.json"

# Un bloc d'exercice s'ouvre sur « Objectifs : » / « Objectif : ». Le plus souvent
# en tête de paragraphe, mais six blocs du livre le collent derrière leur titre
# dans le même <p> — d'où la variante non ancrée.
RE_OBJECTIF = re.compile(r"^Objectifs?\s*:\s*", re.I)
RE_OBJECTIF_ANY = re.compile(r"Objectifs?\s*:\s*", re.I)
RE_DUREE = re.compile(r"^Dur[ée]e\s*:\s*", re.I)
RE_FREQUENCE = re.compile(r"^Fr[ée]quence\s*:\s*", re.I)
# Titres possibles : « Exercice 3 : X », « Entraînement : X », « a) X », « 2) X »
RE_TITRE_EX = re.compile(r"^(?:exercice|entra[îi]nement)\s*\d*\s*[:\-]", re.I)
RE_TITRE_LETTRE = re.compile(r"^[a-z0-9]\)\s+\S")
# Entrées de sommaire : « Chapitre 12 Titre » et « Cheminement 1 » (palier)
RE_CHAPITRE = re.compile(r"^Chapitre\s+(\d+)\s+(.*)$", re.S)
RE_PALIER = re.compile(r"^(.*?)\s+([1-5])$")


def clean(fragment: str) -> str:
    """HTML -> texte. Écrase le double-espacement hérité de l'extraction PDF."""
    txt = re.sub(r"(?s)<[^>]+>", "", fragment)
    txt = html.unescape(txt)
    txt = unicodedata.normalize("NFC", txt)
    return re.sub(r"\s+", " ", txt).strip()


def find_epub() -> Path:
    epubs = sorted(DATA.glob("*.epub"))
    if not epubs:
        sys.exit(f"Aucun .epub dans {DATA}/")
    return epubs[0]


def read_book(epub: Path):
    """Retourne (chapitres, paragraphes) dans l'ordre de lecture.

    chapitres  : [(position, titre)] issus du sommaire
    paragraphes: [(position, texte)] tous les <p> non vides du livre
    La position est un entier croissant global : (index de fichier, offset).
    """
    with zipfile.ZipFile(epub) as z:
        names = set(z.namelist())
        container = z.read("META-INF/container.xml").decode("utf-8")
        opf_path = re.search(r'full-path="([^"]+)"', container).group(1)
        base = opf_path.rpartition("/")[0]
        join = (lambda p: f"{base}/{p}" if base else p)

        opf = z.read(opf_path).decode("utf-8", "replace")
        manifest = dict(re.findall(r'<item id="([^"]+)"[^>]*href="([^"]+)"', opf))
        spine = [
            manifest[i]
            for i in re.findall(r'<itemref idref="([^"]+)"', opf)
            if i in manifest and manifest[i].lower().endswith((".html", ".xhtml"))
        ]
        order = {href: n for n, href in enumerate(spine)}

        docs = {}
        for href in spine:
            name = join(href)
            if name in names:
                docs[href] = z.read(name).decode("utf-8", "replace")

        # sommaire
        ncx_href = next((h for h in manifest.values() if h.endswith(".ncx")), None)
        ncx = z.read(join(ncx_href)).decode("utf-8", "replace") if ncx_href else ""

    chapitres = []
    for label, src in re.findall(
        r"(?s)<navPoint.*?<text>(.*?)</text>.*?src=\"([^\"]+)\"", ncx
    ):
        href, _, frag = src.partition("#")
        if href not in order:
            continue
        doc = docs.get(href, "")
        offset = 0
        if frag:
            m = re.search(rf'id="{re.escape(frag)}"', doc)
            offset = m.start() if m else 0
        chapitres.append(((order[href], offset), clean(label)))
    chapitres.sort()

    paragraphes = []
    for href in spine:
        for m in re.finditer(r"(?s)<p[^>]*>(.*?)</p>", docs.get(href, "")):
            txt = clean(m.group(1))
            if txt:
                paragraphes.append(((order[href], m.start()), txt))

    return chapitres, paragraphes


def parse_duree(txt: str):
    """« Durée : 5 minutes » -> 5 ; « (à votre rythme) » -> None."""
    m = re.search(r"(\d+)\s*(?:minute|min\b)", txt, re.I)
    if m:
        return int(m.group(1))
    m = re.search(r"(\d+)\s*(?:heure|h\b)", txt, re.I)
    if m:
        return int(m.group(1)) * 60
    return None


def parse_frequence(txt: str):
    """« 3 fois / semaine » -> {n:3, per:'week'} ; « 1 à 2 fois » -> n=2 (haut de
    fourchette, le quota hebdo reste atteignable) ; « le plus souvent possible »
    -> per:'free' (suivi sans quota)."""
    body = RE_FREQUENCE.sub("", txt).strip()
    m = re.search(
        r"(\d+)\s*(?:à|-)\s*(\d+)\s*fois\s*/?\s*(jour|semaine|mois)", body, re.I
    )
    if m:
        return {"n": int(m.group(2)), "per": _per(m.group(3))}
    m = re.search(r"(\d+)\s*fois\s*/?\s*(jour|semaine|mois)", body, re.I)
    if m:
        return {"n": int(m.group(1)), "per": _per(m.group(2))}
    # « le plus souvent possible », « en alternance avec le précédent » : suivi
    # sans quota, on se contente de compter les séances.
    if re.search(r"souvent|libre|rythme|possible|alternance", body, re.I):
        return {"per": "free"}
    return None


def _per(word: str) -> str:
    return {"jour": "day", "semaine": "week", "mois": "month"}[word.lower()]


def is_boundary(txt: str) -> bool:
    """Un paragraphe qui ferme le déroulé de l'exercice en cours."""
    return bool(
        RE_OBJECTIF.match(txt)
        or RE_TITRE_EX.match(txt)  # couvre aussi « Exercice 3 : X Objectifs : … »
        or RE_TITRE_LETTRE.match(txt)
        or RE_CHAPITRE.match(txt)
    )


def extract():
    epub = find_epub()
    chapitres, paras = read_book(epub)

    # index de chapitre courant pour une position donnée
    def contexte(pos):
        palier, chapitre = None, None
        for cpos, label in chapitres:
            if cpos > pos:
                break
            if RE_CHAPITRE.match(label):
                chapitre = label
            else:
                palier = label
        return palier, chapitre

    exercices = []
    warnings = []
    seen_titles = {}

    for i, (pos, txt) in enumerate(paras):
        m_obj = RE_OBJECTIF_ANY.search(txt)
        if not m_obj:
            continue

        if m_obj.start() == 0:
            # cas courant : titre dans le paragraphe précédent (les vides sont écartés)
            titre = paras[i - 1][1] if i else ""
            if RE_DUREE.match(titre) or RE_FREQUENCE.match(titre) or len(titre) > 120:
                titre = ""  # pas un titre plausible
        else:
            # titre collé devant « Objectifs : » dans le même paragraphe
            titre = txt[: m_obj.start()].strip()
            if not (RE_TITRE_EX.match(titre) or RE_TITRE_LETTRE.match(titre)):
                continue  # simple mention du mot dans une phrase, pas un bloc
        objectif = txt[m_obj.end() :].strip()

        duree_txt = frequence_txt = ""
        for _, nxt in paras[i + 1 : i + 5]:
            if not duree_txt and RE_DUREE.match(nxt):
                duree_txt = nxt
            elif not frequence_txt and RE_FREQUENCE.match(nxt):
                frequence_txt = nxt

        etapes = []
        for npos, nxt in paras[i + 1 :]:
            if RE_DUREE.match(nxt) or RE_FREQUENCE.match(nxt):
                continue
            if is_boundary(nxt):
                break
            # ne pas déborder sur le chapitre suivant
            if any(cpos > pos and cpos <= npos for cpos, _ in chapitres):
                break
            etapes.append(nxt)

        palier, chapitre = contexte(pos)
        # « Exercice : » tout court, ou pas de titre du tout : le chapitre fait
        # un intitulé bien plus parlant dans une liste.
        if not titre or re.fullmatch(r"(?i)exercice\s*\d*\s*[:\-]?", titre):
            titre = re.sub(r"^Chapitre\s+\d+\s+", "", chapitre or "").strip() or "Exercice"

        # id opaque et stable : ne doit rien révéler du contenu
        key = f"{pos[0]:03d}"
        seen_titles[key] = seen_titles.get(key, 0) + 1
        ex_id = f"ex-{key}-{seen_titles[key]}"

        ex = {
            "id": ex_id,
            "palier": palier,
            "chapitre": chapitre,
            "titre": titre,
            "objectif": objectif,
            "duree_min": parse_duree(duree_txt),
            "duree_txt": RE_DUREE.sub("", duree_txt).strip() or "à votre rythme",
            "frequence": parse_frequence(frequence_txt),
            "frequence_txt": RE_FREQUENCE.sub("", frequence_txt).strip(),
            "etapes": etapes,
        }
        exercices.append(ex)

        if not objectif:
            warnings.append(f"{ex_id} « {titre[:40]} »: objectif vide")
        # le plus long déroulé légitime du livre (programme de marche) fait 49
        # paragraphes ; au-delà, c'est qu'on a débordé sur la section suivante
        if len(etapes) > 60:
            warnings.append(
                f"{ex_id} « {titre[:40]} »: {len(etapes)} étapes, "
                "le déroulé déborde probablement sur la suite"
            )
        if not etapes:
            warnings.append(f"{ex_id} « {titre[:40]} »: aucune étape")
        if ex["frequence"] is None:
            warnings.append(
                f"{ex_id} « {titre[:40]} »: fréquence non reconnue "
                f"({frequence_txt or 'absente'!r})"
            )
        if not chapitre:
            warnings.append(f"{ex_id} « {titre[:40]} »: chapitre inconnu")

    return exercices, warnings


def main():
    check = "--check" in sys.argv
    exercices, warnings = extract()

    if check:
        par_chapitre = {}
        for ex in exercices:
            par_chapitre.setdefault(ex["chapitre"] or "?", []).append(ex)
        palier = None
        for chap, group in par_chapitre.items():
            if group[0]["palier"] != palier:
                palier = group[0]["palier"]
                print(f"\n=== {palier} ===")
            print(f"  {chap[:58]:60} {len(group)} exercice(s)")
            for ex in group:
                d = f"{ex['duree_min']} min" if ex["duree_min"] else "libre"
                f = ex["frequence"] or {}
                fq = (
                    "libre"
                    if f.get("per") == "free"
                    else f"{f.get('n')}x/{f.get('per')}" if f else "?"
                )
                print(
                    f"      - {ex['titre'][:44]:46} {d:>8}  {fq:>10}  "
                    f"{len(ex['etapes']):>2} étapes"
                )
        print(f"\nTOTAL : {len(exercices)} exercices")
        if warnings:
            print(f"\n{len(warnings)} avertissement(s) :")
            for w in warnings:
                print("  ⚠", w)
        else:
            print("Aucun avertissement ✓")
        return

    for w in warnings:
        print("⚠", w, file=sys.stderr)

    payload = {
        "version": 1,
        "source": "La Voie du Mage — Arnaud Thuly (Alliance Magique, 2015)",
        "exercices": exercices,
    }
    OUT.write_text(
        json.dumps(payload, ensure_ascii=False, indent=1), encoding="utf-8"
    )
    size = OUT.stat().st_size // 1024
    print(f"{len(exercices)} exercices -> {OUT.relative_to(ROOT)} ({size} Ko)")
    print("Rappel : ce fichier est en clair et gitignoré. "
          "Scelle-le avec « node tools/seal.mjs ».")


if __name__ == "__main__":
    main()
