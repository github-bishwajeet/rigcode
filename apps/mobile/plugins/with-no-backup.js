// Keeps everything the app stores out of Android backups and device-to-device transfers: the web
// view's storage (app_webview/, where the page keeps pairing codes and saved threads), databases/
// (AsyncStorage) and shared preferences. A pairing code copied to a new phone or a Google Drive
// backup would let that copy reach the computer.
//
// android:allowBackup="false" (app.json) turns off cloud backup, but on Android 12 and later
// device-to-device transfer still runs unless the data extraction rules exclude it, so this sets
// rules that exclude every domain for both.
const fs = require("node:fs");
const path = require("node:path");
const { withAndroidManifest, withDangerousMod, AndroidConfig } = require("expo/config-plugins");

const DOMAINS = ["root", "file", "database", "sharedpref", "external"];
const DEVICE_DOMAINS = ["device_root", "device_file", "device_database", "device_sharedpref"];

const exclude = (domains) =>
  domains.map((d) => `    <exclude domain="${d}" path="." />`).join("\n");

// Android 12+ (android:dataExtractionRules).
const extractionRules = `<?xml version="1.0" encoding="utf-8"?>
<!-- Written by plugins/with-no-backup.js. Nothing of Rig's is backed up or transferred. -->
<data-extraction-rules>
  <cloud-backup>
${exclude([...DOMAINS, ...DEVICE_DOMAINS])}
  </cloud-backup>
  <device-transfer>
${exclude([...DOMAINS, ...DEVICE_DOMAINS])}
  </device-transfer>
</data-extraction-rules>
`;

// Android 11 and earlier (android:fullBackupContent).
const backupRules = `<?xml version="1.0" encoding="utf-8"?>
<!-- Written by plugins/with-no-backup.js. Nothing of Rig's is backed up or transferred. -->
<full-backup-content>
${exclude(DOMAINS).replaceAll("    ", "  ")}
</full-backup-content>
`;

module.exports = function withNoBackup(config) {
  config = withDangerousMod(config, [
    "android",
    (c) => {
      const dir = path.join(c.modRequest.platformProjectRoot, "app/src/main/res/xml");
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, "rig_data_extraction_rules.xml"), extractionRules);
      fs.writeFileSync(path.join(dir, "rig_backup_rules.xml"), backupRules);
      return c;
    },
  ]);
  return withAndroidManifest(config, (c) => {
    const app = AndroidConfig.Manifest.getMainApplicationOrThrow(c.modResults);
    app.$["android:allowBackup"] = "false";
    app.$["android:fullBackupContent"] = "@xml/rig_backup_rules";
    app.$["android:dataExtractionRules"] = "@xml/rig_data_extraction_rules";
    return c;
  });
};
