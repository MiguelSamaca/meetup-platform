-- ============================================================
-- MIGRACIÓN 027 — Fecha de venta
-- La venta cuenta en el mes en que entró la plata, no en el mes
-- en que se creó la orden. Por defecto es el día de creación;
-- si el cliente pagó antes, se adelanta a la fecha del primer
-- pago (entrada) asociado a la orden. Un disparador lo mantiene
-- al día con cada pago nuevo, venga de donde venga.
-- ============================================================

alter table public.ordenes_ejecucion add column if not exists fecha_venta date;

update public.ordenes_ejecucion
set fecha_venta = (created_at at time zone 'America/Bogota')::date
where fecha_venta is null;

alter table public.ordenes_ejecucion
  alter column fecha_venta set default ((now() at time zone 'America/Bogota')::date);

update public.ordenes_ejecucion oe
set fecha_venta = m.primer_pago
from (
  select orden_ejecucion_id, min(fecha) as primer_pago
  from public.movimientos
  where tipo = 'entrada' and orden_ejecucion_id is not null
  group by orden_ejecucion_id
) m
where m.orden_ejecucion_id = oe.id and m.primer_pago < oe.fecha_venta;

create or replace function public.ajustar_fecha_venta()
returns trigger language plpgsql as $$
begin
  if new.tipo = 'entrada' and new.orden_ejecucion_id is not null then
    update public.ordenes_ejecucion
    set fecha_venta = least(coalesce(fecha_venta, new.fecha), new.fecha)
    where id = new.orden_ejecucion_id;
  end if;
  return new;
end $$;

drop trigger if exists trg_ajustar_fecha_venta on public.movimientos;
create trigger trg_ajustar_fecha_venta
  after insert or update of fecha, tipo, orden_ejecucion_id on public.movimientos
  for each row execute function public.ajustar_fecha_venta();

create index if not exists idx_oe_fecha_venta on public.ordenes_ejecucion (tenant_id, fecha_venta);
