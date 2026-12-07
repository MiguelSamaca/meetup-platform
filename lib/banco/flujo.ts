/**
 * lib/banco/flujo.ts
 * Aviso del banco → pregunta por Telegram → movimiento en AV CORE.
 * Lo usan el cron (/api/cron/davibank) y el webhook del bot (/api/telegram/finanzas).
 */
import { revalidatePath } from 'next/cache'
import { createAdminClient } from '@/lib/supabase/admin'
import { logAudit } from '@/lib/audit'
import { fmt } from '@/lib/format'
import { claveRegla, sugerencia } from '@/lib/banco/avisos'
import { config, decir, dePares, teclado, tg, type Boton } from '@/lib/banco/telegram'

/** Veces que hay que confirmar lo mismo para que un comercio se registre solo. */
const ACIERTOS_AUTO = 2
/** Solo los gastos se registran solos: un pago de venta o proyecto siempre pregunta la orden. */
const CLASES_GASTO = ['operacional', 'administrativo', 'financiero']
const CLASES: [string, string][] = [
  ['operacional', 'Operacional'], ['administrativo', 'Administrativo'], ['financiero', 'Financiero'],
  ['ventas', 'Ventas'], ['proyecto', 'Proyecto'], ['otro', 'Otro'],
]
export const ORIGEN = 'davibank_correo'

export interface AvisoFila {
  id: string; seq: number; tenant_id: string; estado: string; clase_aviso: string; comercio: string
  monto: number; fecha: string; recibido_at: string; cuenta_id: string | null
  categoria_id: string | null; movimiento_id: string | null; tg_message_id: number | null
}
interface Cat    { id: string; nombre: string; clase: string }
interface Cuenta { id: string; nombre: string; tipo: string }
interface Regla  { categoria_id: string; cuenta_id: string | null; concepto: string | null; aciertos: number }

const db = () => createAdminClient()

const categorias = async (t: string) =>
  ((await db().from('movimiento_categorias').select('id, nombre, clase').eq('tenant_id', t).eq('activo', true).order('nombre')).data ?? []) as Cat[]
export const cuentasDe = async (t: string) =>
  ((await db().from('cuentas').select('id, nombre, tipo').eq('tenant_id', t).eq('activo', true).order('created_at')).data ?? []) as Cuenta[]

const clave = (a: AvisoFila) => claveRegla({ clase: a.clase_aviso, comercio: a.comercio })

async function reglaDe(a: AvisoFila): Promise<Regla | null> {
  const k = clave(a)
  if (!k) return null
  const { data } = await db().from('banco_reglas').select('categoria_id, cuenta_id, concepto, aciertos')
    .eq('tenant_id', a.tenant_id).eq('clave', k).maybeSingle()
  return data
}

/** Categoría y concepto propuestos: lo aprendido manda sobre lo que ya sabíamos. */
async function propuesta(a: AvisoFila, cats: Cat[]): Promise<{ cat: Cat; concepto: string; regla: Regla | null } | null> {
  const regla = await reglaDe(a)
  const s = sugerencia(a.comercio)
  const cat = cats.find(c => c.id === regla?.categoria_id)
    ?? cats.find(c => c.clase === s?.clase && c.nombre === s?.categoria)
  return cat ? { cat, concepto: regla?.concepto ?? s?.concepto ?? a.comercio, regla } : null
}

/** Cuenta de la que salió: lo que diga el aviso, lo aprendido, o la corriente. */
export async function cuentaInicial(tenantId: string, tipoAviso: string | null, comercio: string, clase: string) {
  const cuentas = await cuentasDe(tenantId)
  const k = claveRegla({ clase, comercio })
  if (!tipoAviso && k) {
    const { data } = await db().from('banco_reglas').select('cuenta_id').eq('tenant_id', tenantId).eq('clave', k).maybeSingle()
    if (data?.cuenta_id) return data.cuenta_id as string
  }
  const tipo = tipoAviso ?? sugerencia(comercio)?.cuenta ?? 'corriente'
  return cuentas.find(c => c.tipo === tipo)?.id ?? cuentas[0]?.id ?? null
}

/* ── Tarjeta del aviso ───────────────────────────────────── */

