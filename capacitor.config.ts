import type { CapacitorConfig } from "@capacitor/cli";

const isAdminBuild = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env?.APP_FLAVOR === "admin";

const config: CapacitorConfig = {
  appId: isAdminBuild ? "com.skynethwifi.admin" : "com.skynethwifi.app",
  appName: isAdminBuild ? "SkynetHT Admin" : "Skynet HT WiFi",
  webDir: "dist",
  android: {
    backgroundColor: "#071a2b",
  },
  ios: {
    contentInset: "automatic",
  },
  plugins: {
    SplashScreen: {
      launchShowDuration: 4000,
      launchAutoHide: true,
      launchFadeOutDuration: 300,
      backgroundColor: "#ffffff",
      showSpinner: true,
      spinnerColor: "#1685c7",
    },
  },
};

export default config;
