#!/usr/bin/env python3
"""Turn a Firefox source checkout into this browser.

usage: apply.py FIREFOX_DIR OWNER/REPO

Every edit checks that the text it expects is really there, so if Mozilla
changes something this stops with a clear message instead of quietly shipping
a half-patched browser.
"""
import re
import shutil
import subprocess
import sys
from io import BytesIO
from pathlib import Path

from PIL import Image

ROOT = Path(__file__).resolve().parent.parent
SRC = Path(sys.argv[1]).resolve()
REPO = sys.argv[2]
CONF = dict(
    line.replace('"', "").split("=", 1)
    for line in (ROOT / "config.env").read_text(encoding="utf-8").split("\n")
    if "=" in line and not line.startswith("#")
)
NAME, SHORT, BIN = (CONF[k].strip() for k in ("NAME", "SHORT", "BIN"))
if not (
    re.fullmatch(r"[A-Za-z][A-Za-z0-9 ]*", NAME)
    and re.fullmatch(r"[A-Za-z][A-Za-z0-9]*", SHORT)
    and re.fullmatch(r"[a-z]+", BIN)
):
    sys.exit("config.env: NAME takes letters, digits and spaces; SHORT letters and digits; BIN lowercase letters")


def edit(path, old, new, count=1):
    f = SRC / path
    text = f.read_text(encoding="utf-8")
    found = text.count(old)
    if found != count:
        sys.exit(f"PATCH FAILED: {path}: expected {count} of {old!r}, found {found}")
    f.write_text(text.replace(old, new), encoding="utf-8", newline="\n")
    print("patched", path)


# ---- Branding ---------------------------------------------------------------

BRAND = SRC / "browser/branding" / BIN


def render(size):
    out = subprocess.run(
        ["rsvg-convert", "-w", str(size), "-h", str(size), str(ROOT / "branding/icon.svg")],
        check=True, capture_output=True,
    ).stdout
    return Image.open(BytesIO(out)).convert("RGBA")


def master():
    # Drop an icon.png (1024x1024) next to icon.svg to use that picture instead.
    png = ROOT / "branding/icon.png"
    return Image.open(png).convert("RGBA").resize((1024, 1024), Image.LANCZOS) if png.exists() else render(1024)


