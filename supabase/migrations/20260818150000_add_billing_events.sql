-- Idempotent server-side billing webhook storage.

alter table public.user_memberships
  add column if not exists billing_provider text,
  add column if not exists billing_entitlement_id text,
  add column if not exists provider_product_id text,
  add column if not exists last_billing_event_id text,
  add column if not exists billing_updated_at timestamptz;

create table if not exists public.billing_events (
  event_id text primary key,
  provider text not null,
  event_type text not null,
  app_user_id uuid,
  payload jsonb not null,
  received_at timestamptz not null default now()
);

alter table public.billing_events enable row level security;
revoke all on public.billing_events from public;
revoke all on public.billing_events from authenticated;
grant all on public.billing_events to service_role;
