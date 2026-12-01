/**
 * lib/ordenes.ts
 * Creación de órdenes de ejecución y proyectos, compartida entre las server
 * actions del panel y el conector para agentes (/api/mcp).
 */
import { createAdminClient } from '@/lib/supabase/admin'
import { ETAPAS_AV_CATALOGO } from '@/lib/constants'

/** Crea la OE de una cotización (o devuelve la que ya existe). */
export async function crearOrdenDesdeCotizacion(
  tenantId: string,
  cotizacionId: string,
  tipoVenta: 'proyecto' | 'directa',
): Promise<{ id: string; consecutivo: string; items: number; yaExistia: boolean }> {
  const admin = createAdminClient()

  // ¿Ya existe una OE para esta cotización?
  const { data: existing } = await admin
    .from('ordenes_ejecucion')
    .select('id, consecutivo')
    .eq('cotizacion_id', cotizacionId)
    .eq('tenant_id', tenantId)
    .maybeSingle()
  if (existing) return { ...existing, items: 0, yaExistia: true }

  // Verificar que la cotización pertenece al tenant
  const { data: cot } = await admin
    .from('cotizaciones')
    .select('id, contacto_id')
    .eq('id', cotizacionId)
    .eq('tenant_id', tenantId)
    .maybeSingle()
  if (!cot) throw new Error('Cotización no encontrada')

  // Leer ítems ordenados explícitamente — evita orden arbitrario de PostgREST
  const { data: cotItems } = await admin
    .from('cotizacion_items')
    .select('referencia, marca, proveedor, descripcion, cantidad, precio_unitario, descuento, costo_unitario, moneda_costo, trm, orden')
    .eq('cotizacion_id', cotizacionId)
    .order('orden', { ascending: true })

  const items = (cotItems ?? []) as Array<{
    referencia: string | null; marca: string | null; proveedor: string | null; descripcion: string
    cantidad: number; precio_unitario: number; descuento: number
    costo_unitario: number; moneda_costo: string; trm: number | null
    orden: number
  }>

  // Total neto de venta (con descuentos) — SIN IVA
  const totalCotizacion = Math.round(
    items.reduce((sum, it) => {
      const bruto = it.cantidad * it.precio_unitario
      return sum + bruto * (1 - (it.descuento ?? 0) / 100)
    }, 0)
  )
  // Total que el cliente realmente paga (CON IVA 19%)
  const totalConIva = Math.round(totalCotizacion * 1.19)

  // Consecutivo OE-YYYYMM-NNN
  const { count } = await admin
    .from('ordenes_ejecucion')
    .select('*', { count: 'exact', head: true })
    .eq('tenant_id', tenantId)

  const now         = new Date()
  const yyyymm      = `${now.getFullYear()}${String(now.getMonth() + 1).padStart(2, '0')}`
  const consecutivo = `OE-${yyyymm}-${String((count ?? 0) + 1).padStart(3, '0')}`

  const anticipo_porcentaje = 50
  const anticipo_monto      = Math.round(totalCotizacion * anticipo_porcentaje / 100)

  const { data: oe, error } = await admin
    .from('ordenes_ejecucion')
    .insert({
      tenant_id:           tenantId,
      cotizacion_id:       cotizacionId,
      contacto_id:         cot.contacto_id,
      consecutivo,
      estado:              'activa',
      tipo_venta:          tipoVenta,
      total_cotizacion:    totalCotizacion,
      total_con_iva:       totalConIva,
      anticipo_porcentaje,
      anticipo_monto,
    })
    .select('id')
    .single()

  if (error || !oe) throw new Error(error?.message ?? 'Error creando orden')

  if (items.length > 0) {
    await admin.from('oe_items').insert(
      items.map(it => ({
        orden_ejecucion_id: oe.id,
        proveedor:          it.proveedor  ?? null,
        marca:              it.marca      ?? null,
        referencia:         it.referencia ?? null,
        descripcion:        it.descripcion,
        cantidad:           it.cantidad,
        precio_unitario:    it.precio_unitario  ?? 0,
        descuento:          it.descuento        ?? 0,
        costo_unitario:     it.costo_unitario   ?? 0,
        moneda_costo:       it.moneda_costo     ?? 'COP',
        trm:                it.trm              ?? null,
        estado:             'pendiente',
        orden:              it.orden ?? 0,
      }))
    )
  }

  // Auto-crear registros de oe_proveedores con la suma de costos
  const provCostMap = new Map<string, number>()
  for (const it of items) {
    if (!it.proveedor) continue
    const costoCOP = it.moneda_costo === 'USD'
      ? it.costo_unitario * (it.trm ?? 1)
      : it.costo_unitario
    provCostMap.set(
      it.proveedor,
      (provCostMap.get(it.proveedor) ?? 0) + it.cantidad * costoCOP
    )
  }
  if (provCostMap.size > 0) {
    await admin.from('oe_proveedores').insert(
      Array.from(provCostMap.entries()).map(([proveedor, monto_orden]) => ({
        orden_ejecucion_id: oe.id,
        proveedor,
        monto_orden:   Math.round(monto_orden),
        anticipo_monto: 0,
      }))
    )
  }

  return { id: oe.id, consecutivo, items: items.length, yaExistia: false }
}

/** Crea el proyecto (con sus 10 etapas AV) de una OE, o devuelve el que ya existe. */
export async function crearProyectoDesdeOrden(
  tenantId: string,
  oeId: string,
): Promise<{ id: string; nombre: string; yaExistia: boolean }> {
  const supabase = createAdminClient()

  // ¿Ya existe un proyecto para esta OE?
  const { data: existing } = await supabase
    .from('proyectos')
    .select('id, nombre')
    .eq('orden_ejecucion_id', oeId)
    .maybeSingle()
  if (existing) return { ...existing, yaExistia: true }

  // Leer OE
  const { data: oe } = await supabase
    .from('ordenes_ejecucion')
    .select('id, consecutivo, contacto_id')
    .eq('id', oeId)
    .eq('tenant_id', tenantId)
    .single()

  if (!oe) throw new Error('Orden no encontrada')

  // Leer contacto para obtener nombre y empresa
  const { data: contacto } = await supabase
    .from('contactos')
    .select('nombre, empresa_id')
    .eq('id', oe.contacto_id)
    .maybeSingle()

  const nombre      = contacto?.nombre ?? oe.consecutivo
  const empresa_id  = (contacto as any)?.empresa_id ?? null
  const hoy         = new Date().toISOString().split('T')[0]

  const { data: proyecto, error } = await supabase
    .from('proyectos')
    .insert({
      tenant_id:          tenantId,
      orden_ejecucion_id: oeId,
      contacto_id:        oe.contacto_id,
      empresa_id,
      nombre,
      estado:             'activo',
      fecha_inicio:       hoy,
    })
    .select('id')
    .single()

  if (error || !proyecto) throw new Error(error?.message ?? 'Error creando proyecto')

  // Auto-crear las 10 etapas AV
  // Etapa 4 "Compra y logística" ya completada (la OE lo cubrió)
  await supabase.from('etapas').insert(
    ETAPAS_AV_CATALOGO.map(e => ({
      proyecto_id:                  proyecto.id,
      nombre:                       e.nombre,
      orden:                        e.orden,
      requiere_aprobacion_cliente:  e.requiere_aprobacion_cliente,
      estado:                       e.orden === 4 ? 'completado' : 'pendiente',
    }))
  )

  return { id: proyecto.id, nombre, yaExistia: false }
}
