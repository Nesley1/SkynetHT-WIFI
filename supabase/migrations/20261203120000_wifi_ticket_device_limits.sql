-- Add per-plan device allowances and snapshot the allowance on each issued ticket.
-- This migration prepares the data model; router-side unique-device enforcement is a separate step.

alter table public.wifi_plans
  add column if not exists max_devices integer not null default 1;

alter table public.wifi_plans
  drop constraint if exists wifi_plans_max_devices_check;

alter table public.wifi_plans
  add constraint wifi_plans_max_devices_check
  check (max_devices between 1 and 10);

update public.wifi_plans
set max_devices = case
  when duration_seconds <= 3600 then 1
  when duration_seconds <= 86400 then 2
  when duration_seconds <= 604800 then 3
  when duration_seconds <= 1296000 then 4
  else 5
end;

alter table public.wifi_tickets
  add column if not exists max_devices integer;

alter table public.wifi_tickets
  drop constraint if exists wifi_tickets_max_devices_check;

alter table public.wifi_tickets
  add constraint wifi_tickets_max_devices_check
  check (max_devices between 1 and 10);

update public.wifi_tickets as ticket
set max_devices = plan.max_devices
from public.wifi_plans as plan
where ticket.plan_id = plan.id
  and ticket.max_devices is null;

alter table public.wifi_tickets
  alter column max_devices set not null;

create or replace function public.set_wifi_ticket_device_limit()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if new.max_devices is null then
    select plan.max_devices
      into new.max_devices
    from public.wifi_plans as plan
    where plan.id = new.plan_id;
  end if;

  if new.max_devices is null then
    raise exception 'WIFI_PLAN_DEVICE_LIMIT_REQUIRED';
  end if;

  return new;
end;
$$;

drop trigger if exists set_wifi_ticket_device_limit_before_insert on public.wifi_tickets;
create trigger set_wifi_ticket_device_limit_before_insert
before insert on public.wifi_tickets
for each row execute function public.set_wifi_ticket_device_limit();

comment on column public.wifi_plans.max_devices is
  'Maximum distinct devices allowed by this plan; enforced by the RouterOS HotSpot login callback when the profile hook is installed.';
comment on column public.wifi_tickets.max_devices is
  'Device allowance snapshot for this ticket; admins may change it without changing ticket expiry.';
