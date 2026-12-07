import { useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { Capacitor } from "@capacitor/core";
import { Preferences } from "@capacitor/preferences";
import { BiometricAuth } from "@aparajita/capacitor-biometric-auth";
import { translate, type MobileLanguage } from "../lib/mobile-i18n";

type Props = {
  userId: string;
  language: MobileLanguage;
  onLanguageChange: (language: MobileLanguage) => void;
  onNotice: (message: string) => void;
  showSettings: boolean;
};

async function hashPin(pin: string, salt: string) {
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey("raw", encoder.encode(pin), "PBKDF2", false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits(
    { name: "PBKDF2", salt: encoder.encode(salt), iterations: 180000, hash: "SHA-256" },
    key,
    256,
  );
  return Array.from(new Uint8Array(bits), (value) => value.toString(16).padStart(2, "0")).join("");
}

export default function MobileSettings({ userId, language, onLanguageChange, onNotice, showSettings }: Props) {
  const [theme, setTheme] = useState<"light" | "dark">("light");
  const [pinConfigured, setPinConfigured] = useState(false);
  const [biometricEnabled, setBiometricEnabled] = useState(false);
  const [expiryRemindersEnabled, setExpiryRemindersEnabled] = useState(true);
  const [pinDraft, setPinDraft] = useState("");
  const [pinConfirm, setPinConfirm] = useState("");
  const [pinEntry, setPinEntry] = useState("");
  const [pinCurrent, setPinCurrent] = useState("");
  const [locked, setLocked] = useState(false);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const [settingsSlot, setSettingsSlot] = useState<HTMLElement | null>(null);
  const native = Capacitor.isNativePlatform();
  const prefix = `skynet.mobile.${userId}.`;
  const t = (key: string) => translate(language, key);

  useEffect(() => {
    let alive = true;
    (async () => {
      const [savedTheme, savedPin, savedBiometric, savedLanguage, savedReminders] = await Promise.all([
        Preferences.get({ key: prefix + "theme" }),
        Preferences.get({ key: prefix + "pinHash" }),
        Preferences.get({ key: prefix + "biometric" }),
        Preferences.get({ key: prefix + "language" }),
        Preferences.get({ key: prefix + "expiryReminders" }),
      ]);
      if (!alive) return;
      const nextTheme = savedTheme.value === "dark" ? "dark" : "light";
      setTheme(nextTheme);
      document.documentElement.dataset.theme = nextTheme;
      setPinConfigured(Boolean(savedPin.value));
      setBiometricEnabled(savedBiometric.value === "true");
      setExpiryRemindersEnabled(savedReminders.value !== "false");
      if (savedLanguage.value === "fr" || savedLanguage.value === "ht" || savedLanguage.value === "en") {
        onLanguageChange(savedLanguage.value);
      }
      if (native && savedPin.value) setLocked(true);
    })().catch(() => undefined);
    return () => { alive = false; };
  }, [userId]);

  useEffect(() => {
    if (!native || !pinConfigured || locked) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const lock = () => setLocked(true);
    const resetTimer = () => {
      if (timer) clearTimeout(timer);
      timer = setTimeout(lock, 5 * 60 * 1000);
    };
    const activityEvents = ["pointerdown", "touchstart", "keydown"];
    activityEvents.forEach((event) => window.addEventListener(event, resetTimer, { passive: true }));
    resetTimer();
    const appStateListener = import("@capacitor/app").then(({ App }) =>
      App.addListener("appStateChange", ({ isActive }) => {
        if (!isActive) lock();
        else if (timer) clearTimeout(timer);
      }),
    );
    return () => {
      if (timer) clearTimeout(timer);
      activityEvents.forEach((event) => window.removeEventListener(event, resetTimer));
      void appStateListener.then((listener) => listener.remove()).catch(() => undefined);
    };
  }, [native, pinConfigured, locked]);

  const saveTheme = async (value: "light" | "dark") => {
    setTheme(value);
    document.documentElement.dataset.theme = value;
    await Preferences.set({ key: prefix + "theme", value });
    onNotice(t("settingsSaved"));
  };

  useEffect(() => {
    const toggle = () => { void saveTheme(theme === "dark" ? "light" : "dark"); };
    window.addEventListener("skynet-toggle-theme", toggle);
    return () => window.removeEventListener("skynet-toggle-theme", toggle);
  }, [theme, userId]);

  const saveExpiryReminders = async (enabled: boolean) => {
    setExpiryRemindersEnabled(enabled);
    await Preferences.set({ key: prefix + "expiryReminders", value: String(enabled) });
    window.dispatchEvent(new CustomEvent("skynet-mobile-reminders-change", { detail: { enabled } }));
    onNotice(t("settingsSaved"));
  };

  const saveLanguage = async (value: MobileLanguage) => {
    onLanguageChange(value);
    await Preferences.set({ key: prefix + "language", value });
    onNotice(t("settingsSaved"));
  };

  const savePin = async () => {
    setMessage("");
    if (!/^\d{4,8}$/.test(pinDraft)) { setMessage("PIN lan dwe gen 4 a 8 chif."); return; }
    if (pinDraft !== pinConfirm) { setMessage("De PIN yo pa menm."); return; }
    setBusy(true);
    try {
      const salt = crypto.randomUUID();
      const digest = await hashPin(pinDraft, salt);
      await Preferences.set({ key: prefix + "pinSalt", value: salt });
      await Preferences.set({ key: prefix + "pinHash", value: digest });
      setPinConfigured(true);
      setPinDraft("");
      setPinConfirm("");
      onNotice(t("pinSaved"));
    } catch {
      setMessage("Pa t kapab anrejistre PIN lan sou aparèy sa a.");
    } finally { setBusy(false); }
  };

  const toggleBiometric = async () => {
    setMessage("");
    if (!pinConfigured) { setMessage("Kreye yon PIN anvan ou aktive byometri."); return; }
    setBusy(true);
    try {
      const availability = await BiometricAuth.checkBiometry();
      if (!availability.isAvailable) { setMessage(t("biometricUnavailable")); return; }
      await BiometricAuth.authenticate({ reason: "Déverrouillez votre espace Skynet Wi-Fi", allowDeviceCredential: true });
      const next = !biometricEnabled;
      await Preferences.set({ key: prefix + "biometric", value: String(next) });
      setBiometricEnabled(next);
      onNotice(t("settingsSaved"));
    } catch {
      setMessage("Verifikasyon byometrik la pa t reyisi.");
    } finally { setBusy(false); }
  };

  const disablePin = async () => {
    setMessage("");
    if (!/^\\d{4,8}$/.test(pinCurrent)) { setMessage(t("wrongPin")); return; }
    setBusy(true);
    try {
      const [{ value: salt }, { value: storedHash }] = await Promise.all([
        Preferences.get({ key: prefix + "pinSalt" }),
        Preferences.get({ key: prefix + "pinHash" }),
      ]);
      const candidate = salt ? await hashPin(pinCurrent, salt) : "";
      if (!storedHash || candidate !== storedHash) { setMessage(t("wrongPin")); return; }
      await Promise.all([
        Preferences.remove({ key: prefix + "pinSalt" }),
        Preferences.remove({ key: prefix + "pinHash" }),
        Preferences.set({ key: prefix + "biometric", value: "false" }),
      ]);
      setPinConfigured(false);
      setBiometricEnabled(false);
      setPinCurrent("");
      setLocked(false);
      onNotice(t("settingsSaved"));
    } catch {
      setMessage("Pa t kapab dezaktive PIN lan. Eseye ankò.");
    } finally { setBusy(false); }
  };

  const unlockWithPin = async () => {
    setMessage("");
    if (!/^\d{4,8}$/.test(pinEntry)) { setMessage(t("wrongPin")); return; }
    setBusy(true);
    try {
      const [{ value: salt }, { value: storedHash }] = await Promise.all([
        Preferences.get({ key: prefix + "pinSalt" }),
        Preferences.get({ key: prefix + "pinHash" }),
      ]);
      const candidate = salt ? await hashPin(pinEntry, salt) : "";
      if (!storedHash || candidate !== storedHash) { setMessage(t("wrongPin")); return; }
      setLocked(false);
      setPinEntry("");
    } catch {
      setMessage("Pa t kapab verifye PIN lan. Eseye ankò.");
    } finally { setBusy(false); }
  };

  const unlockWithBiometric = async () => {
    setMessage("");
    setBusy(true);
    try {
      await BiometricAuth.authenticate({ reason: "Déverrouillez votre espace Skynet Wi-Fi", allowDeviceCredential: true });
      setLocked(false);
    } catch { setMessage("Déverrouillage biométrique annulé ou refusé."); }
    finally { setBusy(false); }
  };

  if (!native) return null;

  useEffect(() => {
    setSettingsSlot(showSettings ? document.getElementById("mobile-settings-slot") : null);
  }, [showSettings]);

  return <>
    {showSettings && settingsSlot && createPortal(<section className="panel mobile-preferences">
      <div className="mobile-preferences-heading"><div><h3>{t("appSettings")}</h3><p>Paramètres enregistrés sur cet appareil.</p></div></div>
      <div className="mobile-preference-row">
        <label htmlFor="mobile-language">{t("language")}</label>
        <select id="mobile-language" value={language} onChange={(event) => void saveLanguage(event.target.value as MobileLanguage)}>
          <option value="ht">Kreyòl ayisyen</option><option value="fr">Français</option><option value="en">English</option>
        </select>
      </div>
      <div className="mobile-security-block">
        <h4>{t("pin")}</h4>
        <p>PIN lokal sa a ajoute yon baryè sou aplikasyon an; li pa ranplase modpas kont Skynet ou.</p>
        <div className="mobile-pin-fields">
          <input aria-label="Nouvo PIN" inputMode="numeric" autoComplete="new-password" type="password" maxLength={8} value={pinDraft} onChange={(event) => setPinDraft(event.target.value.replace(/\D/g, ""))} placeholder="4–8 chif"/>
          <input aria-label="Konfime PIN" inputMode="numeric" autoComplete="new-password" type="password" maxLength={8} value={pinConfirm} onChange={(event) => setPinConfirm(event.target.value.replace(/\D/g, ""))} placeholder="Konfime PIN"/>
          <button className="button button-primary" type="button" disabled={busy} onClick={() => void savePin()}>{t("setPin")}</button>
        </div>
        {pinConfigured && <span className="mobile-setting-status">PIN aktive · verrouillage après 5 min d’inactivité</span>}
        {pinConfigured && <div className="mobile-pin-fields mobile-pin-remove">
          <input aria-label={t("currentPin")} inputMode="numeric" type="password" maxLength={8} value={pinCurrent} onChange={(event) => setPinCurrent(event.target.value.replace(/\\D/g, ""))} placeholder={t("currentPin")}/>
          <button className="button button-outline" type="button" disabled={busy} onClick={() => void disablePin()}>{t("removePin")}</button>
        </div>}
      </div>
      <div className="mobile-preference-row">
        <div><b>{t("expiryReminder")}</b><small>{expiryRemindersEnabled ? "Aktive" : "Pa aktive"}</small></div>
        <input aria-label={t("expiryReminder")} type="checkbox" checked={expiryRemindersEnabled} onChange={(event) => void saveExpiryReminders(event.target.checked)}/>
      </div>
      <div className="mobile-preference-row">
        <div><b>{t("biometric")}</b><small> {biometricEnabled ? "Aktive" : "Pa aktive"}</small></div>
        <button className="button button-outline" type="button" disabled={busy} onClick={() => void toggleBiometric()}>{t("enableBiometric")}</button>
      </div>
      {message && <p className="field-error">{message}</p>}
    </section>, settingsSlot)}

    {locked && <div className="mobile-lock-screen" role="dialog" aria-modal="true" aria-label={t("unlock")}>
      <div className="mobile-lock-card">
        <div className="setting-icon">🔒</div>
        <h2>Skynet HT Wi-Fi</h2><p>{t("enterPin")}</p>
        <form onSubmit={(event) => { event.preventDefault(); void unlockWithPin(); }}>
          <input autoFocus inputMode="numeric" type="password" maxLength={8} value={pinEntry} onChange={(event) => setPinEntry(event.target.value.replace(/\D/g, ""))} aria-label={t("enterPin")}/>
          <button className="button button-primary full-button" disabled={busy}>{t("unlock")}</button>
        </form>
        {biometricEnabled && <button className="button button-outline full-button" disabled={busy} onClick={() => void unlockWithBiometric()}>{t("unlockBiometric")}</button>}
        {message && <p className="field-error">{message}</p>}
      </div>
    </div>}
  </>;
}