const CLASE_AVISO: Record<string, string> = { compra: '💳 Compra con tarjeta', pse: '🏦 Pago PSE', pago: '🏦 Pago', traspaso: '↔ Traspaso' }

async function textoAviso(a: AvisoFila, pie: string) {
  const cuenta = (await cuentasDe(a.tenant_id)).find(c => c.id === a.cuenta_id)?.nombre ?? 'sin cuenta'
  const cuando = new Date(a.recibido_at).toLocaleString('es-CO', {
    timeZone: 'America/Bogota', day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit',
  })
  return `${CLASE_AVISO[a.clase_aviso] ?? a.clase_aviso}\n$${fmt(Math.round(Number(a.monto)))}  ${a.comercio}\n${cuando} · ${cuenta}\n\n${pie}`
}

async function mostrar(a: AvisoFila, pie: string, botones: Boton[][]) {
  const chat_id = config().chatId
  const text = await textoAviso(a, pie)
  const reply_markup = teclado(botones)
  if (a.tg_message_id) return tg('editMessageText', { chat_id, message_id: a.tg_message_id, text, reply_markup })
  const r = await tg('sendMessage', { chat_id, text, reply_markup })
  if (r.ok) {
    a.tg_message_id = r.result.message_id
    await db().from('banco_avisos').update({ tg_message_id: a.tg_message_id }).eq('id', a.id)
  }
  return r
}

async function botonesInicio(a: AvisoFila): Promise<Boton[][]> {
  const filas: Boton[][] = []
  if (a.clase_aviso !== 'traspaso') {
    const p = await propuesta(a, await categorias(a.tenant_id))
    if (p) filas.push([[`⭐ ${p.cat.nombre} · ${p.concepto}`.slice(0, 60), `c:${a.seq}:${p.cat.id}`]])
    filas.push(...dePares(CLASES.map(([v, l]): Boton => [l, `n:${a.seq}:${v}`]), 3))
  }
  filas.push([['↔ Traspaso a mi otra cuenta', `t:${a.seq}`], ['🔁 Salió de otra cuenta', `u:${a.seq}`]])
  filas.push([['✍️ Ya lo registré', `y:${a.seq}`], ['🙈 Ignorar', `x:${a.seq}`]])
  return filas
}

const botonCambiar = (a: AvisoFila): Boton[][] => [[['✏️ Cambiar', `k:${a.seq}`]]]
const preguntar = async (a: AvisoFila) => mostrar(a, '¿A qué categoría va?', await botonesInicio(a))

/* ── Registrar ───────────────────────────────────────────── */

/** Aparta el aviso para registrarlo una sola vez, aunque toquen el botón dos veces. */
async function apartar(a: AvisoFila): Promise<boolean> {
  const { data } = await db().from('banco_avisos').update({ estado: 'registrando' })
    .eq('id', a.id).in('estado', ['nuevo', 'preguntado']).select('id')
  return !!data?.length
}
const soltar = (a: AvisoFila) => db().from('banco_avisos').update({ estado: 'preguntado' }).eq('id', a.id)

async function terminar(a: AvisoFila, movimientoId: string, detalles: Record<string, unknown>) {
  await db().from('banco_avisos').update({ estado: 'registrado', movimiento_id: movimientoId }).eq('id', a.id)
  a.estado = 'registrado'; a.movimiento_id = movimientoId
  await logAudit({
    tenantId: a.tenant_id, userNombre: 'Bot de Telegram (Davibank)', accion: 'registrar_movimiento',
    entidad: 'movimiento', entidadId: movimientoId, detalles: { ...detalles, monto: a.monto, via: ORIGEN },
  })
  for (const p of ['/movimientos', '', '/flujo', '/analisis']) revalidatePath(`/admin/finanzas${p}`)
}

