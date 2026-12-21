import type { CapacitorConfig } from "@capacitor/cli";

/**
 * The BotMaker app's Android shell (BotPilot, `dev.liqiye.botpilot`, until 2026-12-21). The web client (web/dist) is bundled into the APK and loaded from the
 * local `https://localhost` WebView origin.
 *
 * `androidScheme: "https"` keeps the bundled app on a secure origin (so localStorage etc. behave).
 * `cleartext: true` / `allowMixedContent` are needed by two of the four ways in: the default one (Tailscale,
 * plain `ws://` to the `100.x` address, which the tailnet encrypts) and the local network (plain `ws://`).
 * The public ways, Funnel and a Cloudflare tunnel, use `wss://`.
 */
const config: CapacitorConfig = {
  appId: "com.botmakerhub.app",
  appName: "BotMaker",
  webDir: "web/dist",
  android: {
    allowMixedContent: true,
  },
  server: {
    androidScheme: "https",
    cleartext: true,
  },
  plugins: {
    // BotMaker account sign-in (web/src/account.ts): native Firebase Auth, config from android/app/google-services.json.
    // Google needs `rgcfaIncludeGoogle = true` in android/variables.gradle; GitHub runs through Firebase's own OAuth.
    FirebaseAuthentication: {
      skipNativeAuth: false,
      providers: ["google.com", "github.com"],
    },
  },
};

export default config;
