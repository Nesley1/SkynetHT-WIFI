const ROUTER_REST_URL = process.env.MIKROTIK_REST_URL;
const ROUTER_API_USER = process.env.MIKROTIK_API_USER;
const ROUTER_API_PASSWORD = process.env.MIKROTIK_API_PASSWORD;

export function isRouterConfigured() {
  return Boolean(ROUTER_REST_URL && ROUTER_API_USER && ROUTER_API_PASSWORD);
}

export async function getRouterStatus() {
  if (!isRouterConfigured()) {
    return {
      configured: false,
      connected: false,
      message: "MikroTik integration is not configured yet.",
    };
  }

  let baseUrl;
  try {
    baseUrl = new URL(ROUTER_REST_URL);
  } catch {
    return { configured: true, connected: false, error: "INVALID_ROUTER_URL" };
  }

  // RouterOS REST must only be reached over HTTPS (normally through a private VPN).
  if (baseUrl.protocol !== "https:" || baseUrl.username || baseUrl.password) {
    return { configured: true, connected: false, error: "HTTPS_PRIVATE_ENDPOINT_REQUIRED" };
  }

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 5000);
  const authorization = Buffer.from(
    `${ROUTER_API_USER}:${ROUTER_API_PASSWORD}`,
    "utf8",
  ).toString("base64");

  try {
    const response = await fetch(
      new URL("/rest/system/resource", baseUrl).toString(),
      {
        method: "GET",
        headers: {
          Authorization: `Basic ${authorization}`,
          Accept: "application/json",
        },
        signal: controller.signal,
      },
    );

    if (!response.ok) {
      return {
        configured: true,
        connected: false,
        error: response.status === 401 || response.status === 403
          ? "ROUTER_AUTH_FAILED"
          : "ROUTER_HTTP_ERROR",
      };
    }

    const resources = await response.json();
    const resource = Array.isArray(resources) ? resources[0] : resources;
    if (!resource || typeof resource !== "object") {
      return { configured: true, connected: false, error: "INVALID_ROUTER_RESPONSE" };
    }

    return {
      configured: true,
      connected: true,
      router: {
        boardName: resource["board-name"] || null,
        version: resource.version || null,
        uptime: resource.uptime || null,
        cpuLoad: resource["cpu-load"] ?? null,
        freeMemory: resource["free-memory"] || null,
        totalMemory: resource["total-memory"] || null,
      },
    };
  } catch (error) {
    return {
      configured: true,
      connected: false,
      error: error?.name === "AbortError" ? "ROUTER_TIMEOUT" : "ROUTER_UNREACHABLE",
    };
  } finally {
    clearTimeout(timeout);
  }
}

export async function disconnectHotspotDevice(username, macAddress) {
  if (!isRouterConfigured()) throw new Error("ROUTER_NOT_CONFIGURED");
  const baseUrl = new URL(ROUTER_REST_URL);
  if (baseUrl.protocol !== "https:" || baseUrl.username || baseUrl.password) {
    throw new Error("HTTPS_PRIVATE_ENDPOINT_REQUIRED");
  }
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 5000);
  const authorization = Buffer.from(`${ROUTER_API_USER}:${ROUTER_API_PASSWORD}`, "utf8").toString("base64");
  try {
    const listResponse = await fetch(new URL("/rest/ip/hotspot/active", baseUrl), {
      headers: { Authorization: `Basic ${authorization}`, Accept: "application/json" },
      signal: controller.signal,
    });
    if (!listResponse.ok) throw new Error("ROUTER_ACTIVE_SESSIONS_READ_FAILED");
    const sessions = await listResponse.json();
    const matching = (Array.isArray(sessions) ? sessions : [sessions]).filter((session) =>
      session?.user === username && String(session?.["mac-address"] || "").toUpperCase() === macAddress.toUpperCase()
      && session?.[".id"]);
    for (const session of matching) {
      const removeResponse = await fetch(
        new URL(`/rest/ip/hotspot/active/${encodeURIComponent(session[".id"])}`, baseUrl),
        { method: "DELETE", headers: { Authorization: `Basic ${authorization}` }, signal: controller.signal },
      );
      if (!removeResponse.ok && removeResponse.status !== 404) throw new Error("ROUTER_SESSION_DISCONNECT_FAILED");
    }
    return { disconnected: matching.length };
  } catch (error) {
    if (error?.name === "AbortError") throw new Error("ROUTER_TIMEOUT");
    throw error;
  } finally {
    clearTimeout(timeout);
  }
}