async function registrar(a: AvisoFila, cat: Cat, orden: { id: string; consecutivo: string; proyectoId: string | null } | null, auto = false) {
  if (!await apartar(a)) return 'Ya estaba registrado'
  const regla = await reglaDe(a)
  const s = sugerencia(a.comercio)
  // El concepto conocido solo sirve si la categoría es la misma que se conocía
  const concepto = regla?.categoria_id === cat.id && regla.concepto ? regla.concepto
    : s?.categoria === cat.nombre ? s.concepto : a.comercio
  const { data: mov, error } = await db().from('movimientos').insert({
    tenant_id: a.tenant_id, cuenta_id: a.cuenta_id, fecha: a.fecha, tipo: 'salida', monto: a.monto, concepto,
    clasificacion: cat.clase, categoria_id: cat.id, recurrente: false, origen: ORIGEN, origen_ref: a.id,
    proyecto_id: orden?.proyectoId ?? null, orden_ejecucion_id: orden && !orden.proyectoId ? orden.id : null,
  }).select('id').single()
  if (error) { await soltar(a); throw new Error(error.message) }
  await terminar(a, mov.id, { concepto, categoria: cat.nombre })

  const k = clave(a)
  if (k) {
    await db().from('banco_reglas').upsert({
      tenant_id: a.tenant_id, clave: k, categoria_id: cat.id, cuenta_id: a.cuenta_id, concepto,
      aciertos: regla?.categoria_id === cat.id ? regla.aciertos + 1 : 1, updated_at: new Date().toISOString(),
    })
  }
  await mostrarListo(a, auto)
  return ''
}

async function registrarTraspaso(a: AvisoFila) {
  const otra = (await cuentasDe(a.tenant_id)).find(c => c.id !== a.cuenta_id)
  if (!otra || !a.cuenta_id) return 'No encontré la otra cuenta'
  if (!await apartar(a)) return 'Ya estaba registrado'
  const base = {
    tenant_id: a.tenant_id, fecha: a.fecha, monto: a.monto, clasificacion: 'traspaso', transferencia_id: crypto.randomUUID(),
    recurrente: false, origen: ORIGEN, origen_ref: a.id,
  }
  const { data, error } = await db().from('movimientos').insert([
    { ...base, cuenta_id: a.cuenta_id, tipo: 'salida', concepto: `Traspaso a ${otra.nombre}` },
    { ...base, cuenta_id: otra.id, tipo: 'entrada', concepto: 'Traspaso entre cuentas' },
  ]).select('id, tipo')
  if (error) { await soltar(a); throw new Error(error.message) }
  await terminar(a, data.find(m => m.tipo === 'salida')!.id, { traspaso: otra.nombre })
  await mostrarListo(a)
  return ''
}

async function mostrarListo(a: AvisoFila, auto = false) {
  const { data: m } = await db().from('movimientos')
    .select('concepto, clasificacion, categoria_id, proyecto_id, orden_ejecucion_id').eq('id', a.movimiento_id!).maybeSingle()
  if (!m) return
  const cat = (await categorias(a.tenant_id)).find(c => c.id === m.categoria_id)?.nombre ?? m.clasificacion
  const pie = `${auto ? '🤖 Registrado solo' : '✅ Registrado'} → ${cat}\n📝 ${m.concepto}`
    + (m.proyecto_id || m.orden_ejecucion_id ? '\n📎 Ligado a la orden' : '')
    + '\n\nPara cambiar el concepto, responde a este mensaje.'
  await mostrar(a, pie, botonCambiar(a))
}

/** Órdenes activas, para ligar un pago a proveedor. */
async function ordenesActivas(t: string) {
  const { data } = await db().from('ordenes_ejecucion').select('id, consecutivo, contacto_id, tipo_venta')
    .eq('tenant_id', t).order('created_at', { ascending: false }).limit(8)
  const oes = data ?? []
  const [{ data: cts }, { data: proys }] = await Promise.all([
    db().from('contactos').select('id, nombre').in('id', oes.map(o => o.contacto_id).filter(Boolean)),
    db().from('proyectos').select('id, orden_ejecucion_id').in('orden_ejecucion_id', oes.map(o => o.id)),
  ])
  return oes.map(o => ({
    id: o.id as string, consecutivo: o.consecutivo as string,
    cliente: cts?.find(c => c.id === o.contacto_id)?.nombre ?? '',
    proyectoId: o.tipo_venta !== 'directa' ? (proys?.find(p => p.orden_ejecucion_id === o.id)?.id as string ?? null) : null,
  }))
}

/* ── Entrada: aviso nuevo ────────────────────────────────── */

