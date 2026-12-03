/**
 * lib/ventas.ts
 * Qué cuenta como venta de un mes.
 *
 * Una venta está CERRADA cuando el cliente terminó de pagar la orden: la
 * fecha de cierre es el día del pago con el que lo cobrado llega al total
 * con IVA. Si la orden se marcó como completada sin llegar al total, cierra
 * el día en que se completó. Mientras no cierre, lo que el cliente pague son
 * ANTICIPOS: plata que entra (y se usa para comprar a proveedores), pero no
 * es venta ni lleva costo en el análisis del mes.
 *
 * Los pagos de una orden son las entradas ligadas a ella, o a su proyecto.
 */
import { createAdminClient } from '@/lib/supabase/admin'

/** Tolerancia por redondeos del banco: con el 99 % cobrado la venta se da por cerrada. */
const COBRADO_MINIMO = 0.99

export interface OrdenVenta {
  id:               string
  consecutivo:      string
  total_cotizacion: number
  total_con_iva:    number
  tipo_venta:       string | null
  contacto_id:      string | null
  estado:           string | null
  fecha_cierre:     string | null   // YYYY-MM-DD; null = todavía abierta
  cobrado:          number          // total de pagos del cliente a la fecha
}

export interface PagoCliente {
  orden_id: string
  fecha:    string
  monto:    number
  concepto: string | null
}

const diaBogota = (iso: string) =>
  new Date(iso).toLocaleDateString('en-CA', { timeZone: 'America/Bogota' })

/** Todas las órdenes del tenant con su fecha de cierre y los pagos de sus clientes. */
export async function ordenesConCierre(tenantId: string): Promise<{ ordenes: OrdenVenta[]; pagos: PagoCliente[] }> {
  const admin = createAdminClient()
  const { data: oes } = await admin
    .from('ordenes_ejecucion')
    .select('id, consecutivo, total_cotizacion, total_con_iva, tipo_venta, contacto_id, estado, completed_at')
    .eq('tenant_id', tenantId)
  const ordenes = oes ?? []
  if (ordenes.length === 0) return { ordenes: [], pagos: [] }

  const ids = ordenes.map(o => o.id)
  const { data: proys } = await admin
    .from('proyectos').select('id, orden_ejecucion_id').in('orden_ejecucion_id', ids)
  const ordenDeProyecto = new Map((proys ?? []).map(p => [p.id, p.orden_ejecucion_id as string]))

  const [{ data: porOrden }, { data: porProyecto }] = await Promise.all([
    admin.from('movimientos').select('orden_ejecucion_id, fecha, monto, concepto')
      .eq('tenant_id', tenantId).eq('tipo', 'entrada').in('orden_ejecucion_id', ids),
    ordenDeProyecto.size > 0
      ? admin.from('movimientos').select('proyecto_id, fecha, monto, concepto')
          .eq('tenant_id', tenantId).eq('tipo', 'entrada').in('proyecto_id', [...ordenDeProyecto.keys()])
      : Promise.resolve({ data: [] as { proyecto_id: string; fecha: string; monto: number; concepto: string | null }[] }),
  ])

  const pagos: PagoCliente[] = [
    ...(porOrden ?? []).map(m => ({ orden_id: m.orden_ejecucion_id as string, fecha: m.fecha, monto: Number(m.monto), concepto: m.concepto })),
    ...(porProyecto ?? []).map(m => ({ orden_id: ordenDeProyecto.get(m.proyecto_id)!, fecha: m.fecha, monto: Number(m.monto), concepto: m.concepto })),
  ].sort((a, b) => a.fecha.localeCompare(b.fecha))

  const pagosDe = new Map<string, PagoCliente[]>()
  for (const p of pagos) pagosDe.set(p.orden_id, [...(pagosDe.get(p.orden_id) ?? []), p])

  return {
    pagos,
    ordenes: ordenes.map(o => {
      const total = Number(o.total_con_iva ?? Math.round(Number(o.total_cotizacion ?? 0) * 1.19))
      let acumulado = 0, fecha_cierre: string | null = null
      for (const p of pagosDe.get(o.id) ?? []) {
        acumulado += p.monto
        if (!fecha_cierre && acumulado >= total * COBRADO_MINIMO) fecha_cierre = p.fecha
      }
      if (!fecha_cierre && o.estado === 'completada' && o.completed_at) fecha_cierre = diaBogota(o.completed_at)
      return {
        id: o.id, consecutivo: o.consecutivo, total_cotizacion: Number(o.total_cotizacion ?? 0), total_con_iva: total,
        tipo_venta: o.tipo_venta, contacto_id: o.contacto_id, estado: o.estado, fecha_cierre, cobrado: acumulado,
      }
    }),
  }
}
