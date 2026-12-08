import { Capacitor } from "@capacitor/core";
import { LocalNotifications } from "@capacitor/local-notifications";
import { Preferences } from "@capacitor/preferences";
import { Directory, Filesystem } from "@capacitor/filesystem";
import { Share } from "@capacitor/share";
import { jsPDF } from "jspdf";
import type { MobileLanguage } from "./mobile-i18n";

type ExpiringTicket = {
  id: string;
  router_username: string | null;
  status: string;
  expires_at: string | null;
  wifi_plans?: { name: string } | null;
};

type ReceiptPayment = {
  id: string;
  amount: number;
  currency: string;
  payment_method: string;
  payment_reference: string | null;
  provider_reference?: string | null;
  manual_transaction_id?: string | null;
  status: string;
  created_at: string;
  customer_phone: string | null;
  wifi_plans?: { name: string; code: string } | null;
};

const notificationBase = 620000;
const hashId = (value: string) => {
  let hash = 0;
  for (let index = 0; index < value.length; index += 1) hash = (hash * 31 + value.charCodeAt(index)) | 0;
  return notificationBase + (Math.abs(hash) % 90000);
};

export async function scheduleTicketExpiryReminders(
  tickets: ExpiringTicket[],
  language: MobileLanguage,
  userId: string,
): Promise<{ scheduled: number; permission: boolean }> {
  if (!Capacitor.isNativePlatform()) return { scheduled: 0, permission: false };
  const reminderSetting = await Preferences.get({ key: `skynet.mobile.${userId}.expiryReminders` });
  const pending = await LocalNotifications.getPending();
  const managed = pending.notifications.filter((item) => item.id >= notificationBase && item.id < notificationBase + 90000);
  if (managed.length) await LocalNotifications.cancel({ notifications: managed.map(({ id }) => ({ id })) });
  if (reminderSetting.value === "false") return { scheduled: 0, permission: true };

  const now = Date.now();
  const notifications: Array<{
    id: number;
    title: string;
    body: string;
    schedule: { at: Date };
    extra: { ticketId: string; kind: string };
  }> = [];
  for (const ticket of tickets) {
    if (!ticket.expires_at || ["expired", "revoked", "blocked"].includes(ticket.status)) continue;
    const expiry = new Date(ticket.expires_at);
    if (Number.isNaN(expiry.getTime()) || expiry.getTime() <= now) continue;
    const plan = ticket.wifi_plans?.name || "Wi-Fi";
    const labels = language === "ht"
      ? { title: "Skynet Wi-Fi", day: `Pakè ${plan} ou a ap ekspire nan 24 èdtan.`, hour: `Pakè ${plan} ou a ap ekspire nan yon èdtan.` }
      : language === "en"
        ? { title: "Skynet Wi-Fi", day: `Your ${plan} plan expires in 24 hours.`, hour: `Your ${plan} plan expires in one hour.` }
        : { title: "Skynet Wi-Fi", day: `Votre forfait ${plan} expire dans 24 heures.`, hour: `Votre forfait ${plan} expire dans une heure.` };
    const dayAt = new Date(expiry.getTime() - 24 * 60 * 60 * 1000);
    const hourAt = new Date(expiry.getTime() - 60 * 60 * 1000);
    if (dayAt.getTime() > now + 60_000) notifications.push({
      id: hashId(ticket.id + ":24h"), title: labels.title, body: labels.day,
      schedule: { at: dayAt }, extra: { ticketId: ticket.id, kind: "24h" },
    });
    if (hourAt.getTime() > now + 60_000) notifications.push({
      id: hashId(ticket.id + ":1h"), title: labels.title, body: labels.hour,
      schedule: { at: hourAt }, extra: { ticketId: ticket.id, kind: "1h" },
    });
  }
  if (!notifications.length) return { scheduled: 0, permission: true };

  const permission = await LocalNotifications.checkPermissions();
  const granted = permission.display === "granted"
    ? permission
    : await LocalNotifications.requestPermissions();
  if (granted.display !== "granted") return { scheduled: 0, permission: false };
  await LocalNotifications.schedule({ notifications });
  return { scheduled: notifications.length, permission: true };
}

export type PaymentReceiptFile = { blob: Blob; filename: string };

