import type { CapacitorConfig } from "@capacitor/cli";

const config: CapacitorConfig = {
  appId: "com.skynethwifi.app",
  appName: "Skynet HT WiFi",
  webDir: "dist",
  android: {
    backgroundColor: "#071a2b",
  },
  ios: {
    contentInset: "automatic",
  },
  plugins: {
    SplashScreen: {
      launchShowDuration: 1800,
      launchAutoHide: true,
      launchFadeOutDuration: 300,
      backgroundColor: "#ffffff",
      showSpinner: false,
    },
  },
};

export default config;