def branding():
    if BRAND.exists():
        shutil.rmtree(BRAND)
    shutil.copytree(SRC / "browser/branding/unofficial", BRAND)
    icon = master()

    def fit(size, scale=1.0, bg=None):
        w, h = size
        canvas = Image.new("RGBA", size, bg or (0, 0, 0, 0))
        s = round(min(w, h) * scale)
        i = icon.resize((s, s), Image.LANCZOS)
        canvas.alpha_composite(i, ((w - s) // 2, (h - s) // 2))
        return canvas

    glass = (18, 50, 54, 255)
    for f in sorted(BRAND.rglob("*")):
        if f.suffix not in (".png", ".ico", ".bmp", ".jpg"):
            continue
        size = Image.open(f).size
        if f.suffix == ".ico":
            sizes = [(n, n) for n in (16, 24, 32, 48, 64, 128, 256)]
            icon.resize((256, 256), Image.LANCZOS).save(f, sizes=sizes)
        elif f.suffix == ".bmp":
            fit(size, 0.8, (255, 255, 255, 255)).convert("RGB").save(f)
        elif f.suffix == ".jpg":
            fit(size, 0.4, glass).convert("RGB").save(f, quality=88)
        elif f.name in ("background.png", "about.png"):
            fit(size, 0.6, glass).save(f)
        else:
            fit(size, 0.86 if "150" in f.name or "Tile" in f.name else 1.0).save(f)

    png = BytesIO()
    icon.resize((512, 512), Image.LANCZOS).save(png, "PNG")
    if (ROOT / "branding/icon.png").exists():
        import base64
        svg = (
            '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512"><image width="512" height="512" '
            f'href="data:image/png;base64,{base64.b64encode(png.getvalue()).decode()}"/></svg>'
        )
    else:
        svg = (ROOT / "branding/icon.svg").read_text(encoding="utf-8")
    (BRAND / "content/about-logo.svg").write_text(svg, encoding="utf-8")
    (BRAND / "content/document_pdf.svg").write_text(svg, encoding="utf-8")
    # The new tab page shows this in a fixed 372x99 box, so size the text to fit.
    size = min(80, round(372 / (0.6 * len(NAME))))
    word = (
        '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 372 99" fill="context-fill #1e2326">'
        f'<text x="0" y="{49.5 + size * 0.35:.0f}" font-family="Segoe UI Variable Display, Segoe UI, system-ui, sans-serif" '
        f'font-size="{size}" font-weight="600" letter-spacing="-.5">{NAME}</text></svg>'
    )
    for n in ("about-wordmark.svg", "firefox-wordmark.svg"):
        (BRAND / "content" / n).write_text(word, encoding="utf-8")

    b = f"browser/branding/{BIN}/"
    (BRAND / "configure.sh").write_text(f'MOZ_APP_DISPLAYNAME="{NAME}"\n', encoding="utf-8")
    page = f"https://github.com/{REPO}/releases/latest"
    edit(b + "pref/firefox-branding.js", "https://nightly.mozilla.org", page, 2)
    edit(b + "branding.nsi", "Mozilla Developer Preview", NAME, 2)
    edit(b + "branding.nsi", '"mozilla.org"', f'"{NAME}"')
    edit(b + "branding.nsi", "https://www.mozilla.org\"", f"https://github.com/{REPO}\"")
    edit(b + "branding.nsi", "https://support.mozilla.org", f"https://github.com/{REPO}")
    for f in (BRAND / "locales/en-US").iterdir():
        t = f.read_text(encoding="utf-8")
        t = t.replace("Nightly", NAME).replace("-brand-product-name = Firefox", f"-brand-product-name = {NAME}")
        t = t.replace("-vendor-short-name = Mozilla", f"-vendor-short-name = {NAME}")
        f.write_text(t, encoding="utf-8", newline="\n")
    edit(b + "content/aboutDialog.css", "#130829", "#123236")
    print("branding done")


# ---- Theme ------------------------------------------------------------------

SKIN_FILES = (
    "browser.css", "glass-light.webp", "glass-dark.webp", "glass-ink-light.webp", "glass-ink-dark.webp",
    "theme-pond.webp", "theme-ink.webp", "theme-still.webp",
)


def theme():
    skin = SRC / "browser/themes/shared/komodo"
    skin.mkdir(exist_ok=True)
    for n in SKIN_FILES:
        shutil.copy(ROOT / "theme" / n, skin / n)
    shutil.copy(BRAND / "content/about-logo.svg", skin / "icon.svg")
    anchor = "  skin/classic/browser/browser-shared.css                      (../shared/browser-shared.css)\n"
    lines = "".join(
        f"  skin/classic/browser/komodo/{n}  (../shared/komodo/{n})\n"
        for n in ("icon.svg", *SKIN_FILES)
    )
    edit("browser/themes/shared/jar.inc.mn", anchor, anchor + lines)
    link = '  <link rel="stylesheet" href="chrome://browser/skin/places/editBookmark.css" />\n'
    edit(
        "browser/base/content/browser.xhtml", link,
        link + '  <link rel="stylesheet" href="chrome://browser/skin/komodo/browser.css" />\n',
    )
    css = SRC / "browser/extensions/newtab/css/activity-stream.css"
    text = css.read_text(encoding="utf-8")
    if ".top-site-outer" not in text:
        sys.exit("PATCH FAILED: the new tab page styles have changed")
    extra = (ROOT / "theme/newtab.css").read_text(encoding="utf-8").replace("%NAME%", NAME)
    css.write_text(text + extra, encoding="utf-8", newline="\n")

    # The living home page
    tab = "browser/extensions/newtab/"
    scene = (ROOT / "theme/scene.js").read_text(encoding="utf-8").replace("%NAME%", NAME)
    (SRC / tab / "data/content/scene.js").write_text(scene, encoding="utf-8", newline="\n")
    line = "  builtin-addons/newtab/data/content/newtab-render.js (./data/content/newtab-render.js)\n"
    edit(tab + "addon-jar.mn", line, line + line.replace("newtab-render", "scene"))
    line = '    "../data/content/remote-renderer-host.html",\n'
    edit(tab + "webext-glue/moz.build", line, line + '    "../data/content/scene.js",\n')
    # The page comes in three copies: normal, preloaded, and cached for startup.
    for page in (
        "prerendered/activity-stream.html",
        "prerendered/activity-stream-noscripts.html",
        "data/content/abouthomecache/page.html.template",
    ):
        edit(tab + page, "  </body>", '    <script src="resource://newtab/data/content/scene.js"></script>\n  </body>')

    # Settings > Appearance > theme picker
    prefs = "browser/components/preferences/"
    edit(
        prefs + "preferences.js", 'groupIds: ["appearance", "browserTheme", "relatedSettings"]',
        'groupIds: ["komodoTheme", "appearance", "browserTheme", "relatedSettings"]',
    )
    page = SRC / prefs / "config/appearance.mjs"
    with page.open("a", encoding="utf-8", newline="\n") as f:
        f.write("\n" + (ROOT / "theme/settings-picker.js").read_text(encoding="utf-8"))
    words = SRC / "browser/locales/en-US/browser/preferences/preferences.ftl"
    with words.open("a", encoding="utf-8", newline="\n") as f:
        f.write("\n" + (ROOT / "theme/settings-picker.ftl").read_text(encoding="utf-8").replace("%NAME%", NAME))
    print("theme done")


# ---- Settings, updates, installer --------------------------------------------

def settings():
    prefs = SRC / "browser/app/profile/firefox.js"
    with prefs.open("a", encoding="utf-8", newline="\n") as f:
        f.write("\n" + (ROOT / "settings/prefs.js").read_text(encoding="utf-8"))

    shutil.copy(ROOT / "settings/policies.json", SRC / "browser/app/distribution/policies.json")
    edit(
        "browser/app/distribution/moz.build", 'DIST_SUBDIR = ""\n',
        'DIST_SUBDIR = ""\n\nFINAL_TARGET_FILES.distribution += ["policies.json"]\n',
    )
    edit(
        "browser/installer/package-manifest.in",
        "#if defined(BUILT_BY_MOZILLA)\n@RESPATH@/distribution/*\n#endif",
        "@RESPATH@/distribution/*",
    )

    # Look for updates in this repo's newest release.
    ini = (SRC / "build/application.ini.in").read_text(encoding="utf-8")
    old = re.findall(r"^URL=https://@MOZ_APPUPDATE_HOST@/.*$", ini, re.M)
    if len(old) != 1:
        sys.exit("PATCH FAILED: update address not found in application.ini.in")
    edit("build/application.ini.in", old[0], f"URL=https://github.com/{REPO}/releases/latest/download/update.xml")

    # Registry and start menu names, so it never collides with real Firefox.
    nsi = "browser/installer/windows/nsis/defines.nsi.in"
    for key, value in (
        ("AppName               ", SHORT),
        ("DDEApplication        ", SHORT),
        ("AppRegName            ", SHORT),
        ("BrandProductName      ", NAME),
    ):
        edit(nsi, f'!define {key}"Firefox"', f'!define {key}"{value}"')
    edit(nsi, "https://incoming.telemetry.mozilla.org/submit", "https://localhost.invalid")

    # Install just for the current user: no admin prompt now or at each update.
    edit(
        "browser/installer/windows/nsis/installer.nsi",
        'InstallDir "$PROGRAMFILES64\\${BrandFullName}\\"',
        'InstallDir "$LOCALAPPDATA\\Programs\\${BrandFullName}\\"',
    )
    edit(
        "toolkit/mozapps/installer/windows/nsis/common.nsh",
        "        ; If an INI file is used, we try to elevate down that path when needed.\n        ${ElevateUAC}\n",
        "        ; If an INI file is used, we try to elevate down that path when needed.\n",
    )
    print("settings done")


branding()
theme()
settings()
print(f"{NAME} is ready to build")
