'use server'

import { revalidatePath }    from 'next/cache'
import { createAdminClient } from '@/lib/supabase/admin'
import { getCurrentProfile } from '@/lib/auth'
import { logAudit }          from '@/lib/audit'
import { leerExtracto, clasificar } from '@/lib/davibank'
import { ajustarAlExtracto, gemelosDelBot } from '@/lib/banco/conciliar'

async function requireAdmin() {
  const profile = await getCurrentProfile()
  if (!profile || profile.rol !== 'admin' || !profile.tenant_id) throw new Error('No autorizado')
  return profile
}

const norm = (s: string) => s.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/\s+/g, ' ').trim()
const clave = (fecha: string, tipo: string, monto: number) => `${fecha}|${tipo}|${Number(monto).toFixed(2)}`

export interface FilaPreview {
  fecha:         string
  tipo:          'entrada' | 'salida'
  monto:         number
  descripcion:   string     // texto original del banco
  detalle:       string     // identificación / factura / adicional
  concepto:      string
  clasificacion: string
  categoria_id:  string | null
  asociado:      string     // 'p:<proyecto>' | 'v:<orden>' | ''
  duplicado:     boolean
  revisar:       boolean
  gemelo_id:     string | null   // ya lo registró el bot de Telegram: al importar solo se ajusta fecha y monto
}

/** Lee el extracto, clasifica cada fila y marca las que ya estaban cargadas. No guarda nada. */
export async function previsualizarExtracto(filasCrudas: (string | number)[][]): Promise<{
  filas: FilaPreview[]; cuentaSugerida: string | null
}> {
  const profile = await requireAdmin()
  const admin   = createAdminClient()
  const tid     = profile.tenant_id!

  const extracto = leerExtracto(filasCrudas)
  if (extracto.length === 0) return { filas: [], cuentaSugerida: null }

  const fechas = extracto.map(f => f.fecha).sort()
  const [{ data: cats }, { data: cuentas }, { data: existentes }, { data: oes }, { data: proyectos }] = await Promise.all([
    admin.from('movimiento_categorias').select('id, nombre, clase').eq('tenant_id', tid).eq('activo', true),
    admin.from('cuentas').select('id, tipo').eq('tenant_id', tid).eq('activo', true).order('created_at'),
    admin.from('movimientos').select('fecha, tipo, monto').eq('tenant_id', tid)
      .gte('fecha', fechas[0]).lte('fecha', fechas[fechas.length - 1]),
    admin.from('ordenes_ejecucion').select('id, contacto_id, tipo_venta, created_at').eq('tenant_id', tid)
      .order('created_at', { ascending: false }),
    admin.from('proyectos').select('id, orden_ejecucion_id').eq('tenant_id', tid),
  ])

  // Duplicados: cuántas veces ya existe cada (fecha, tipo, monto)
  const yaCargado = new Map<string, number>()
  for (const m of existentes ?? []) {
    const k = clave(m.fecha, m.tipo, m.monto)
    yaCargado.set(k, (yaCargado.get(k) ?? 0) + 1)
  }

  // Clientes con orden, para asociar ventas por nombre
  const contactoIds = [...new Set((oes ?? []).map(o => o.contacto_id).filter(Boolean))]
  const { data: contactos } = contactoIds.length > 0
    ? await admin.from('contactos').select('id, nombre').in('id', contactoIds)
    : { data: [] }
  const proyPorOE = new Map((proyectos ?? []).filter(p => p.orden_ejecucion_id).map(p => [p.orden_ejecucion_id, p.id]))
  function asociarCliente(pista: string | null): string {
    if (!pista) return ''
    const p = norm(pista)
    const c = (contactos ?? []).find(c => norm(c.nombre) === p) ?? (contactos ?? []).find(c => p.includes(norm(c.nombre)))
    if (!c) return ''
    const oe = (oes ?? []).find(o => o.contacto_id === c.id)   // la más reciente
    if (!oe) return ''
    const proy = proyPorOE.get(oe.id)
    return oe.tipo_venta !== 'directa' && proy ? `p:${proy}` : `v:${oe.id}`
  }

  function categoria(nombre: string | null, clase: string) {
    if (!nombre) return null
    return (cats ?? []).find(c => c.nombre === nombre && c.clase === clase)
        ?? (cats ?? []).find(c => c.nombre === nombre) ?? null
  }

  const filas: FilaPreview[] = extracto.map(f => {
    const c     = clasificar(f)
    const tipo  = f.credito > 0 ? 'entrada' : 'salida'
    const monto = f.credito > 0 ? f.credito : f.debito
    const cat   = categoria(c.categoria, c.clasificacion)
    const k     = clave(f.fecha, tipo, monto)
    const cuenta = yaCargado.get(k) ?? 0
    if (cuenta > 0) yaCargado.set(k, cuenta - 1)

    return {
      fecha: f.fecha, tipo, monto,
      descripcion:   f.descripcion,
      detalle:       [f.identificacion, f.factura, f.adicional].filter(Boolean).join(' · '),
      concepto:      c.concepto,
      clasificacion: cat?.clase ?? c.clasificacion,
      categoria_id:  cat?.id ?? null,
      asociado:      c.clasificacion === 'ventas' ? asociarCliente(c.pistaCliente) : '',
      duplicado:     cuenta > 0,
      revisar:       c.revisar,
      gemelo_id:     null,
    }
  })
  const gemelos = await gemelosDelBot(tid, filas)
  filas.forEach((f, i) => { if (!f.duplicado) f.gemelo_id = gemelos[i] })

  const ahorros = extracto[0].tipoCuenta.toLowerCase().includes('ahorro')
  const cuentaSugerida = (cuentas ?? []).find(c => c.tipo === (ahorros ? 'ahorros' : 'corriente'))?.id
    ?? cuentas?.[0]?.id ?? null

  return { filas, cuentaSugerida }
}

