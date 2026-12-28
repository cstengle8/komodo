#!/usr/bin/env python3
"""Turn a Firefox source checkout into this browser.

usage: apply.py FIREFOX_DIR OWNER/REPO     (TARGET=linux in the environment for Linux)

Every edit checks that the text it expects is really there, so if Mozilla
changes something this stops with a clear message instead of quietly shipping
a half-patched browser.
"""
import os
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
LINUX = os.environ.get("TARGET", "windows") == "linux"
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
    # A simpler drawing for tabs and the taskbar, where fine detail turns to mush.
    tiny = ROOT / "branding/icon-small.png"
    small = Image.open(tiny).convert("RGBA") if tiny.exists() and (ROOT / "branding/icon.png").exists() else icon

    def art(s):
        return (small if s <= 48 else icon).resize((s, s), Image.LANCZOS)

    def fit(size, scale=1.0, bg=None):
        w, h = size
        canvas = Image.new("RGBA", size, bg or (0, 0, 0, 0))
        s = round(min(w, h) * scale)
        i = art(s)
        canvas.alpha_composite(i, ((w - s) // 2, (h - s) // 2))
        return canvas

    glass = (18, 50, 54, 255)
    for f in sorted(BRAND.rglob("*")):
        if f.suffix not in (".png", ".ico", ".bmp", ".jpg"):
            continue
        size = Image.open(f).size
        if f.suffix == ".ico":
            pics = [art(n) for n in ICO_SIZES]
            pics[-1].save(f, sizes=[(n, n) for n in ICO_SIZES], append_images=pics[:-1])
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
    page = f"https://github.com/{REPO}/releases/" + ("tag/linux" if LINUX else "latest")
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
    "theme-pond.webp", "theme-ink.webp", "theme-still.webp", "edge-water.webp", "edge-glass.webp",
    "logo-smoke.webp", "logo-teal.webp", "logo-amber.webp", "keyboard.svg",
)
ICO_SIZES = (16, 20, 24, 32, 40, 48, 64, 128, 256)


def logos(skin):
    """The other logos you can pick in Settings: one toolbar picture and one Windows icon each."""
    made = []
    for big in sorted((ROOT / "branding/logos").glob("*.png")):
        if big.stem.endswith("-small"):
            continue
        large = Image.open(big).convert("RGBA")
        tiny = big.with_name(f"{big.stem}-small.png")
        small = Image.open(tiny).convert("RGBA") if tiny.exists() else large
        small.resize((108, 108), Image.LANCZOS).save(skin / f"icon-{big.stem}.png")
        pics = [(small if n <= 48 else large).resize((n, n), Image.LANCZOS) for n in ICO_SIZES]
        pics[-1].save(skin / f"komodo-{big.stem}.ico", sizes=[(n, n) for n in ICO_SIZES], append_images=pics[:-1])
        made += [f"icon-{big.stem}.png", f"komodo-{big.stem}.ico"]
    return made


def theme():
    skin = SRC / "browser/themes/shared/komodo"
    skin.mkdir(exist_ok=True)
    for n in SKIN_FILES:
        shutil.copy(ROOT / "theme" / n, skin / n)
    small = ROOT / "branding/icon-small.png"
    pic = Image.open(small).convert("RGBA") if small.exists() and (ROOT / "branding/icon.png").exists() else master()
    for n in ("icon.png", "icon-smoke.png"):  # the menu button
        pic.resize((108, 108), Image.LANCZOS).save(skin / n)
    anchor = "  skin/classic/browser/browser-shared.css                      (../shared/browser-shared.css)\n"
    lines = "".join(
        f"  skin/classic/browser/komodo/{n}  (../shared/komodo/{n})\n"
        for n in ("icon.png", "icon-smoke.png", *logos(skin), *SKIN_FILES)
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
    # Lets the page remember how big the pond is
    edit(
        tab + "lib/ActivityStream.sys.mjs", "export const PREFS_CONFIG = new Map([\n",
        'export const PREFS_CONFIG = new Map([\n  ["komodoSize", { title: "Size of the pond on the home page", value: "0.6,0.62", allowSetFromContent: { type: "string" } }],\n',
    )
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

    # Settings > Shortcuts
    line = "   content/browser/preferences/config/accessibility.mjs                 (config/accessibility.mjs)\n"
    edit(prefs + "jar.mn", line, line + "   content/browser/preferences/config/komodo-shortcuts.mjs              (config/komodo-shortcuts.mjs)\n")
    shutil.copy(ROOT / "theme/settings-shortcuts.mjs", SRC / prefs / "config/komodo-shortcuts.mjs")
    line = '  ai: {\n    l10nId: "preferences-ai-controls-header3",\n'
    edit(prefs + "preferences.js", line, """  komodoShortcuts: {
    l10nId: "komodo-shortcuts-header",
    groupIds: ["komodoKeysAnywhere", "komodoKeysVideo", "komodoKeysPen", "komodoKeysNotes", "komodoKeysTables", "komodoKeysPlotter", "komodoKeysProjects", "komodoKeysGraph"],
    module: "chrome://browser/content/preferences/config/komodo-shortcuts.mjs",
    iconSrc: "chrome://browser/skin/komodo/keyboard.svg",
    visible: () => true,
  },
""" + line)
    line = '      <html:moz-page-nav-button id="category-downloads"\n'
    edit(prefs + "preferences.xhtml", line, """      <html:moz-page-nav-button id="category-komodo-shortcuts"
        view="paneKomodoShortcuts"
        iconsrc="chrome://browser/skin/komodo/keyboard.svg"
        data-l10n-id="pane-komodo-shortcuts-title">
      </html:moz-page-nav-button>
""" + line)
    with words.open("a", encoding="utf-8", newline="\n") as f:
        f.write("\n" + (ROOT / "theme/settings-shortcuts.ftl").read_text(encoding="utf-8"))
    # and in Firefox's own list of keys
    line = '    cat = keys["customkeys-category-navigation"] = {};\n'
    edit("browser/components/customkeys/CustomKeysParent.sys.mjs", line, """    cat = keys.Komodo = {};
    add(cat, "key_komodo", "Open or close the Komodo sidebar");
    add(cat, "key_komodoPen", "Pen on or off");
""" + line)
    print("theme done")


# ---- Notes, tables, reminders -------------------------------------------------

def sidebar():
    here = ROOT / "theme/sidebar"
    there = SRC / "browser/base/content/komodo"
    if there.exists():
        shutil.rmtree(there)
    shutil.copytree(here, there)
    # The note editor borrows the code editor Firefox carries for its developer tools.
    if not (SRC / "devtools/client/shared/sourceeditor/codemirror6/codemirror6.bundle.mjs").exists():
        sys.exit("PATCH FAILED: Firefox's built-in code editor moved, and Notes needs it")
    files = sorted(f.relative_to(here).as_posix() for f in here.rglob("*") if f.is_file())
    anchor = "        content/browser/browser-a11yUtils.js          (content/browser-a11yUtils.js)\n"
    edit("browser/base/jar.mn", anchor, anchor + "".join(f"        content/browser/komodo/{f} (content/komodo/{f})\n" for f in files))

    # Start it with the browser
    anchor = "category browser-before-ui-startup moz-src:///browser/modules/ObserverForwarder.sys.mjs ObserverForwarder.init\n"
    module = "chrome://browser/content/komodo/Komodo.sys.mjs"
    edit("browser/components/BrowserComponents.manifest", anchor, f"{anchor}category browser-before-ui-startup {module} Komodo.init\n")
    anchor = "category browser-idle-startup resource://gre/modules/RFPHelper.sys.mjs RFPHelper.init\n"
    edit("browser/components/BrowserComponents.manifest", anchor, f"{anchor}category browser-idle-startup {module} Komodo.idle\n")

    # Pages that run in a note get a process of their own. Firefox lets the sidebar
    # do that, but a tab only if it's on a short list. Worth trying, not worth
    # stopping an update for: without it they say they only run in the sidebar.
    frames = SRC / "dom/base/nsFrameLoader.cpp"
    line = '            "about:addons"_ns,\n'
    if frames.exists() and frames.read_text(encoding="utf-8").count(line) == 1:
        edit("dom/base/nsFrameLoader.cpp", line, line + '            "about:komodo"_ns,\n')
    else:
        print("::warning::HTML pages in notes will only run in the sidebar: nsFrameLoader.cpp changed")

    # Its place in the sidebar and the View menu
    anchor = '    this.registerPrefSidebar(\n      "browser.ml.chat.enabled",\n'
    entry = """    this.registerPrefSidebar("komodo.sidebar.enabled", "viewKomodoSidebar", {
      name: "komodo",
      elementId: "sidebar-switcher-komodo",
      url: "chrome://browser/content/komodo/komodo.html",
      menuId: "menu_komodoSidebar",
      menuL10nId: "komodo-sidebar",
      revampL10nId: "komodo-sidebar",
      iconUrl: "chrome://browser/skin/reader-mode.svg",
    });

"""
    edit("browser/components/sidebar/browser-sidebar.js", anchor, entry + anchor)
    words = SRC / "browser/locales/en-US/browser/sidebar.ftl"
    with words.open("a", encoding="utf-8", newline="\n") as f:
        f.write("\n" + (ROOT / "theme/sidebar.ftl").read_text(encoding="utf-8"))
    print("sidebar done")


# ---- Settings, updates, installer --------------------------------------------

def web_name():
    """Tell websites this is Firefox. A name of our own breaks some of them, and makes everyone who uses it easy to pick out."""
    line = 'imply_option("MOZ_APP_VENDOR", "Mozilla")\n'
    edit("browser/moz.configure", line, line + 'imply_option("MOZ_APP_UA_NAME", "Firefox")\n')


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
    edit("build/application.ini.in", old[0], f"URL=https://github.com/{REPO}/releases/{'download/linux' if LINUX else 'latest/download'}/update.xml")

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


# ---- Linux --------------------------------------------------------------------

def linux():
    # The app menu's icons, one per logo and size. The installer puts them in place.
    folder = SRC / "browser/app/distribution/logos"
    folder.mkdir(exist_ok=True)
    small = ROOT / "branding/icon-small.png"
    normal = master()
    sets = {"smoke": (normal, Image.open(small).convert("RGBA") if small.exists() else normal)}
    for big in sorted((ROOT / "branding/logos").glob("*.png")):
        if not big.stem.endswith("-small"):
            tiny = big.with_name(f"{big.stem}-small.png")
            large = Image.open(big).convert("RGBA")
            sets[big.stem] = (large, Image.open(tiny).convert("RGBA") if tiny.exists() else large)
    names = []
    for logo, (large, tiny) in sets.items():
        for n in (32, 48, 64, 128, 256):
            names.append(f"{BIN}-{logo}-{n}.png")
            (tiny if n <= 48 else large).resize((n, n), Image.LANCZOS).save(folder / names[-1])
    line = 'FINAL_TARGET_FILES.distribution += ["policies.json"]\n'
    edit(
        "browser/app/distribution/moz.build", line,
        line + "FINAL_TARGET_FILES.distribution.logos += [\n" + "".join(f'    "logos/{n}",\n' for n in sorted(names)) + "]\n",
    )
    # The updater runs on its own, and has to find the browser's libraries next to
    # it. Without this, browsers download updates and then can't put them in.
    line = "if link_with_nss:\n    USE_LIBS += [\n"
    edit(
        "toolkit/mozapps/update/updater/updater-common.build", line,
        'if CONFIG["OS_ARCH"] == "Linux":\n    LDFLAGS += ["-Wl,-rpath,$ORIGIN"]\n\n' + line,
    )
    # Settings talks about the Start menu and the taskbar otherwise.
    words = SRC / "browser/locales/en-US/browser/preferences/preferences.ftl"
    text = words.read_text(encoding="utf-8")
    new, found = re.subn(r"(komodo-logo-group =\n    \.label = Logo\n    \.description = ).*", r"\1Changes the menu button and the icon in your app menu.", text)
    if found != 1:
        sys.exit("PATCH FAILED: the logo setting's description")
    words.write_text(new, encoding="utf-8", newline="\n")
    print("linux done")


branding()
theme()
sidebar()
web_name()
settings()
if LINUX:
    linux()
print(f"{NAME} is ready to build")
