# Komodo Dragon

Firefox with a sleek glass look, uBlock Origin and Dark Reader built in, and DuckDuckGo as the default search. It rebuilds itself whenever Mozilla ships a new Firefox ESR, and installed copies update themselves.

**Install:** download `komodo-setup.exe` from [the latest release](../../releases/latest). Windows will say the publisher is unknown, because the installer isn't signed: click **More info**, then **Run anyway**.

## Handy to know

- Themes are in **Settings > Appearance**: Pond, Ink (greyscale) and Still water (nothing moves). Light or dark follows Windows.
- On the home page, click anywhere and the komodo walks over. It stops completely when you switch tabs.
- Want the search box or shortcuts back on the home page? Use the faint pencil in its bottom right corner.
- Dark Reader: **Alt+Shift+D** turns it on or off, **Alt+Shift+A** does the same for just the current site.
- Settings says "Your browser is being managed by your organization." That's `settings/policies.json`, the file that sets the defaults. You can still change search, extensions, tracking and DNS in Settings; only telemetry and Firefox experiments are locked off.
- It keeps its own profile, so it can sit next to regular Firefox.

## Changing things

Edit a file on GitHub and commit. That starts a new build, and everyone gets it as an update.

| To change | Edit |
|---|---|
| Colors and layout | `theme/browser.css` (colors are at the top) |
| New tab page | `theme/newtab.css` |
| The pond and the komodo | `theme/scene.js` |
| Which theme people start with | `komodo.theme` in `settings/prefs.js` |
| Ribbon backdrop | the `theme/glass-*.webp` pictures |
| Icon | `branding/icon.svg`. Two alternates are in `branding/other-icons`. A 1024x1024 `branding/icon.png` is used instead if you add one |
| Extensions, search, privacy | `settings/policies.json` |
| Any other Firefox setting | `settings/prefs.js` |
| Name, Firefox version line | `config.env` |

## If a build fails

GitHub emails you, and an issue called "Browser build failed" opens here with a link to the log. Nobody loses their working browser, but nobody gets security fixes either until it's sorted. It tries again by itself twice a day.

## Google Safe Browsing

The phishing and malware warnings need your own free Google key. Make one at [console.cloud.google.com](https://console.cloud.google.com) (turn on the **Safe Browsing API**, then Credentials > Create API key). Add it here under **Settings > Secrets and variables > Actions** with the name `SAFEBROWSING_KEY`, then run the build again.

---

Built from [Mozilla Firefox](https://github.com/mozilla-firefox/firefox) source under the [MPL 2.0](LICENSE). Not affiliated with or endorsed by Mozilla or Comodo.
