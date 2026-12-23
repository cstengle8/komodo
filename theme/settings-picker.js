// The browser's own themes, added to the end of Firefox's appearance.mjs.
Preferences.addAll([{ id: "komodo.theme", type: "string" }]);

Preferences.addSetting({ id: "komodo-theme-chooser", pref: "komodo.theme" });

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
    ],
  },
});
