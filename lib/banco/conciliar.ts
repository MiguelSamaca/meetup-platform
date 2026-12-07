/**
 * lib/banco/conciliar.ts
 * Cruza el extracto con lo que el bot ya registró desde el correo. El banco
 * puede asentar una compra días después y con centavos que el correo no trae,
 * así que no basta con comparar fecha y monto exactos.
 */
import { createAdminClient } from '@/lib/supabase/admin'
import { ORIGEN } from '@/lib/banco/flujo'

const DIAS = 5

interface Fila { cuenta_id?: string | null; fecha: string; tipo: string; monto: number }

const dias = (a: string, b: string) => Math.abs(Date.parse(a) - Date.parse(b)) / 86400000
const exacta = (f: Fila, m: Fila) => f.fecha === m.fecha && f.tipo === m.tipo && Number(f.monto).toFixed(2) === Number(m.monto).toFixed(2)

/**
 * Para cada fila del extracto COMPLETO: id del movimiento del bot que le
 * corresponde con otra fecha o centavos, o null. Los que coinciden exacto no
 * se devuelven: esos los detecta la revisión normal de duplicados.
 */
export async function gemelosDelBot(tenantId: string, filas: Fila[]): Promise<(string | null)[]> {
  if (!filas.length) return []
  const fechas = filas.map(f => f.fecha).sort()
  const mover = (f: string, d: number) => new Date(Date.parse(f) + d * 86400000).toISOString().slice(0, 10)
  const { data } = await createAdminClient().from('movimientos').select('id, cuenta_id, fecha, tipo, monto')
    .eq('tenant_id', tenantId).eq('origen', ORIGEN).neq('clasificacion', 'traspaso')
    .gte('fecha', mover(fechas[0], -DIAS)).lte('fecha', mover(fechas[fechas.length - 1], DIAS))
  const libres = new Map((data ?? []).map(m => [m.id as string, m]))
  const misma = (f: Fila, c: string | null) => !f.cuenta_id || f.cuenta_id === c

  // Primero se apartan las coincidencias exactas, para no robarle el par a otra fila
  const resuelta = filas.map(f => {
    const m = [...libres.values()].find(m => misma(f, m.cuenta_id) && exacta(f, m))
    if (m) libres.delete(m.id)
    return !!m
  })
  return filas.map((f, i) => {
    if (resuelta[i]) return null
    const m = [...libres.values()]
      .filter(m => misma(f, m.cuenta_id) && m.tipo === f.tipo && Math.abs(Number(m.monto) - f.monto) < 1 && dias(m.fecha, f.fecha) <= DIAS)
      .sort((x, y) => dias(x.fecha, f.fecha) - dias(y.fecha, f.fecha))[0]
    if (!m) return null
    libres.delete(m.id)
    return m.id as string
  })
}

/** Deja el movimiento del bot con la fecha y el monto del extracto; conserva su categoría y concepto. */
export async function ajustarAlExtracto(tenantId: string, id: string, f: { fecha: string; monto: number }) {
  const { error } = await createAdminClient().from('movimientos').update({ fecha: f.fecha, monto: f.monto })
    .eq('id', id).eq('tenant_id', tenantId).eq('origen', ORIGEN)
  if (error) throw new Error(error.message)
}