export function createPaymentReceipt(payment: ReceiptPayment, customerName: string, language: MobileLanguage): PaymentReceiptFile {
  const copy = language === "ht"
    ? { title: "RESI PEMAN", business: "Skynet HT Wi-Fi", customer: "Kliyan", plan: "Pakè", date: "Dat", method: "Mwayen peman", reference: "Referans", amount: "Montan", status: "Estati", paid: "Konfime", pending: "An atant", rejected: "Refize", footer: "Mèsi paske ou chwazi Skynet HT Wi-Fi." }
    : language === "en"
      ? { title: "PAYMENT RECEIPT", business: "Skynet HT Wi-Fi", customer: "Customer", plan: "Plan", date: "Date", method: "Payment method", reference: "Reference", amount: "Amount", status: "Status", paid: "Confirmed", pending: "Pending", rejected: "Rejected", footer: "Thank you for choosing Skynet HT Wi-Fi." }
      : { title: "REÇU DE PAIEMENT", business: "Skynet HT Wi-Fi", customer: "Client", plan: "Forfait", date: "Date", method: "Mode de paiement", reference: "Référence", amount: "Montant", status: "Statut", paid: "Confirmé", pending: "En attente", rejected: "Refusé", footer: "Merci d’avoir choisi Skynet HT Wi-Fi." };
  const pdf = new jsPDF({ unit: "mm", format: "a5" });
  const status = payment.status === "confirmed" ? copy.paid : payment.status === "rejected" ? copy.rejected : copy.pending;
  const reference = payment.payment_reference || payment.provider_reference || payment.manual_transaction_id || payment.id;
  pdf.setFillColor(7, 34, 55);
  pdf.rect(0, 0, 148, 38, "F");
  pdf.setTextColor(255, 255, 255);
  pdf.setFont("helvetica", "bold");
  pdf.setFontSize(18);
  pdf.text(copy.business, 14, 17);
  pdf.setFontSize(10);
  pdf.text(copy.title, 14, 28);
  pdf.setTextColor(25, 45, 62);
  pdf.setFont("helvetica", "normal");
  pdf.setFontSize(10);
  const rows: Array<[string, string]> = [
    [copy.customer, customerName || "—"],
    [copy.plan, payment.wifi_plans?.name || payment.wifi_plans?.code || "Wi-Fi"],
    [copy.date, new Date(payment.created_at).toLocaleString(language === "ht" ? "ht-HT" : language === "en" ? "en-US" : "fr-FR")],
    [copy.method, payment.payment_method],
    [copy.reference, reference],
    [copy.status, status],
  ];
  let y = 53;
  for (const [label, value] of rows) {
    pdf.setFont("helvetica", "bold");
    pdf.text(label, 14, y);
    pdf.setFont("helvetica", "normal");
    const wrapped = pdf.splitTextToSize(String(value), 82);
    pdf.text(wrapped, 68, y);
    y += Math.max(10, wrapped.length * 5 + 3);
    pdf.setDrawColor(226, 234, 240);
    pdf.line(14, y - 4, 134, y - 4);
  }
  pdf.setFont("helvetica", "bold");
  pdf.setFontSize(14);
  pdf.text(copy.amount, 14, y + 6);
  pdf.setTextColor(14, 112, 174);
  pdf.text(new Intl.NumberFormat(language === "ht" ? "ht-HT" : language === "en" ? "en-US" : "fr-FR", {
    style: "currency", currency: payment.currency === "USD" ? "USD" : "HTG",
  }).format(Number(payment.amount)), 134, y + 6, { align: "right" });
  pdf.setTextColor(90, 108, 123);
  pdf.setFont("helvetica", "normal");
  pdf.setFontSize(8);
  pdf.text(copy.footer, 14, 190);
  const filename = `SkynetHT-recu-${payment.id.slice(0, 8)}.pdf`;

  return { blob: pdf.output("blob"), filename };
}

export async function downloadPaymentReceipt(receipt: PaymentReceiptFile): Promise<{ uri?: string }> {
  if (!Capacitor.isNativePlatform()) {
    const url = URL.createObjectURL(receipt.blob);
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = receipt.filename;
    document.body.appendChild(anchor);
    anchor.click();
    anchor.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 60_000);
    return {};
  }
  const dataUri = await new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result || ""));
    reader.onerror = () => reject(new Error("Impossible de préparer le fichier PDF."));
    reader.readAsDataURL(receipt.blob);
  });
  const saved = await Filesystem.writeFile({ path: receipt.filename, data: dataUri.split(",")[1], directory: Directory.Documents, recursive: true });
  return { uri: saved.uri };
}

export async function sharePaymentReceipt(receipt: PaymentReceiptFile, uri?: string) {
  if (Capacitor.isNativePlatform()) {
    if (!uri) throw new Error("Téléchargez le reçu PDF avant de le partager.");
    await Share.share({ title: "Reçu de paiement", text: "Skynet HT Wi-Fi · Reçu de paiement", url: uri, dialogTitle: "Partager le reçu PDF" });
    return;
  }
  const file = new File([receipt.blob], receipt.filename, { type: "application/pdf" });
  if (navigator.share && navigator.canShare?.({ files: [file] })) {
    await navigator.share({ title: "Reçu de paiement", files: [file] });
    return;
  }
  throw new Error("Le partage de fichiers n’est pas pris en charge par ce navigateur.");
}
