'use server'

import { revalidatePath } from 'next/cache'
import { redirect }       from 'next/navigation'
import { createAdminClient } from '@/lib/supabase/admin'
import { getCurrentProfile } from '@/lib/auth'
import { logAudit }          from '@/lib/audit'
import { crearOrdenDesdeCotizacion } from '@/lib/ordenes'

async function requireAdmin() {
  const profile = await getCurrentProfile()
  if (!profile || profile.rol !== 'admin' || !profile.tenant_id) {
    throw new Error('No autorizado')
  }
  return profile
}

/* ─────────────────────────────────────────────────────────────
   Crear OE desde cotización aprobada
───────────────────────────────────────────────────────────── */
export async function crearOrdenEjecucion(
  cotizacionId: string,
  contactoId: string,
  tipoVenta: 'proyecto' | 'directa' = 'proyecto',
) {
  const profile = await requireAdmin()

  const oe = await crearOrdenDesdeCotizacion(profile.tenant_id!, cotizacionId, tipoVenta)
  if (oe.yaExistia) redirect(`/admin/ordenes/${oe.id}`)
  const { consecutivo, items } = oe

  await logAudit({
    tenantId:   profile.tenant_id,
    userId:     profile.id,
    userNombre: profile.nombre,
    accion:     'crear_orden_ejecucion',
    entidad:    'orden_ejecucion',
    entidadId:  oe.id,
    detalles:   { consecutivo, cotizacion_id: cotizacionId, items },
  })

  revalidatePath(`/admin/contactos/${contactoId}`)
  revalidatePath('/admin/ordenes')
  redirect(`/admin/ordenes/${oe.id}`)
}

/* ─────────────────────────────────────────────────────────────
   Cambiar tipo de venta (proyecto ↔ venta directa)
───────────────────────────────────────────────────────────── */
export async function cambiarTipoVenta(oeId: string, tipo: 'proyecto' | 'directa') {
  const profile = await requireAdmin()
  const admin   = createAdminClient()

  await admin
    .from('ordenes_ejecucion')
    .update({ tipo_venta: tipo })
    .eq('id', oeId)
    .eq('tenant_id', profile.tenant_id!)

  revalidatePath(`/admin/ordenes/${oeId}`)
  revalidatePath('/admin/finanzas/movimientos')
}

/* ─────────────────────────────────────────────────────────────
   Actualizar datos de anticipo del cliente
───────────────────────────────────────────────────────────── */
export async function actualizarAnticipo(
  oeId: string,
  data: {
    anticipo_porcentaje?: number
    anticipo_monto?:      number
    anticipo_fecha?:      string | null
    anticipo_recibido?:   boolean
  }
) {
  const profile = await requireAdmin()
  const admin   = createAdminClient()

  await admin
    .from('ordenes_ejecucion')
    .update(data)
    .eq('id', oeId)
    .eq('tenant_id', profile.tenant_id!)

  // Registrar cobro cuando se marca/desmarca el anticipo como recibido
  if (data.anticipo_recibido !== undefined) {
    await logAudit({
      tenantId:   profile.tenant_id,
      userId:     profile.id,
      userNombre: profile.nombre,
      accion:     'registrar_cobro',
      entidad:    'orden_ejecucion',
      entidadId:  oeId,
      detalles:   { tipo: 'anticipo', recibido: data.anticipo_recibido },
    })
  }

  revalidatePath(`/admin/ordenes/${oeId}`)
  revalidatePath('/admin/finanzas/cobrar')
  revalidatePath('/admin/finanzas')
}

/* ─────────────────────────────────────────────────────────────
   Actualizar saldo del cliente
───────────────────────────────────────────────────────────── */
export async function actualizarSaldo(
  oeId: string,
  data: { saldo_fecha?: string | null; saldo_recibido?: boolean }
) {
  const profile = await requireAdmin()
  const admin   = createAdminClient()

  await admin
    .from('ordenes_ejecucion')
    .update(data)
    .eq('id', oeId)
    .eq('tenant_id', profile.tenant_id!)

  // Registrar cobro cuando se marca/desmarca el saldo como recibido
  if (data.saldo_recibido !== undefined) {
    await logAudit({
      tenantId:   profile.tenant_id,
      userId:     profile.id,
      userNombre: profile.nombre,
      accion:     'registrar_cobro',
      entidad:    'orden_ejecucion',
      entidadId:  oeId,
      detalles:   { tipo: 'saldo', recibido: data.saldo_recibido },
    })
  }

  revalidatePath(`/admin/ordenes/${oeId}`)
  revalidatePath('/admin/finanzas/cobrar')
  revalidatePath('/admin/finanzas')
}

