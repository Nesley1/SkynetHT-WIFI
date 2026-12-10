import React from "react";
import ReactDOM from "react-dom/client";
import App from "./App";
import WifiPromoPage from "./WifiPromoPage";
import "./styles.css";

const isWifiPromo = window.location.pathname.replace(/\/+$/, "") === "/wifi";

ReactDOM.createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    {isWifiPromo ? <WifiPromoPage /> : <App />}
  </React.StrictMode>,
);
