#!/usr/bin/env python3
"""Control for run-readers.mjs: the entries of names.zip, zipped by Python's zipfile.

    python make-control.py <archives dir>

Writes control-names.zip and adds it to archives.json as a control: every reader
extracts it, but a failure does not fail the run. A reader that fails on this
archive too has a problem with the names, not with how zip.ts writes them.
"""
import json
import os
import sys
import zipfile

folder = sys.argv[1]
index_file = os.path.join(folder, "archives.json")
with open(index_file, encoding="utf-8") as f:
    index = json.load(f)
names = next(a for a in index if a["name"] == "names")

target = os.path.join(folder, "control-names.zip")
with zipfile.ZipFile(os.path.join(folder, names["file"])) as src:
    with zipfile.ZipFile(target, "w", zipfile.ZIP_DEFLATED) as out:
        for info in src.infolist():
            copy = zipfile.ZipInfo(info.filename, info.date_time)
            copy.compress_type = zipfile.ZIP_DEFLATED
            copy.external_attr = info.external_attr
            out.writestr(copy, src.read(info))

index = [a for a in index if a["name"] != "control-names"]
index.append(
    {
        **names,
        "name": "control-names",
        "file": "control-names.zip",
        "title": "CONTROL: the same names, zipped by Python (not yeet)",
        "bytes": os.path.getsize(target),
        "control": True,
    }
)
with open(index_file, "w", encoding="utf-8", newline="\n") as f:
    json.dump(index, f, indent=2, ensure_ascii=False)
    f.write("\n")
print(f"wrote {target}")