const dias = (a: string, b: string) => Math.abs(Date.parse(a) - Date.parse(b)) / 86400000

/** ¿Ya está en AV CORE (lo cargó alguien o vino en un extracto)? El banco puede asentarlo días después. */
async function yaEstaba(a: AvisoFila): Promise<string | null> {
  const { data } = await db().from('movimientos').select('id, fecha, origen')
    .eq('tenant_id', a.tenant_id).eq('tipo', 'salida').gte('monto', Number(a.monto) - 0.5).lt('monto', Number(a.monto) + 1)
  const posibles = (data ?? []).filter(m => m.origen !== ORIGEN && dias(m.fecha, a.fecha) <= 4)
    .sort((x, y) => dias(x.fecha, a.fecha) - dias(y.fecha, a.fecha))
  // Dos retiros iguales en días cercanos son dos movimientos: cada uno se usa una sola vez
  for (const m of posibles) {
    const { count } = await db().from('banco_avisos').select('id', { count: 'exact', head: true }).eq('movimiento_id', m.id)
    if (!count) return m.id
  }
  return null
}

/** Devuelve qué se hizo con el aviso nuevo. */
export async function procesarNuevo(a: AvisoFila): Promise<'ya_estaba' | 'auto' | 'preguntado'> {
  const existente = await yaEstaba(a)
  if (existente) {
    await db().from('banco_avisos').update({ estado: 'ya_estaba', movimiento_id: existente }).eq('id', a.id)
    return 'ya_estaba'
  }
  const p = a.clase_aviso === 'traspaso' ? null : await propuesta(a, await categorias(a.tenant_id))
  if (p?.regla && p.regla.categoria_id === p.cat.id && p.regla.aciertos >= ACIERTOS_AUTO && CLASES_GASTO.includes(p.cat.clase)) {
    await registrar(a, p.cat, null, true)
    return 'auto'
  }
  const r = await preguntar(a)
  // Si Telegram falló queda "nuevo" y la siguiente lectura lo vuelve a intentar
  if (r?.ok) await db().from('banco_avisos').update({ estado: 'preguntado' }).eq('id', a.id)
  return 'preguntado'
}

/** Vuelve a mandar los que siguen sin categoría. */
export async function pendientes(): Promise<number> {
  const { data } = await db().from('banco_avisos').select('*').eq('tenant_id', config().tenantId)
    .in('estado', ['nuevo', 'preguntado']).order('fecha').limit(20)
  for (const a of (data ?? []) as AvisoFila[]) {
    a.tg_message_id = null
    const r = await preguntar(a)
    if (r?.ok) await db().from('banco_avisos').update({ estado: 'preguntado' }).eq('id', a.id)
  }
  return data?.length ?? 0
}

export async function saldos(): Promise<string> {
  const t = config().tenantId
  const [{ data: cs }, { data: ms }] = await Promise.all([
    db().from('cuentas').select('id, nombre, saldo_inicial').eq('tenant_id', t).eq('activo', true),
    db().from('movimientos').select('cuenta_id, tipo, monto').eq('tenant_id', t),
  ])
  return (cs ?? []).map(c => {
    const s = (ms ?? []).filter(m => m.cuenta_id === c.id)
      .reduce((x, m) => x + (m.tipo === 'entrada' ? 1 : -1) * Number(m.monto), Number(c.saldo_inicial ?? 0))
    return `• ${c.nombre}: $${fmt(Math.round(s))}`
  }).join('\n') + '\n\nEs el saldo de AV CORE. Los abonos y las comisiones entran con el extracto.'
}

/* ── Botones y respuestas ────────────────────────────────── */

const avisoPor = async (campo: 'seq' | 'tg_message_id', v: number) =>
  (await db().from('banco_avisos').select('*').eq('tenant_id', config().tenantId).eq(campo, v).maybeSingle()).data as AvisoFila | null