/** Guarda las filas confirmadas. Vuelve a comprobar duplicados por si acaso. */
export async function importarExtracto(
  cuentaId: string,
  filas: Pick<FilaPreview, 'fecha' | 'tipo' | 'monto' | 'concepto' | 'clasificacion' | 'categoria_id' | 'asociado' | 'gemelo_id'>[],
): Promise<{ insertados: number; omitidos: number }> {
  const profile = await requireAdmin()
  const admin   = createAdminClient()
  const tid     = profile.tenant_id!

  const { data: cuenta } = await admin.from('cuentas').select('id').eq('id', cuentaId).eq('tenant_id', tid).maybeSingle()
  if (!cuenta) throw new Error('Cuenta no válida')
  if (filas.length === 0) return { insertados: 0, omitidos: 0 }

  const fechas = filas.map(f => f.fecha).sort()
  const { data: existentes } = await admin.from('movimientos').select('fecha, tipo, monto')
    .eq('tenant_id', tid).gte('fecha', fechas[0]).lte('fecha', fechas[fechas.length - 1])
  const yaCargado = new Map<string, number>()
  for (const m of existentes ?? []) {
    const k = clave(m.fecha, m.tipo, m.monto)
    yaCargado.set(k, (yaCargado.get(k) ?? 0) + 1)
  }

  const nuevas = []
  let omitidos = 0
  for (const f of filas) {
    // Un traspaso son dos movimientos (uno por cuenta): se registra con "Traspaso entre cuentas"
    if (f.clasificacion === 'traspaso') { omitidos++; continue }
    const k = clave(f.fecha, f.tipo, f.monto)
    const n = yaCargado.get(k) ?? 0
    if (n > 0) { yaCargado.set(k, n - 1); omitidos++; continue }
    if (f.gemelo_id) { await ajustarAlExtracto(tid, f.gemelo_id, f); omitidos++; continue }
    nuevas.push({
      tenant_id: tid, cuenta_id: cuentaId, fecha: f.fecha, tipo: f.tipo, monto: f.monto,
      concepto: f.concepto?.trim() || null, clasificacion: f.clasificacion,
      categoria_id: f.categoria_id || null,
      proyecto_id:        f.asociado.startsWith('p:') ? f.asociado.slice(2) : null,
      orden_ejecucion_id: f.asociado.startsWith('v:') ? f.asociado.slice(2) : null,
      recurrente: false, created_by: profile.id,
    })
  }

  if (nuevas.length > 0) {
    const { error } = await admin.from('movimientos').insert(nuevas)
    if (error) throw new Error(error.message)
  }

  await logAudit({
    tenantId: tid, userId: profile.id, userNombre: profile.nombre,
    accion: 'registrar_movimiento', entidad: 'movimiento',
    detalles: { importacion: 'extracto Davibank', insertados: nuevas.length, omitidos },
  })

  revalidatePath('/admin/finanzas/movimientos')
  revalidatePath('/admin/finanzas')
  revalidatePath('/admin/finanzas/flujo')
  revalidatePath('/admin/finanzas/analisis')
  return { insertados: nuevas.length, omitidos }
}
