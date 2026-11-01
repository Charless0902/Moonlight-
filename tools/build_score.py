#!/usr/bin/env python3
"""Build the note data used by the app.

Input : tools/sonata14-1.krn  (Humdrum encoding by Craig Stuart Sapp,
        https://github.com/craigsapp/beethoven-piano-sonatas)
Output: data/score.json       (every struck note: time, pitch, hand, bar)

Run:  pip install verovio && python3 tools/build_score.py
"""
import json
import os
import xml.etree.ElementTree as ET

import verovio

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
KERN = os.path.join(HERE, "sonata14-1.krn")
OUT = os.path.join(ROOT, "data")

MEI_NS = "http://www.music-encoding.org/ns/mei"
XML_ID = "{http://www.w3.org/XML/1998/namespace}id"
NS = {"m": MEI_NS}
ET.register_namespace("", MEI_NS)


def load_toolkit(data):
    tk = verovio.toolkit()
    tk.setOptions({"breaks": "none"})
    if not tk.loadData(data):
        raise SystemExit("verovio could not load the score")
    return tk


def note_info(mei):
    """Map note xml:id -> (staff n, layer n); plus set of tie-end ids."""
    root = ET.fromstring(mei)
    info = {}
    for staff in root.iter(f"{{{MEI_NS}}}staff"):
        sn = int(staff.get("n"))
        for layer in staff.iter(f"{{{MEI_NS}}}layer"):
            ln = int(layer.get("n", "1"))
            for note in layer.iter(f"{{{MEI_NS}}}note"):
                info[note.get(XML_ID)] = (sn, ln)
    tie_end = {}
    for tie in root.iter(f"{{{MEI_NS}}}tie"):
        start = tie.get("startid", "").lstrip("#")
        end = tie.get("endid", "").lstrip("#")
        tie_end[end] = start
    # Notes can also carry @tie="t"/"m" (tie continuation)
    for note in root.iter(f"{{{MEI_NS}}}note"):
        if note.get("tie") in ("m", "t"):
            tie_end.setdefault(note.get(XML_ID), None)
    measures = []
    for m in root.iter(f"{{{MEI_NS}}}measure"):
        measures.append((m.get(XML_ID), int(m.get("n"))))
    return info, tie_end, measures


def main():
    kern = open(KERN, encoding="utf-8").read()
    tk = load_toolkit(kern)
    mei = tk.getMEI()
    info, tie_end, measures = note_info(mei)
    measure_n = dict(measures)

    timemap = tk.renderToTimemap({"includeMeasures": True, "includeRests": False})
    tempo = timemap[0].get("tempo", 54)
    ms_per_q = 60000.0 / tempo

    midi = {}
    dur_q = {}
    for nid in info:
        v = tk.getMIDIValuesForElement(nid)
        midi[nid] = int(v["pitch"])
        dur_q[nid] = round(v["duration"] / ms_per_q * 12) / 12.0
    # extend tied notes by the length of their continuation(s)
    for end, start in tie_end.items():
        if start and start in dur_q and end in dur_q:
            dur_q[start] += dur_q[end]

    events = []
    measure_list = []
    cur_measure = None
    for entry in timemap:
        q = round(entry["qstamp"] * 12) / 12.0
        if "measureOn" in entry:
            cur_measure = measure_n[entry["measureOn"]]
            measure_list.append({"n": cur_measure, "q": q, "id": entry["measureOn"]})
        struck = [nid for nid in entry.get("on", []) if nid not in tie_end]
        if not struck:
            continue
        notes = []
        for nid in struck:
            staff, layer = info[nid]
            notes.append([midi[nid], staff, layer, round(dur_q[nid], 4), nid])
        notes.sort(key=lambda n: n[0])
        events.append({"q": round(q, 4), "m": cur_measure, "n": notes})

    total_q = measure_list[-1]["q"] + 4
    for i, m in enumerate(measure_list):
        nxt = measure_list[i + 1]["q"] if i + 1 < len(measure_list) else total_q
        m["len"] = round(nxt - m["q"], 4)

    score = {
        "title": "Piano Sonata No. 14 in C♯ minor, Op. 27 No. 2 — I. Adagio sostenuto",
        "composer": "Ludwig van Beethoven",
        "source": "Humdrum encoding by Craig Stuart Sapp (github.com/craigsapp/beethoven-piano-sonatas), after the Durand 1915 edition",
        "meter": [2, 2],
        "suggestedQuarterBpm": 108,
        "totalQ": total_q,
        "measures": measure_list,
        "events": events,
    }
    os.makedirs(OUT, exist_ok=True)
    with open(os.path.join(OUT, "score.json"), "w", encoding="utf-8") as f:
        json.dump(score, f, ensure_ascii=False, separators=(",", ":"))
    print(f"score.json: {len(events)} events, {len(measure_list)} measures, "
          f"{sum(len(e['n']) for e in events)} struck notes")


if __name__ == "__main__":
    main()
