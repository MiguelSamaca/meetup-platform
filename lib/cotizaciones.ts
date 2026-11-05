/**
 * lib/cotizaciones.ts
 * Lógica de cotizaciones compartida entre las server actions del panel y el
 * conector para agentes (/api/mcp). No es 'use server': nada de aquí se
 * expone directo al navegador.
 */
import { createAdminClient } from '@/lib/supabase/admin'

export interface ItemInput {
  referencia:      string
  marca:           string
  proveedor:       string
  descripcion:     string
  cantidad:        number
  precio_unitario: number
  descuento:       number
  moneda_costo:    'COP' | 'USD'
  costo_unitario:  number
  trm:             number | null
  orden:           number
  foto_url:        string | null
}

/** Consecutivo COT-YYYYMM-NNN del tenant. */
export async function siguienteConsecutivo(tenantId: string) {
  const admin = createAdminClient()
  const { count } = await admin
    .from('cotizaciones')
    .select('*', { count: 'exact', head: true })
    .eq('tenant_id', tenantId)

  const now    = new Date()
  const yyyymm = `${now.getFullYear()}${String(now.getMonth() + 1).padStart(2, '0')}`
  return `COT-${yyyymm}-${String((count ?? 0) + 1).padStart(3, '0')}`
}

/** Ítems del formulario → filas de cotizacion_items. */
export function filasItems(cotizacionId: string, items: ItemInput[]) {
  return items.map((it, i) => ({
    cotizacion_id:   cotizacionId,
    referencia:      it.referencia || null,
    marca:           it.marca      || null,
    proveedor:       it.proveedor  || null,
    descripcion:     it.descripcion,
    cantidad:        it.cantidad,
    precio_unitario: it.precio_unitario,
    descuento:       it.descuento ?? 0,
    moneda_costo:    it.moneda_costo,
    costo_unitario:  it.costo_unitario,
    trm:             it.moneda_costo === 'USD' ? it.trm : null,
    orden:           it.orden ?? i,
    foto_url:        it.foto_url || null,
  }))
}

/**
 * Sincroniza los ítems de una cotización al catálogo de productos.
 * Solo inserta productos nuevos — nunca modifica los ya existentes.
 * Identifica duplicados por referencia (si existe) o por descripción.
 */
export async function sincronizarCatalogo(tenantId: string, items: ItemInput[]) {
  if (!items.length) return
  const admin = createAdminClient()

  // Separar ítems con y sin referencia
  const conRef   = items.filter(it => it.referencia?.trim())
  const sinRef   = items.filter(it => !it.referencia?.trim())

  // Buscar productos ya existentes para no duplicar
  const referencias   = conRef.map(it => it.referencia.trim())
  const descripciones = sinRef.map(it => it.descripcion.trim())

  const [{ data: existentesPorRef }, { data: existentesPorDesc }] = await Promise.all([
    referencias.length
      ? admin.from('productos').select('referencia').eq('tenant_id', tenantId).in('referencia', referencias)
      : Promise.resolve({ data: [] }),
    descripciones.length
      ? admin.from('productos').select('descripcion').eq('tenant_id', tenantId).in('descripcion', descripciones)
      : Promise.resolve({ data: [] }),
  ])

  const refsExistentes  = new Set((existentesPorRef  ?? []).map((p: any) => p.referencia))
  const descsExistentes = new Set((existentesPorDesc ?? []).map((p: any) => p.descripcion))

  // Filtrar solo los que no existen aún
  const nuevos = [
    ...conRef.filter(it => !refsExistentes.has(it.referencia.trim())),
    ...sinRef.filter(it => !descsExistentes.has(it.descripcion.trim())),
  ]

  if (!nuevos.length) return

  await admin.from('productos').insert(
    nuevos.map(it => ({
      tenant_id:   tenantId,
      referencia:  it.referencia?.trim() || null,
      marca:       it.marca?.trim()      || null,
      proveedor:   it.proveedor?.trim()  || null,
      descripcion: it.descripcion.trim(),
      foto_url:    it.foto_url || null,
      unidad:      'und',
      activo:      true,
    }))
  )
}
