-- Persist distinct client devices per Wi-Fi ticket and enforce the allowance on HotSpot login.
create table if not exists public.wifi_ticket_devices (
  id uuid primary key default gen_random_uuid(),
  ticket_id uuid not null references public.wifi_tickets(id) on delete cascade,
  mac_address text not null,
  first_seen_at timestamptz not null default now(),
  last_seen_at timestamptz not null default now(),
  last_ip inet,
  is_active boolean not null default true,
  released_at timestamptz,
  created_at timestamptz not null default now(),
  constraint wifi_ticket_devices_mac_format check (mac_address ~ '^([0-9A-F]{2}:){5}[0-9A-F]{2}$'),
  constraint wifi_ticket_devices_ticket_mac_unique unique (ticket_id, mac_address)
);

create index if not exists wifi_ticket_devices_ticket_active_idx
  on public.wifi_ticket_devices(ticket_id, is_active);

alter table public.wifi_ticket_devices enable row level security;
revoke all on public.wifi_ticket_devices from anon, authenticated;
grant all on public.wifi_ticket_devices to service_role;

create or replace function public.register_wifi_ticket_device(
  p_router_username text,
  p_mac_address text,
  p_client_ip inet
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_ticket record;
  v_existing public.wifi_ticket_devices%rowtype;
  v_active_count integer;
begin
  if p_router_username is null or p_router_username !~ '^Sky-[A-Za-z0-9-]{6,80}$'
     or p_mac_address is null or p_mac_address !~ '^([0-9A-F]{2}:){5}[0-9A-F]{2}$'
     or p_client_ip is null then
    return jsonb_build_object('allowed', false, 'reason', 'INVALID_DEVICE_IDENTITY');
  end if;

  select t.id, t.status, t.max_devices, t.activated_at, t.expires_at,
         t.issued_at, p.duration_seconds, p.starts_on_first_login
    into v_ticket
  from public.wifi_tickets as t
  join public.wifi_plans as p on p.id = t.plan_id
  where t.router_username = p_router_username
  for update of t;

  if not found then
    return jsonb_build_object('allowed', false, 'reason', 'TICKET_NOT_FOUND');
  end if;

  if v_ticket.status in ('blocked', 'revoked', 'expired')
     or (v_ticket.expires_at is not null and v_ticket.expires_at <= now())
     or (v_ticket.expires_at is null and not v_ticket.starts_on_first_login
         and v_ticket.issued_at + make_interval(secs => v_ticket.duration_seconds) <= now()) then
    return jsonb_build_object('allowed', false, 'reason', 'TICKET_NOT_ACTIVE');
  end if;

  select * into v_existing
  from public.wifi_ticket_devices
  where ticket_id = v_ticket.id and mac_address = p_mac_address
  for update;

  select count(*)::integer into v_active_count
  from public.wifi_ticket_devices
  where ticket_id = v_ticket.id and is_active = true;

  if v_existing.id is not null and v_existing.is_active then
    update public.wifi_ticket_devices
      set last_seen_at = now(), last_ip = p_client_ip
      where id = v_existing.id;
  else
    if v_active_count >= v_ticket.max_devices then
      return jsonb_build_object(
        'allowed', false,
        'reason', 'DEVICE_LIMIT_REACHED',
        'max_devices', v_ticket.max_devices,
        'registered_devices', v_active_count
      );
    end if;

    insert into public.wifi_ticket_devices(ticket_id, mac_address, last_ip, is_active, released_at, last_seen_at)
    values (v_ticket.id, p_mac_address, p_client_ip, true, null, now())
    on conflict (ticket_id, mac_address) do update
      set is_active = true, released_at = null, last_ip = excluded.last_ip, last_seen_at = now();
  end if;

  update public.wifi_tickets
    set status = 'active',
        activated_at = coalesce(activated_at, now()),
        expires_at = coalesce(
          expires_at,
          case
            when v_ticket.starts_on_first_login then now() + make_interval(secs => v_ticket.duration_seconds)
            else v_ticket.issued_at + make_interval(secs => v_ticket.duration_seconds)
          end
        ),
        updated_at = now()
  where id = v_ticket.id;

  return jsonb_build_object(
    'allowed', true,
    'ticket_id', v_ticket.id,
    'max_devices', v_ticket.max_devices,
    'registered_devices', least(v_active_count + case when v_existing.id is null or not v_existing.is_active then 1 else 0 end, v_ticket.max_devices)
  );
end;
$$;

revoke all on function public.register_wifi_ticket_device(text, text, inet) from public, anon, authenticated;
grant execute on function public.register_wifi_ticket_device(text, text, inet) to service_role;

comment on table public.wifi_ticket_devices is
  'Persistent distinct device registrations for a Wi-Fi ticket; released records remain as history.';
comment on function public.register_wifi_ticket_device(text, text, inet) is
  'Called only by the backend after a signed MikroTik HotSpot on-login webhook; atomically enforces the ticket device allowance.';