/* ─────────────────────────────────────────────────────────────
   Actualizar estado de un ítem (pendiente / pedido / recibido)
───────────────────────────────────────────────────────────── */
export async function actualizarItemEstado(
  oeId:   string,
  itemId: string,
  estado: 'pendiente' | 'pedido' | 'en_bodega',
  eta?:   string | null
) {
  const profile = await requireAdmin()
  const admin   = createAdminClient()

  await admin
    .from('oe_items')
    .update({ estado, ...(eta !== undefined ? { eta: eta || null } : {}) })
    .eq('id', itemId)
    .eq('orden_ejecucion_id', oeId)

  revalidatePath(`/admin/ordenes/${oeId}`)
}

/* ─────────────────────────────────────────────────────────────
   Marcar/desmarcar anticipo del proveedor (por grupo)
───────────────────────────────────────────────────────────── */
export async function actualizarAnticipoProv(
  oeId:      string,
  proveedor: string | null,
  pagado:    boolean
) {
  const profile = await requireAdmin()
  const admin   = createAdminClient()

  let query = admin
    .from('oe_items')
    .update({ anticipo_proveedor_pagado: pagado })
    .eq('orden_ejecucion_id', oeId)

  if (proveedor === null) {
    query = (query as any).is('proveedor', null)
  } else {
    query = (query as any).eq('proveedor', proveedor)
  }

  await query

  await logAudit({
    tenantId:   profile.tenant_id,
    userId:     profile.id,
    userNombre: profile.nombre,
    accion:     'registrar_pago_proveedor',
    entidad:    'orden_ejecucion',
    entidadId:  oeId,
    detalles:   { proveedor: proveedor ?? 'sin proveedor', pagado },
  })

  revalidatePath(`/admin/ordenes/${oeId}`)
  revalidatePath('/admin/finanzas/pagar')
  revalidatePath('/admin/finanzas')
}

/* ─────────────────────────────────────────────────────────────
   Actualizar fechas de un ítem (solicitud y entrega)
───────────────────────────────────────────────────────────── */
export async function actualizarItemFechas(
  oeId:            string,
  itemId:          string,
  fecha_solicitud: string | null,
  fecha_entrega:   string | null
) {
  const profile = await requireAdmin()
  const admin   = createAdminClient()

  await admin
    .from('oe_items')
    .update({
      fecha_solicitud: fecha_solicitud || null,
      fecha_entrega:   fecha_entrega   || null,
    })
    .eq('id', itemId)
    .eq('orden_ejecucion_id', oeId)

  revalidatePath(`/admin/ordenes/${oeId}`)
}

/* ─────────────────────────────────────────────────────────────
   Reordenar ítems (guardar nueva secuencia de orden)
───────────────────────────────────────────────────────────── */
export async function reordenarItems(oeId: string, orderedIds: string[]) {
  const profile = await requireAdmin()
  const admin   = createAdminClient()

  await Promise.all(
    orderedIds.map((id, idx) =>
      admin
        .from('oe_items')
        .update({ orden: idx })
        .eq('id', id)
        .eq('orden_ejecucion_id', oeId)
    )
  )

  revalidatePath(`/admin/ordenes/${oeId}`)
}

/* ─────────────────────────────────────────────────────────────
   Actualizar montos financieros por proveedor
───────────────────────────────────────────────────────────── */
export async function actualizarProveedorMontos(
  oeId:          string,
  proveedor:     string,
  monto_orden:   number,
  anticipo_monto: number
) {
  const profile = await requireAdmin()
  const admin   = createAdminClient()

  await admin
    .from('oe_proveedores')
    .upsert(
      { orden_ejecucion_id: oeId, proveedor, monto_orden, anticipo_monto },
      { onConflict: 'orden_ejecucion_id,proveedor' }
    )

  revalidatePath(`/admin/ordenes/${oeId}`)
}

/* ─────────────────────────────────────────────────────────────
   Completar / reabrir orden
───────────────────────────────────────────────────────────── */
export async function completarOrden(oeId: string) {
  const profile = await requireAdmin()
  const admin   = createAdminClient()

  await admin
    .from('ordenes_ejecucion')
    .update({ estado: 'completada', completed_at: new Date().toISOString() })
    .eq('id', oeId)
    .eq('tenant_id', profile.tenant_id!)

  await logAudit({
    tenantId:   profile.tenant_id,
    userId:     profile.id,
    userNombre: profile.nombre,
    accion:     'completar_orden_ejecucion',
    entidad:    'orden_ejecucion',
    entidadId:  oeId,
    detalles:   {},
  })

  revalidatePath(`/admin/ordenes/${oeId}`)
  revalidatePath('/admin/ordenes')
}

export async function reabrirOrden(oeId: string) {
  const profile = await requireAdmin()
  const admin   = createAdminClient()

  await admin
    .from('ordenes_ejecucion')
    .update({ estado: 'activa', completed_at: null })
    .eq('id', oeId)
    .eq('tenant_id', profile.tenant_id!)

  revalidatePath(`/admin/ordenes/${oeId}`)
  revalidatePath('/admin/ordenes')
}
