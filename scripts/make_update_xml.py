#!/usr/bin/env python3
"""Write update.xml, the file installed browsers read to find a new version.

usage: make_update_xml.py update.mar platform.ini DOWNLOAD_URL OUT_FILE [linux]
"""
import configparser
import hashlib
import re
import sys
from pathlib import Path
from xml.sax.saxutils import quoteattr as q

mar, ini, url, out = sys.argv[1:5]
linux = sys.argv[5:] == ["linux"]
data = Path(mar).read_bytes()
if data[:4] != b"MAR1":
    sys.exit(f"{mar} is not an update file")
conf = configparser.ConfigParser()
conf.read(ini)
version, build = conf["Build"]["Milestone"], conf["Build"]["BuildID"]

# A browser compares this with the stamp compiled into it, so that's the one to
# announce. If the two ever differ, it would be offered the same version forever.
for exe in Path(ini).parent.glob(Path(mar).stem if linux else "*.exe"):
    stamps = set(re.findall(rb"(?<!\d)20\d{12}(?!\d)", exe.read_bytes()))
    if exe.stem == Path(mar).stem and len(stamps) == 1:
        inside = stamps.pop().decode()
        if inside != build:
            print(f"platform.ini says {build} but the program says {inside}; using that")
            build = inside
page = url.split("/releases/")[0] + ("/releases/tag/linux" if linux else "/releases/latest")
Path(out).write_text(
    '<?xml version="1.0" encoding="UTF-8"?>\n<updates>\n'
    f'  <update type="minor" displayVersion={q(version)} appVersion={q(version)} '
    f'platformVersion={q(version)} buildID={q(build)} detailsURL={q(page)}>\n'
    f'    <patch type="complete" URL={q(url)} hashFunction="sha512" '
    f'hashValue="{hashlib.sha512(data).hexdigest()}" size="{len(data)}"/>\n'
    "  </update>\n</updates>\n",
    encoding="utf-8",
)
print(f"update.xml: version {version}, build {build}, {len(data) / 1e6:.0f} MB")
