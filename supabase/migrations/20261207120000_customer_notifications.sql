create table if not exists public.customer_notifications (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  title text not null check (char_length(title) between 1 and 160),
  message text not null check (char_length(message) between 1 and 2000),
  kind text not null check (kind in ('discount', 'announcement')),
  read_at timestamptz,
  created_at timestamptz not null default now()
);

create index if not exists customer_notifications_user_created_idx
  on public.customer_notifications (user_id, created_at desc);

alter table public.customer_notifications enable row level security;
revoke all on table public.customer_notifications from anon, authenticated;
grant all on table public.customer_notifications to service_role;
