# Skynet Wi-Fi — HotSpot device limits

This feature tracks distinct client MAC addresses per voucher for the lifetime of the ticket. It does not count only concurrent sessions: a device remains registered after it disconnects until an administrator releases it.

## Device allowances

The companion migration `20261203120000_wifi_ticket_device_limits.sql` assigns these defaults by plan duration:

- Up to 1 hour: 1 device
- Up to 1 day: 2 devices
- Up to 7 days: 3 devices
- Up to 15 days: 4 devices
- More than 15 days (including 30 days): 5 devices

Each issued ticket snapshots the plan allowance. An administrator can change a ticket's limit from 1 to 10 without changing its expiry.

## Backend configuration

Set these environment variables on the API service (Render):

- `PUBLIC_API_BASE_URL=https://skynetht-wifi-api.onrender.com`
- `MIKROTIK_HOTSPOT_WEBHOOK_SECRET`: a randomly generated secret with at least 32 characters. Keep it private.
- `MIKROTIK_REST_URL`: HTTPS URL for RouterOS REST, reachable only through a private VPN/tunnel.
- `MIKROTIK_API_USER` and `MIKROTIK_API_PASSWORD`: a dedicated RouterOS account with only the REST read/write permissions needed to inspect and remove HotSpot active sessions.

Do not expose RouterOS credentials or the webhook secret in frontend code, public support messages, or screenshots.

## Database migration order

Apply both migrations only after reviewing them and before deploying the API/frontend changes:

1. `20261203120000_wifi_ticket_device_limits.sql`
2. `20261203123000_wifi_ticket_device_registry.sql`

The device registry table has RLS enabled and denies direct `anon` and `authenticated` access. Only the service-role backend can use it. The registration RPC is executable only by `service_role`.

## RouterOS HotSpot profile hook

After the API environment variables are configured, an authenticated administrator can open **Admin → Tickets Wi-Fi → Configuration MikroTik** and copy the generated RouterOS script.

Paste that script into the `on-login` field of the HotSpot user profile used by Skynet voucher users. The script posts the voucher username, client MAC address and client IP to the backend over HTTPS. The backend responds with plain-text `ALLOW` or `DENY`. If the backend denies the device or cannot be reached, the script removes that just-created HotSpot active session (fail closed).

RouterOS documents the HotSpot profile `on-login` variables (`$user`, `$address`, and `$"mac-address"`) and active-session removal. See the official RouterOS HotSpot and REST API manuals.

## Device replacement

In Admin → Tickets Wi-Fi, an administrator can release a registered device. The API first disconnects that device's active HotSpot session through RouterOS REST, then frees its registered slot. If the router is not reachable/configured, the release is refused so an old device cannot keep using the voucher while a replacement is admitted.

Released MAC records are retained for audit/history. If the same device reconnects later, it can register again if a slot is available.

## Important deployment limitation

The repository currently creates voucher records in Supabase but does not yet provision corresponding HotSpot user accounts on the physical MikroTik. This feature supplies the persistent device registry, login callback, admin release control, and RouterOS profile hook. Before customers can use it in production, the physical router must be reachable over the private HTTPS connection, voucher accounts must be provisioned on RouterOS, the profile hook must be installed, and login/limit/release/expiry behavior must be tested with real devices. Do not advertise device limits as active until those checks pass.
