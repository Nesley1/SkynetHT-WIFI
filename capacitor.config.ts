import type { CapacitorConfig } from "@capacitor/cli";

const config: CapacitorConfig = {
  appId: "com.skynethwifi.app",
  appName: "Skynet HT WiFi",
  webDir: "dist",
  bundledWebRuntime: false,
  android: {
    backgroundColor: "#071a2b",
  },
  ios: {
    contentInset: "automatic",
  },
};

export default config;