/** dato = "<acción>:<seq>[:<id>]". Devuelve el texto corto que muestra Telegram. */
export async function alTocarBoton(dato: string): Promise<string> {
  const [accion, seq, id] = dato.split(':')
  const a = await avisoPor('seq', Number(seq))
  if (!a) return 'Ese aviso ya no existe'
  const abierto = ['nuevo', 'preguntado'].includes(a.estado)
  if (!abierto && accion !== 'k') return 'Ese aviso ya quedó resuelto'

  switch (accion) {
    case 'b':
      await preguntar(a); return ''
    case 'n': {
      const cats = (await categorias(a.tenant_id)).filter(c => c.clase === id)
      const filas = dePares(cats.map((c): Boton => [c.nombre, `c:${a.seq}:${c.id}`]))
      await mostrar(a, `${CLASES.find(([v]) => v === id)?.[1] ?? ''}: ¿cuál?`, [...filas, [['← Volver', `b:${a.seq}`]]])
      return ''
    }
    case 'c': {
      const cat = (await categorias(a.tenant_id)).find(c => c.id === id)
      if (!cat) return 'No encontré esa categoría'
      if (!['ventas', 'proyecto'].includes(cat.clase)) return registrar(a, cat, null)
      await db().from('banco_avisos').update({ categoria_id: cat.id }).eq('id', a.id)
      const oes = await ordenesActivas(a.tenant_id)
      await mostrar(a, `${cat.nombre}: ¿de qué venta es?`, [
        ...oes.map((o): Boton[] => [[`${o.consecutivo} · ${o.cliente}`.slice(0, 60), `o:${a.seq}:${o.id}`]]),
        [['Sin orden', `o:${a.seq}:0`], ['← Volver', `b:${a.seq}`]],
      ])
      return ''
    }
    case 'o': {
      const cat = (await categorias(a.tenant_id)).find(c => c.id === a.categoria_id)
      if (!cat) return 'Elige la categoría otra vez'
      const orden = (await ordenesActivas(a.tenant_id)).find(o => o.id === id) ?? null
      if (id !== '0' && !orden) return 'No encontré esa orden'
      return registrar(a, cat, orden)
    }
    case 't':
      return registrarTraspaso(a)
    case 'u': {
      const otra = (await cuentasDe(a.tenant_id)).find(c => c.id !== a.cuenta_id)
      if (!otra) return 'Solo hay una cuenta'
      await db().from('banco_avisos').update({ cuenta_id: otra.id }).eq('id', a.id)
      a.cuenta_id = otra.id
      await preguntar(a)
      return `Ahora sale de ${otra.nombre}`
    }
    case 'y':
    case 'x':
      await db().from('banco_avisos').update({ estado: 'descartado' }).eq('id', a.id)
      await mostrar(a, accion === 'y' ? '✍️ Marcado como ya registrado a mano.' : '🙈 Ignorado: no se carga en AV CORE.', botonCambiar(a))
      return ''
    case 'k': {
      // Borra lo que creó el bot (y su par, si fue traspaso) y vuelve a preguntar
      if (!['registrado', 'descartado'].includes(a.estado)) return ''
      if (a.estado === 'registrado') {
        const { error } = await db().from('movimientos').delete()
          .eq('tenant_id', a.tenant_id).eq('origen', ORIGEN).eq('origen_ref', a.id)
        if (error) throw new Error(error.message)
        const k = clave(a)
        if (k) await db().from('banco_reglas').update({ aciertos: 0 }).eq('tenant_id', a.tenant_id).eq('clave', k)
      }
      await db().from('banco_avisos').update({ estado: 'preguntado', movimiento_id: null, categoria_id: null }).eq('id', a.id)
      await preguntar(a)
      return 'Listo, elige de nuevo'
    }
  }
  return 'Botón desconocido'
}

/** Responder a la tarjeta de un aviso cambia su concepto. */
export async function alResponder(mensajeId: number, texto: string): Promise<boolean> {
  const a = await avisoPor('tg_message_id', mensajeId)
  if (!a) return false
  if (!a.movimiento_id || a.estado !== 'registrado') {
    await decir('Primero elige la categoría y después respóndeme con el concepto.')
    return true
  }
  const concepto = texto.trim().slice(0, 200)
  await db().from('movimientos').update({ concepto }).eq('id', a.movimiento_id).eq('tenant_id', a.tenant_id)
  await mostrarListo(a)
  revalidatePath('/admin/finanzas/movimientos')
  return true
}
