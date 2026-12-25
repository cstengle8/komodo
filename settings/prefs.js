// Default settings. Anyone can still change these in about:config.

// Security that rarely breaks sites
pref("dom.security.https_first", true);
pref("privacy.globalprivacycontrol.enabled", true);

// Keep the layout the theme was made for
pref("browser.nova.enabled", false);
pref("sidebar.revamp", false);
pref("widget.windows.mica", false);

// The look: "pond", "ink" (greyscale) or "still". Picked in Settings > Appearance.
pref("komodo.theme", "pond");
// The edge of the pond on the home page: "water" (alive) or "glass" (a clean pane).
pref("komodo.edge", "water");
// The logo: "smoke", "teal" or "amber". Picked in Settings > Appearance.
pref("komodo.logo", "smoke");

// Notes, tables and reminders (F8). Folders are empty until you choose your own;
// everything goes in Documents\\Komodo by default.
pref("komodo.sidebar.enabled", true);
pref("komodo.sidebar.view", "notes");
pref("komodo.folder", "");
pref("komodo.notes.folder", "");

// No ads or promos
pref("browser.urlbar.quicksuggest.enabled", false);
pref("browser.urlbar.trending.featureGate", false);
pref("browser.newtabpage.activity-stream.showWeather", false);
pref("browser.discovery.enabled", false);
pref("extensions.htmlaboutaddons.recommendations.enabled", false);

// Updates come from this project's own GitHub releases
pref("app.update.BITS.enabled", false);
pref("app.update.interval", 21600);

// No "new look" notice at the top of Settings.
pref("browser.settings-redesign.promo.dismissed", true);
