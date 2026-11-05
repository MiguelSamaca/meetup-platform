-- 028: llaves para agentes externos (conector MCP en /api/mcp)
-- Cada llave abre UN tenant y actúa en nombre de un usuario admin de ese
-- tenant (para la bitácora). Solo se guarda el hash SHA-256: la llave en
-- claro se muestra una sola vez al generarla.

create table if not exists agente_tokens (
  id            uuid primary key default gen_random_uuid(),
  tenant_id     uuid not null references tenants(id) on delete cascade,
  profile_id    uuid not null references profiles(id) on delete cascade,
  nombre        text not null,
  token_hash    text not null unique,
  prefijo       text not null,              -- primeros caracteres, para reconocerla en la lista
  activo        boolean not null default true,
  created_at    timestamptz not null default now(),
  last_used_at  timestamptz,
  revocado_at   timestamptz
);

create index if not exists agente_tokens_tenant_idx on agente_tokens (tenant_id);

-- Solo el service role (servidor) la lee y escribe
alter table agente_tokens enable row level security;
