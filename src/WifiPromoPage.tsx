import { ArrowUpRight, Download, Globe2, Wifi } from "lucide-react";
import "./WifiPromoPage.css";

const APK_URL = "https://github.com/Nesley1/SkynetHT-WIFI/releases/latest/download/app-release.apk";
const SITE_URL = "https://skynetht-wifi.vercel.app/";

export default function WifiPromoPage() {
  return (
    <main className="wifi-promo-page">
      <div className="wifi-promo-glow wifi-promo-glow-one" />
      <div className="wifi-promo-glow wifi-promo-glow-two" />
      <section className="wifi-promo-card">
        <a className="wifi-promo-brand" href={SITE_URL} aria-label="SkynetHT accueil">
          <img src="/brand-skynet-wifi.svg" alt="SkynetHT WiFi" />
        </a>
        <div className="wifi-promo-mark"><Wifi size={25} strokeWidth={2.2} /></div>
        <p className="wifi-promo-eyebrow">BIENVENUE SUR SKYNETHT</p>
        <h1>Restez connecté.<br /><span>Tout SkynetHT à portée de main.</span></h1>
        <p className="wifi-promo-description">
          Merci d’utiliser le réseau SkynetHT. Choisissez ce que vous souhaitez faire :
        </p>
        <div className="wifi-promo-actions">
          <a className="wifi-promo-action wifi-promo-action-primary" href={APK_URL}>
            <span className="wifi-promo-action-icon"><Download size={22} /></span>
            <span className="wifi-promo-action-copy"><strong>Télécharger l’application</strong><small>Application Android · APK</small></span>
            <ArrowUpRight className="wifi-promo-arrow" size={19} />
          </a>
          <a className="wifi-promo-action wifi-promo-action-secondary" href={SITE_URL}>
            <span className="wifi-promo-action-icon"><Globe2 size={22} /></span>
            <span className="wifi-promo-action-copy"><strong>Visiter le site web</strong><small>Ouvrir skynetht-wifi.vercel.app</small></span>
            <ArrowUpRight className="wifi-promo-arrow" size={19} />
          </a>
        </div>
        <p className="wifi-promo-footnote">SkynetHT · Votre connexion, votre univers.</p>
      </section>
    </main>
  );
}
