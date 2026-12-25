// The browser's own themes, added to the end of Firefox's appearance.mjs.
Preferences.addAll([
  { id: "komodo.theme", type: "string" },
  { id: "komodo.edge", type: "string" },
  { id: "komodo.logo", type: "string" },
]);

Preferences.addSetting({ id: "komodo-theme-chooser", pref: "komodo.theme" });
Preferences.addSetting({ id: "komodo-edge-chooser", pref: "komodo.edge" });
Preferences.addSetting({ id: "komodo-logo-chooser", pref: "komodo.logo" });

SettingGroupManager.registerGroups({
  komodoTheme: {
    l10nId: "komodo-theme-group",
    iconSrc: "chrome://browser/skin/customize.svg",
    headingLevel: 2,
    items: [
      {
        id: "komodo-theme-chooser",
        control: "moz-visual-picker",
        options: ["pond", "ink", "still"].map(value => ({
          value,
          l10nId: `komodo-theme-${value}`,
          controlAttrs: {
            id: `komodo-theme-${value}`,
            class: "setting-chooser-item",
            imagesrc: `chrome://browser/skin/komodo/theme-${value}.webp`,
          },
        })),
      },
      {
        id: "komodo-edge-chooser",
        l10nId: "komodo-edge-group",
        control: "moz-visual-picker",
        options: ["water", "glass"].map(value => ({
          value,
          l10nId: `komodo-edge-${value}`,
          controlAttrs: {
            id: `komodo-edge-${value}`,
            class: "setting-chooser-item",
            imagesrc: `chrome://browser/skin/komodo/edge-${value}.webp`,
          },
        })),
      },
      {
        id: "komodo-logo-chooser",
        l10nId: "komodo-logo-group",
        control: "moz-visual-picker",
        options: ["smoke", "teal", "amber"].map(value => ({
          value,
          l10nId: `komodo-logo-${value}`,
          controlAttrs: {
            id: `komodo-logo-${value}`,
            class: "setting-chooser-item",
            imagesrc: `chrome://browser/skin/komodo/logo-${value}.webp`,
          },
        })),
      },
    ],
  },
});
