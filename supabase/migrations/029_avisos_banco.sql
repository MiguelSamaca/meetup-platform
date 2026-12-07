-- ============================================================
-- MIGRACIÓN 029 — Avisos del banco por correo + Telegram
-- El cron lee los correos de Davibank, guarda cada aviso aquí y
-- pregunta por Telegram a qué categoría va. banco_reglas aprende
-- la respuesta por comercio.
-- ============================================================

create table if not exists public.banco_avisos (
  id             uuid primary key default gen_random_uuid(),
  seq            bigint generated always as identity unique,   -- número corto para los botones
  tenant_id      uuid not null references public.tenants(id) on delete cascade,
  gmail_id       text not null unique,
  recibido_at    timestamptz not null,
  fuente         text,                    -- tarjeta | banca_online | scotiaconnect
  texto          text,
  -- nuevo · preguntado · registrando · registrado (lo creó el bot) · ya_estaba · descartado
  -- duplicado (el banco mandó dos correos) · ignorado (sin plata) · sin_plantilla
  estado         text not null default 'nuevo',
  clase_aviso    text,                    -- compra | pse | pago | traspaso
  comercio       text,
  monto          numeric(16,2),
  fecha          date,
  cuenta_id      uuid references public.cuentas(id) on delete set null,
  categoria_id   uuid references public.movimiento_categorias(id) on delete set null,
  movimiento_id  uuid references public.movimientos(id) on delete set null,
  tg_message_id  bigint,
  created_at     timestamptz not null default now()
);
create index if not exists banco_avisos_tenant_idx on public.banco_avisos (tenant_id, estado, fecha);

create table if not exists public.banco_reglas (
  tenant_id     uuid not null references public.tenants(id) on delete cascade,
  clave         text not null,            -- comercio normalizado
  categoria_id  uuid not null references public.movimiento_categorias(id) on delete cascade,
  cuenta_id     uuid references public.cuentas(id) on delete set null,
  concepto      text,
  aciertos      int  not null default 1,
  updated_at    timestamptz not null default now(),
  primary key (tenant_id, clave)
);

-- Solo el servidor (service role) lee y escribe
alter table public.banco_avisos enable row level security;
alter table public.banco_reglas enable row level security;
