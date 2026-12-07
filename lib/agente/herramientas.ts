/**
 * lib/agente/herramientas.ts
 * Herramientas que el conector MCP (/api/mcp) ofrece a un agente externo.
 * Todas trabajan solo dentro del tenant de la llave y dejan rastro en la
 * bitácora con el nombre del agente.
 *
 * Para agregar una herramienta: súmala a HERRAMIENTAS con su esquema y su
 * función. El nombre, la descripción y el esquema son lo que lee el agente.
 */
import { revalidatePath } from 'next/cache'
import { createAdminClient } from '@/lib/supabase/admin'
import { logAudit, type AuditAccion } from '@/lib/audit'
import { siguienteConsecutivo, filasItems, sincronizarCatalogo, type ItemInput } from '@/lib/cotizaciones'
import { crearOrdenDesdeCotizacion, crearProyectoDesdeOrden } from '@/lib/ordenes'
import { ajustarAlExtracto, gemelosDelBot } from '@/lib/banco/conciliar'
import type { AgenteCtx } from '@/lib/agente/tokens'

type Args = Record<string, any>
interface Herramienta {
  name:        string
  description: string
  inputSchema: Record<string, unknown>
  run:         (ctx: AgenteCtx, args: Args, baseUrl: string) => Promise<unknown>
}

const ESTADOS = ['borrador', 'enviada', 'aprobada', 'rechazada']
const IVA = 0.19

/** Error que se le muestra al agente tal cual (datos mal enviados, no encontrado…). */
export class ErrorAgente extends Error {}

const texto  = (v: unknown) => (typeof v === 'string' ? v.trim() : '')
const numero = (v: unknown, def = 0) => { const n = Number(v); return Number.isFinite(n) ? n : def }
const limite = (v: unknown) => Math.min(Math.max(Math.trunc(numero(v, 20)), 1), 50)
/** Quita caracteres que rompen el filtro .or() de PostgREST. */
const patron = (v: string) => `%${v.replace(/[,()%*]/g, ' ').trim()}%`

function auditar(ctx: AgenteCtx, accion: AuditAccion, entidad: string, entidadId: string | undefined, detalles: Record<string, unknown>) {
  return logAudit({
    tenantId:   ctx.tenantId,
    userId:     ctx.userId,
    userNombre: `${ctx.userNombre} (agente: ${ctx.agente})`,
    accion, entidad, entidadId,
    detalles: { ...detalles, via: 'conector_mcp' },
  })
}

/* ── Ítems y totales ─────────────────────────────────────── */

const ESQUEMA_ITEM = {
  type: 'object',
  required: ['descripcion', 'cantidad', 'precio_unitario'],
  properties: {
    descripcion:     { type: 'string', description: 'Nombre o descripción del producto' },
    cantidad:        { type: 'number', description: 'Unidades' },
    precio_unitario: { type: 'number', description: 'Precio de venta por unidad en COP, SIN IVA' },
    referencia:      { type: 'string', description: 'Referencia o modelo del fabricante' },
    marca:           { type: 'string' },
    proveedor:       { type: 'string', description: 'A quién se le compra' },
    descuento:       { type: 'number', description: 'Descuento en % (0 a 100). Por defecto 0' },
    costo_unitario:  { type: 'number', description: 'Costo de compra por unidad, en la moneda de moneda_costo' },
    moneda_costo:    { type: 'string', enum: ['COP', 'USD'], description: 'Moneda del costo. Por defecto COP' },
    trm:             { type: 'number', description: 'Tasa de cambio, obligatoria si moneda_costo es USD' },
    foto_url:        { type: 'string', description: 'URL de la foto. Si se omite, se toma la del catálogo por referencia' },
  },
}

function leerItems(v: unknown): ItemInput[] {
  if (!Array.isArray(v) || v.length === 0) throw new ErrorAgente('items debe ser una lista con al menos un producto')
  return v.map((it: Args, i) => {
    const descripcion = texto(it?.descripcion)
    if (!descripcion) throw new ErrorAgente(`El ítem ${i + 1} no tiene descripción`)
    const cantidad = numero(it.cantidad)
    if (cantidad <= 0) throw new ErrorAgente(`El ítem ${i + 1} (${descripcion}) necesita una cantidad mayor que 0`)
    const precio = numero(it.precio_unitario, -1)
    if (precio < 0) throw new ErrorAgente(`El ítem ${i + 1} (${descripcion}) necesita precio_unitario`)
    const moneda = it.moneda_costo === 'USD' ? 'USD' : 'COP'
    const trm = moneda === 'USD' ? numero(it.trm) : null
    if (moneda === 'USD' && !(trm! > 0)) throw new ErrorAgente(`El ítem ${i + 1} (${descripcion}) tiene costo en USD y le falta la trm`)
    return {
      referencia:      texto(it.referencia),
      marca:           texto(it.marca),
      proveedor:       texto(it.proveedor),
      descripcion,
      cantidad,
      precio_unitario: precio,
      descuento:       Math.min(Math.max(numero(it.descuento), 0), 100),
      moneda_costo:    moneda,
      costo_unitario:  Math.max(numero(it.costo_unitario), 0),
      trm,
      orden:           i,
      foto_url:        texto(it.foto_url) || null,
    }
  })
}

/** Ítems sin foto: la toma del catálogo si hay un producto con la misma referencia (sin importar espacios ni mayúsculas). */
async function completarFotos(tenantId: string, items: ItemInput[]) {
  const faltan = items.filter(it => !it.foto_url && it.referencia)
  if (!faltan.length) return
  const clave = (s: string) => s.replace(/[\s\-_.]/g, '').toUpperCase()
  const admin = createAdminClient()
  const { data } = await admin.from('productos')
    .select('referencia, foto_url').eq('tenant_id', tenantId).not('foto_url', 'is', null).not('referencia', 'is', null)
  const fotos = new Map((data ?? []).map(p => [clave(p.referencia!), p.foto_url as string]))
  for (const it of faltan) it.foto_url = fotos.get(clave(it.referencia)) ?? null
}

function totales(items: { cantidad: number; precio_unitario: number; descuento: number | null; costo_unitario: number; moneda_costo: string | null; trm: number | null }[]) {
  let subtotal = 0, costo = 0
  for (const it of items) {
    const base = Number(it.cantidad) * Number(it.precio_unitario)
    subtotal += base - base * Number(it.descuento ?? 0) / 100
    costo    += Number(it.cantidad) * Number(it.costo_unitario) * (it.moneda_costo === 'USD' ? Number(it.trm ?? 0) : 1)
  }
  const r = (n: number) => Math.round(n)
  return {
    subtotal_sin_iva: r(subtotal),
    iva_19:           r(subtotal * IVA),
    total_con_iva:    r(subtotal * (1 + IVA)),
    costo_total:      r(costo),
    utilidad:         r(subtotal - costo),
    margen_pct:       subtotal > 0 ? Math.round((subtotal - costo) / subtotal * 1000) / 10 : 0,
  }
}

async function cotizacionPorConsecutivo(ctx: AgenteCtx, consecutivo: unknown) {
  const c = texto(consecutivo).toUpperCase()
  if (!c) throw new ErrorAgente('Falta el consecutivo (por ejemplo COT-202611-012)')
  const admin = createAdminClient()
  const { data } = await admin
    .from('cotizaciones')
    .select('id, contacto_id, consecutivo, estado, notas, fecha, validez_dias, mostrar_descuento, mostrar_descuento_total, contactos(nombre, email, telefono)')
    .eq('tenant_id', ctx.tenantId)
    .eq('consecutivo', c)
    .maybeSingle()
  if (!data) throw new ErrorAgente(`No encontré la cotización ${c}`)
  return data
}

const urlCotizacion = (baseUrl: string, contactoId: string, cotId: string) =>
  `${baseUrl}/admin/contactos/${contactoId}/cotizaciones/${cotId}`

function revalidarCotizacion(contactoId: string, cotId?: string) {
  revalidatePath(`/admin/contactos/${contactoId}`)
  if (cotId) revalidatePath(`/admin/contactos/${contactoId}/cotizaciones/${cotId}`)
  revalidatePath('/admin/cotizaciones')
  revalidatePath('/admin/productos')
}

/* ── Órdenes, cuentas y categorías ───────────────────────── */

const CLASES = ['operacional', 'ventas', 'administrativo', 'financiero', 'proyecto', 'otro']

async function ordenPorConsecutivo(ctx: AgenteCtx, consecutivo: unknown) {
  const c = texto(consecutivo).toUpperCase()
  if (!c) throw new ErrorAgente('Falta el consecutivo de la orden (por ejemplo OE-202611-010)')
  // ordenes_ejecucion no tiene llaves foráneas declaradas: el proyecto se busca aparte
  const admin = createAdminClient()
  const { data } = await admin.from('ordenes_ejecucion')
    .select('id, consecutivo, estado, tipo_venta, contacto_id, total_cotizacion, total_con_iva')
    .eq('tenant_id', ctx.tenantId).eq('consecutivo', c).maybeSingle()
  if (!data) throw new ErrorAgente(`No encontré la orden ${c}`)
  const { data: proyecto } = await admin.from('proyectos')
    .select('id, nombre').eq('orden_ejecucion_id', data.id).maybeSingle()
  return { ...data, proyecto } as any
}

async function cuentaPorNombre(ctx: AgenteCtx, nombre: unknown) {
  const n = texto(nombre)
  if (!n) throw new ErrorAgente('Falta la cuenta (usa listar_cuentas_y_categorias)')
  const { data } = await createAdminClient().from('cuentas')
    .select('id, nombre').eq('tenant_id', ctx.tenantId).eq('activo', true).ilike('nombre', patron(n))
  if (!data?.length) throw new ErrorAgente(`No encontré la cuenta "${n}"`)
  if (data.length > 1) throw new ErrorAgente(`"${n}" coincide con varias cuentas: ${data.map(c => c.nombre).join(', ')}`)
  return data[0]
}

async function categoriaPorNombre(ctx: AgenteCtx, nombre: unknown, clase: string) {
  const n = texto(nombre)
  if (!n) return null
  const { data } = await createAdminClient().from('movimiento_categorias')
    .select('id, nombre, clase').eq('tenant_id', ctx.tenantId).eq('activo', true).ilike('nombre', n)
  const cat = (data ?? []).find(c => c.clase === clase) ?? data?.[0]
  if (!cat) throw new ErrorAgente(`No existe la categoría "${n}". Créala con crear_categoria o usa listar_cuentas_y_categorias`)
  return cat
}

const clave = (fecha: string, tipo: string, monto: number) => `${fecha}|${tipo}|${Number(monto).toFixed(2)}`

function revalidarFinanzas() {
  revalidatePath('/admin/finanzas/movimientos')
  revalidatePath('/admin/finanzas')
  revalidatePath('/admin/finanzas/flujo')
  revalidatePath('/admin/finanzas/analisis')
}

/* ── Herramientas ────────────────────────────────────────── */

export const HERRAMIENTAS: Herramienta[] = [
  {
    name: 'buscar_contactos',
    description: 'Busca clientes (contactos) por nombre, correo o teléfono. Úsala antes de crear una cotización para obtener el contacto_id, y antes de crear un contacto para no duplicarlo.',
    inputSchema: {
      type: 'object',
      properties: {
        texto:  { type: 'string', description: 'Parte del nombre, correo o teléfono. Vacío lista los más recientes' },
        limite: { type: 'number', description: 'Máximo de resultados (1 a 50, por defecto 20)' },
      },
    },
    async run(ctx, a) {
      const admin = createAdminClient()
      let q = admin.from('contactos')
        .select('id, nombre, email, telefono, cargo, empresas(nombre)')
        .eq('tenant_id', ctx.tenantId).eq('activo', true)
        .order('created_at', { ascending: false }).limit(limite(a.limite))
      const t = texto(a.texto)
      if (t) { const p = patron(t); q = q.or(`nombre.ilike.${p},email.ilike.${p},telefono.ilike.${p}`) }
      const { data, error } = await q
      if (error) throw new Error(error.message)
      return (data ?? []).map((c: any) => ({ id: c.id, nombre: c.nombre, email: c.email, telefono: c.telefono, cargo: c.cargo, empresa: c.empresas?.nombre ?? null }))
    },
  },

  {
    name: 'crear_contacto',
    description: 'Crea un cliente nuevo. Si ya existe uno con el mismo nombre exacto, no lo duplica y devuelve el existente (ya_existia: true).',
    inputSchema: {
      type: 'object',
      required: ['nombre'],
      properties: {
        nombre:   { type: 'string' },
        email:    { type: 'string' },
        telefono: { type: 'string' },
        cargo:    { type: 'string' },
        notas:    { type: 'string', description: 'Por ejemplo, de qué publicidad llegó' },
      },
    },
    async run(ctx, a) {
      const nombre = texto(a.nombre)
      if (!nombre) throw new ErrorAgente('Falta el nombre')
      const admin = createAdminClient()
      const { data: existente } = await admin.from('contactos')
        .select('id, nombre, email, telefono').eq('tenant_id', ctx.tenantId).ilike('nombre', nombre).limit(1).maybeSingle()
      if (existente) return { ...existente, ya_existia: true }

      const { data, error } = await admin.from('contactos').insert({
        tenant_id: ctx.tenantId, nombre,
        email: texto(a.email) || null, telefono: texto(a.telefono) || null,
        cargo: texto(a.cargo) || null, notas: texto(a.notas) || null, activo: true,
      }).select('id, nombre, email, telefono').single()
      if (error) throw new Error(error.message)

      await auditar(ctx, 'crear_contacto', 'contacto', data.id, { nombre })
      revalidatePath('/admin/contactos')
      return { ...data, ya_existia: false }
    },
  },

  {
    name: 'buscar_productos',
    description: 'Busca en el catálogo de productos por descripción, referencia, marca o proveedor. Úsala antes de cotizar para reutilizar la referencia exacta (así la cotización trae la foto del catálogo).',
    inputSchema: {
      type: 'object',
      properties: {
        texto:  { type: 'string' },
        limite: { type: 'number', description: '1 a 50, por defecto 20' },
      },
    },
    async run(ctx, a) {
      const admin = createAdminClient()
      let q = admin.from('productos')
        .select('id, referencia, marca, proveedor, descripcion, unidad, foto_url')
        .eq('tenant_id', ctx.tenantId).eq('activo', true)
        .order('created_at', { ascending: false }).limit(limite(a.limite))
      const t = texto(a.texto)
      if (t) { const p = patron(t); q = q.or(`descripcion.ilike.${p},referencia.ilike.${p},marca.ilike.${p},proveedor.ilike.${p}`) }
      const { data, error } = await q
      if (error) throw new Error(error.message)
      return data ?? []
    },
  },

  {
    name: 'crear_producto',
    description: 'Agrega un producto al catálogo. No hace falta antes de cotizar: al crear una cotización, los productos que no estén en el catálogo se agregan solos.',
    inputSchema: {
      type: 'object',
      required: ['descripcion'],
      properties: {
        descripcion: { type: 'string' },
        referencia:  { type: 'string' },
        marca:       { type: 'string' },
        proveedor:   { type: 'string' },
        unidad:      { type: 'string', description: 'Por defecto und' },
        foto_url:    { type: 'string' },
      },
    },
    async run(ctx, a) {
      const descripcion = texto(a.descripcion)
      if (!descripcion) throw new ErrorAgente('Falta la descripción')
      const referencia = texto(a.referencia) || null
      const admin = createAdminClient()

      let dup = admin.from('productos').select('id, referencia, marca, proveedor, descripcion').eq('tenant_id', ctx.tenantId).limit(1)
      dup = referencia ? dup.eq('referencia', referencia) : dup.eq('descripcion', descripcion)
      const { data: existente } = await dup.maybeSingle()
      if (existente) return { ...existente, ya_existia: true }

      const { data, error } = await admin.from('productos').insert({
        tenant_id: ctx.tenantId, descripcion, referencia,
        marca: texto(a.marca) || null, proveedor: texto(a.proveedor) || null,
        unidad: texto(a.unidad) || 'und', foto_url: texto(a.foto_url) || null, activo: true,
      }).select('id, referencia, marca, proveedor, descripcion').single()
      if (error) throw new Error(error.message)

      await auditar(ctx, 'crear_producto', 'producto', data.id, { descripcion, referencia })
      revalidatePath('/admin/productos')
      return { ...data, ya_existia: false }
    },
  },

  {
    name: 'listar_cotizaciones',
    description: 'Lista las cotizaciones más recientes, con cliente, estado y total. Puede filtrar por estado o por nombre del cliente.',
    inputSchema: {
      type: 'object',
      properties: {
        estado:  { type: 'string', enum: ESTADOS },
        cliente: { type: 'string', description: 'Parte del nombre del cliente' },
        limite:  { type: 'number', description: '1 a 50, por defecto 20' },
      },
    },
    async run(ctx, a, baseUrl) {
      const admin = createAdminClient()
      let q = admin.from('cotizaciones')
        .select('id, contacto_id, consecutivo, estado, fecha, validez_dias, contactos!inner(nombre), cotizacion_items(cantidad, precio_unitario, descuento, costo_unitario, moneda_costo, trm)')
        .eq('tenant_id', ctx.tenantId)
        .order('created_at', { ascending: false }).limit(limite(a.limite))
      if (ESTADOS.includes(a.estado)) q = q.eq('estado', a.estado)
      const cliente = texto(a.cliente)
      if (cliente) q = q.ilike('contactos.nombre', patron(cliente))
      const { data, error } = await q
      if (error) throw new Error(error.message)
      return (data ?? []).map((c: any) => {
        const t = totales(c.cotizacion_items ?? [])
        return {
          consecutivo: c.consecutivo, fecha: c.fecha, estado: c.estado, cliente: c.contactos?.nombre,
          items: (c.cotizacion_items ?? []).length, subtotal_sin_iva: t.subtotal_sin_iva, total_con_iva: t.total_con_iva,
          url: urlCotizacion(baseUrl, c.contacto_id, c.id),
        }
      })
    },
  },

  {
    name: 'ver_cotizacion',
    description: 'Muestra una cotización completa: cliente, ítems, subtotal, IVA, total, costo y margen.',
    inputSchema: {
      type: 'object',
      required: ['consecutivo'],
      properties: { consecutivo: { type: 'string', description: 'Por ejemplo COT-202611-012' } },
    },
    async run(ctx, a, baseUrl) {
      const cot: any = await cotizacionPorConsecutivo(ctx, a.consecutivo)
      const admin = createAdminClient()
      const { data: items } = await admin.from('cotizacion_items')
        .select('referencia, marca, proveedor, descripcion, cantidad, precio_unitario, descuento, costo_unitario, moneda_costo, trm')
        .eq('cotizacion_id', cot.id).order('orden')
      return {
        consecutivo: cot.consecutivo, estado: cot.estado, fecha: cot.fecha, validez_dias: cot.validez_dias, notas: cot.notas,
        cliente: cot.contactos, items: items ?? [], ...totales(items ?? []),
        url: urlCotizacion(baseUrl, cot.contacto_id, cot.id),
      }
    },
  },

  {
    name: 'crear_cotizacion',
    description: 'Crea una cotización para un cliente con sus productos. Los precios van en COP SIN IVA (el ERP suma el 19 %). Los productos que no estén en el catálogo se agregan solos. Devuelve el consecutivo, los totales y el enlace para verla o descargarla.',
    inputSchema: {
      type: 'object',
      required: ['contacto_id', 'items'],
      properties: {
        contacto_id:  { type: 'string', description: 'id del cliente, sacado de buscar_contactos o crear_contacto' },
        items:        { type: 'array', items: ESQUEMA_ITEM },
        estado:       { type: 'string', enum: ESTADOS, description: 'Por defecto borrador' },
        notas:        { type: 'string' },
        validez_dias: { type: 'number', description: 'Por defecto 30' },
        fecha:        { type: 'string', description: 'YYYY-MM-DD, por defecto hoy' },
        mostrar_descuento:       { type: 'boolean', description: 'Mostrar el descuento por producto en el PDF. Por defecto true' },
        mostrar_descuento_total: { type: 'boolean', description: 'Mostrar el descuento total en el PDF. Por defecto true' },
      },
    },
    async run(ctx, a, baseUrl) {
      const admin = createAdminClient()
      const { data: contacto } = await admin.from('contactos')
        .select('id, nombre').eq('id', texto(a.contacto_id)).eq('tenant_id', ctx.tenantId).maybeSingle()
      if (!contacto) throw new ErrorAgente('No encontré ese contacto_id. Búscalo con buscar_contactos o créalo con crear_contacto')

      const items  = leerItems(a.items)
      await completarFotos(ctx.tenantId, items)
      const estado = ESTADOS.includes(a.estado) ? a.estado : 'borrador'
      const fecha  = /^\d{4}-\d{2}-\d{2}$/.test(texto(a.fecha)) ? texto(a.fecha) : new Date().toISOString().split('T')[0]
      const consecutivo = await siguienteConsecutivo(ctx.tenantId)

      const { data: cot, error } = await admin.from('cotizaciones').insert({
        tenant_id: ctx.tenantId, contacto_id: contacto.id, consecutivo, estado,
        notas: texto(a.notas) || null, fecha,
        validez_dias: Math.trunc(numero(a.validez_dias, 30)) || 30,
        mostrar_descuento:       a.mostrar_descuento !== false,
        mostrar_descuento_total: a.mostrar_descuento_total !== false,
      }).select('id').single()
      if (error || !cot) throw new Error(error?.message ?? 'Error creando cotización')

      const { error: itemsError } = await admin.from('cotizacion_items').insert(filasItems(cot.id, items))
      if (itemsError) {
        await admin.from('cotizaciones').delete().eq('id', cot.id)
        throw new Error(itemsError.message)
      }
      await sincronizarCatalogo(ctx.tenantId, items)

      await auditar(ctx, 'crear_cotizacion', 'cotizacion', cot.id, { consecutivo, contacto: contacto.nombre, estado, items: items.length })
      revalidarCotizacion(contacto.id, cot.id)
      return { consecutivo, estado, cliente: contacto.nombre, ...totales(items), url: urlCotizacion(baseUrl, contacto.id, cot.id) }
    },
  },

  {
    name: 'actualizar_cotizacion',
    description: 'Cambia una cotización existente: estado, notas, validez o productos. Si envías items, REEMPLAZAN todos los productos de la cotización (manda la lista completa).',
    inputSchema: {
      type: 'object',
      required: ['consecutivo'],
      properties: {
        consecutivo:  { type: 'string' },
        estado:       { type: 'string', enum: ESTADOS },
        notas:        { type: 'string' },
        validez_dias: { type: 'number' },
        items:        { type: 'array', items: ESQUEMA_ITEM, description: 'Lista completa nueva de productos' },
      },
    },
    async run(ctx, a, baseUrl) {
      const cot: any = await cotizacionPorConsecutivo(ctx, a.consecutivo)
      const admin = createAdminClient()

      const cambios: Args = {}
      if (a.estado !== undefined) {
        if (!ESTADOS.includes(a.estado)) throw new ErrorAgente(`Estado no válido. Usa: ${ESTADOS.join(', ')}`)
        cambios.estado = a.estado
      }
      if (a.notas !== undefined) cambios.notas = texto(a.notas) || null
      if (a.validez_dias !== undefined) cambios.validez_dias = Math.trunc(numero(a.validez_dias, 30)) || 30
      const items = a.items !== undefined ? leerItems(a.items) : null
      if (items) await completarFotos(ctx.tenantId, items)
      if (!Object.keys(cambios).length && !items) throw new ErrorAgente('No mandaste nada para cambiar')

      if (Object.keys(cambios).length) {
        const { error } = await admin.from('cotizaciones').update(cambios).eq('id', cot.id).eq('tenant_id', ctx.tenantId)
        if (error) throw new Error(error.message)
      }
      if (items) {
        await admin.from('cotizacion_items').delete().eq('cotizacion_id', cot.id)
        const { error } = await admin.from('cotizacion_items').insert(filasItems(cot.id, items))
        if (error) throw new Error(error.message)
        await sincronizarCatalogo(ctx.tenantId, items)
      }

      await auditar(ctx, 'editar_cotizacion', 'cotizacion', cot.id, { consecutivo: cot.consecutivo, ...cambios, items: items?.length })
      revalidarCotizacion(cot.contacto_id, cot.id)

      const { data: actuales } = await admin.from('cotizacion_items')
        .select('cantidad, precio_unitario, descuento, costo_unitario, moneda_costo, trm').eq('cotizacion_id', cot.id)
      return { consecutivo: cot.consecutivo, estado: cambios.estado ?? cot.estado, ...totales(actuales ?? []), url: urlCotizacion(baseUrl, cot.contacto_id, cot.id) }
    },
  },
  {
    name: 'listar_ordenes',
    description: 'Lista las órdenes de ejecución (ventas cerradas) con cliente, tipo de venta, estado, total y proyecto asociado.',
    inputSchema: {
      type: 'object',
      properties: {
        cliente: { type: 'string', description: 'Parte del nombre del cliente' },
        estado:  { type: 'string', enum: ['activa', 'completada'] },
        limite:  { type: 'number', description: '1 a 50, por defecto 20' },
      },
    },
    async run(ctx, a) {
      // Sin llaves foráneas en ordenes_ejecucion: cliente, cotización y proyecto se leen aparte
      const admin = createAdminClient()
      let q = admin.from('ordenes_ejecucion')
        .select('id, consecutivo, estado, tipo_venta, total_cotizacion, total_con_iva, contacto_id, cotizacion_id')
        .eq('tenant_id', ctx.tenantId).order('created_at', { ascending: false }).limit(limite(a.limite))
      if (a.estado === 'activa' || a.estado === 'completada') q = q.eq('estado', a.estado)
      const cliente = texto(a.cliente)
      if (cliente) {
        const { data: cs } = await admin.from('contactos').select('id')
          .eq('tenant_id', ctx.tenantId).ilike('nombre', patron(cliente))
        if (!cs?.length) return []
        q = q.in('contacto_id', cs.map(c => c.id))
      }
      const { data, error } = await q
      if (error) throw new Error(error.message)
      const ordenes = data ?? []
      const ids = (k: 'contacto_id' | 'cotizacion_id' | 'id') => [...new Set(ordenes.map(o => o[k]).filter(Boolean))] as string[]
      const [{ data: cts }, { data: cots }, { data: proys }] = await Promise.all([
        admin.from('contactos').select('id, nombre').in('id', ids('contacto_id')),
        admin.from('cotizaciones').select('id, consecutivo').in('id', ids('cotizacion_id')),
        admin.from('proyectos').select('nombre, orden_ejecucion_id').in('orden_ejecucion_id', ids('id')),
      ])
      const nombre = new Map((cts ?? []).map(c => [c.id, c.nombre]))
      const cot = new Map((cots ?? []).map(c => [c.id, c.consecutivo]))
      const proy = new Map((proys ?? []).map(p => [p.orden_ejecucion_id, p.nombre]))
      return ordenes.map(o => ({
        consecutivo: o.consecutivo, cliente: nombre.get(o.contacto_id) ?? null, cotizacion: cot.get(o.cotizacion_id) ?? null,
        tipo_venta: o.tipo_venta, estado: o.estado, total_sin_iva: Number(o.total_cotizacion), total_con_iva: Number(o.total_con_iva),
        proyecto: proy.get(o.id) ?? null,
      }))
    },
  },

  {
    name: 'crear_orden_ejecucion',
    description: 'Convierte una cotización APROBADA en orden de ejecución (la venta cerrada). tipo_venta "directa" para productos que se entregan sin instalación; "proyecto" si lleva instalación (después usa crear_proyecto). Si la orden ya existe, la devuelve.',
    inputSchema: {
      type: 'object',
      required: ['consecutivo_cotizacion', 'tipo_venta'],
      properties: {
        consecutivo_cotizacion: { type: 'string', description: 'Por ejemplo COT-202611-028' },
        tipo_venta: { type: 'string', enum: ['directa', 'proyecto'] },
        completada: { type: 'boolean', description: 'true si el producto ya se entregó (marca la orden como completada)' },
      },
    },
    async run(ctx, a, baseUrl) {
      const cot: any = await cotizacionPorConsecutivo(ctx, a.consecutivo_cotizacion)
      if (cot.estado !== 'aprobada') {
        throw new ErrorAgente(`La ${cot.consecutivo} está "${cot.estado}". Primero apruébala con actualizar_cotizacion (estado: aprobada)`)
      }
      const tipo = a.tipo_venta === 'directa' ? 'directa' : 'proyecto'
      const oe = await crearOrdenDesdeCotizacion(ctx.tenantId, cot.id, tipo)
      if (!oe.yaExistia) {
        await auditar(ctx, 'crear_orden_ejecucion', 'orden_ejecucion', oe.id, { consecutivo: oe.consecutivo, cotizacion: cot.consecutivo, tipo_venta: tipo, items: oe.items })
      }
      if (a.completada === true) {
        await createAdminClient().from('ordenes_ejecucion')
          .update({ estado: 'completada', completed_at: new Date().toISOString() })
          .eq('id', oe.id).eq('tenant_id', ctx.tenantId)
        await auditar(ctx, 'completar_orden_ejecucion', 'orden_ejecucion', oe.id, { consecutivo: oe.consecutivo })
      }
      revalidatePath('/admin/ordenes')
      revalidatePath(`/admin/ordenes/${oe.id}`)
      revalidatePath(`/admin/contactos/${cot.contacto_id}`)
      return {
        consecutivo: oe.consecutivo, ya_existia: oe.yaExistia, cotizacion: cot.consecutivo, tipo_venta: tipo,
        estado: a.completada === true ? 'completada' : 'activa', url: `${baseUrl}/admin/ordenes/${oe.id}`,
      }
    },
  },

  {
    name: 'completar_orden',
    description: 'Marca una orden de ejecución como completada (producto entregado o proyecto terminado).',
    inputSchema: { type: 'object', required: ['consecutivo_orden'], properties: { consecutivo_orden: { type: 'string' } } },
    async run(ctx, a) {
      const oe = await ordenPorConsecutivo(ctx, a.consecutivo_orden)
      await createAdminClient().from('ordenes_ejecucion')
        .update({ estado: 'completada', completed_at: new Date().toISOString() })
        .eq('id', oe.id).eq('tenant_id', ctx.tenantId)
      await auditar(ctx, 'completar_orden_ejecucion', 'orden_ejecucion', oe.id, { consecutivo: oe.consecutivo })
      revalidatePath('/admin/ordenes')
      revalidatePath(`/admin/ordenes/${oe.id}`)
      return { consecutivo: oe.consecutivo, estado: 'completada' }
    },
  },

  {
    name: 'crear_proyecto',
    description: 'Crea el proyecto de una orden de ejecución tipo proyecto, con sus 10 etapas AV. Si ya existe, lo devuelve.',
    inputSchema: { type: 'object', required: ['consecutivo_orden'], properties: { consecutivo_orden: { type: 'string' } } },
    async run(ctx, a, baseUrl) {
      const oe = await ordenPorConsecutivo(ctx, a.consecutivo_orden)
      if (oe.tipo_venta === 'directa') {
        throw new ErrorAgente(`La ${oe.consecutivo} es venta directa: no lleva proyecto. Si sí lleva instalación, créala como tipo proyecto`)
      }
      const p = await crearProyectoDesdeOrden(ctx.tenantId, oe.id)
      if (!p.yaExistia) await auditar(ctx, 'crear_proyecto', 'proyecto', p.id, { nombre: p.nombre, oe: oe.consecutivo })
      revalidatePath('/admin/proyectos')
      revalidatePath(`/admin/ordenes/${oe.id}`)
      return { proyecto: p.nombre, ya_existia: p.yaExistia, orden: oe.consecutivo, url: `${baseUrl}/admin/proyectos/${p.id}` }
    },
  },

  {
    name: 'listar_cuentas_y_categorias',
    description: 'Devuelve las cuentas bancarias con su saldo actual y las categorías de movimientos agrupadas por clasificación. Úsala antes de registrar movimientos.',
    inputSchema: { type: 'object', properties: {} },
    async run(ctx) {
      const admin = createAdminClient()
      const [{ data: cuentas }, { data: cats }, { data: movs }] = await Promise.all([
        admin.from('cuentas').select('id, nombre, saldo_inicial').eq('tenant_id', ctx.tenantId).eq('activo', true),
        admin.from('movimiento_categorias').select('nombre, clase').eq('tenant_id', ctx.tenantId).eq('activo', true).order('nombre'),
        admin.from('movimientos').select('cuenta_id, tipo, monto').eq('tenant_id', ctx.tenantId),
      ])
      const neto = new Map<string, number>()
      for (const m of movs ?? []) neto.set(m.cuenta_id, (neto.get(m.cuenta_id) ?? 0) + (m.tipo === 'entrada' ? 1 : -1) * Number(m.monto))
      const categorias: Record<string, string[]> = {}
      for (const c of cats ?? []) (categorias[c.clase] ??= []).push(c.nombre)
      return {
        cuentas: (cuentas ?? []).map(c => ({ nombre: c.nombre, saldo: Math.round((Number(c.saldo_inicial) + (neto.get(c.id) ?? 0)) * 100) / 100 })),
        categorias,
      }
    },
  },

  {
    name: 'ajustar_saldo_inicial',
    description: 'Corrige el saldo inicial de una cuenta para que el saldo de AV CORE quede igual al del banco. Úsala solo cuando el usuario confirme el ajuste.',
    inputSchema: {
      type: 'object',
      required: ['cuenta', 'saldo_inicial'],
      properties: {
        cuenta:        { type: 'string' },
        saldo_inicial: { type: 'number', description: 'Nuevo saldo inicial (no el saldo actual)' },
      },
    },
    async run(ctx, a) {
      const cuenta = await cuentaPorNombre(ctx, a.cuenta)
      const nuevo = Math.round(numero(a.saldo_inicial, NaN) * 100) / 100
      if (!Number.isFinite(nuevo)) throw new ErrorAgente('saldo_inicial debe ser un número')
      const admin = createAdminClient()
      const { data: antes } = await admin.from('cuentas').select('saldo_inicial').eq('id', cuenta.id).single()
      const { error } = await admin.from('cuentas').update({ saldo_inicial: nuevo }).eq('id', cuenta.id).eq('tenant_id', ctx.tenantId)
      if (error) throw new Error(error.message)
      await auditar(ctx, 'actualizar_saldo_caja', 'cuenta', cuenta.id, { cuenta: cuenta.nombre, antes: antes?.saldo_inicial, despues: nuevo })
      revalidarFinanzas()
      return { cuenta: cuenta.nombre, saldo_inicial_antes: Number(antes?.saldo_inicial ?? 0), saldo_inicial_nuevo: nuevo }
    },
  },

  {
    name: 'crear_categoria',
    description: 'Crea una categoría de movimientos. Si ya existe con ese nombre y clasificación, la devuelve.',
    inputSchema: {
      type: 'object',
      required: ['nombre', 'clasificacion'],
      properties: { nombre: { type: 'string' }, clasificacion: { type: 'string', enum: CLASES } },
    },
    async run(ctx, a) {
      const nombre = texto(a.nombre)
      if (!nombre || !CLASES.includes(a.clasificacion)) throw new ErrorAgente(`Falta el nombre o la clasificación (${CLASES.join(', ')})`)
      const admin = createAdminClient()
      const { data: existe } = await admin.from('movimiento_categorias').select('nombre, clase')
        .eq('tenant_id', ctx.tenantId).ilike('nombre', nombre).eq('clase', a.clasificacion).maybeSingle()
      if (existe) return { ...existe, ya_existia: true }
      const { data, error } = await admin.from('movimiento_categorias')
        .insert({ tenant_id: ctx.tenantId, nombre, clase: a.clasificacion }).select('id, nombre, clase').single()
      if (error) throw new Error(error.message)
      await auditar(ctx, 'crear_categoria', 'movimiento_categoria', data.id, { nombre, clase: a.clasificacion })
      revalidatePath('/admin/finanzas/movimientos')
      return { nombre: data.nombre, clase: data.clase, ya_existia: false }
    },
  },

  {
    name: 'registrar_movimientos',
    description: 'Registra uno o varios movimientos bancarios (entradas o salidas). Para pagos de clientes o a proveedores de una venta, manda consecutivo_orden: queda ligado a la orden (y a su proyecto si lo tiene). Omite los que ya existan en la misma cuenta con igual fecha, tipo y monto. Para pasar plata entre cuentas propias usa registrar_traspaso.',
    inputSchema: {
      type: 'object',
      required: ['movimientos'],
      properties: {
        movimientos: {
          type: 'array',
          items: {
            type: 'object',
            required: ['cuenta', 'fecha', 'tipo', 'monto', 'clasificacion'],
            properties: {
              cuenta:            { type: 'string', description: 'Nombre (o parte) de la cuenta, p. ej. "CORRIENTE"' },
              fecha:             { type: 'string', description: 'YYYY-MM-DD' },
              tipo:              { type: 'string', enum: ['entrada', 'salida'] },
              monto:             { type: 'number', description: 'Valor positivo, admite centavos' },
              concepto:          { type: 'string' },
              clasificacion:     { type: 'string', enum: CLASES },
              categoria:         { type: 'string', description: 'Nombre exacto de la categoría' },
              consecutivo_orden: { type: 'string', description: 'OE a la que pertenece (pagos de clientes, anticipos, pagos a proveedores)' },
            },
          },
        },
      },
    },
    async run(ctx, a) {
      if (!Array.isArray(a.movimientos) || !a.movimientos.length) throw new ErrorAgente('movimientos debe ser una lista')
      if (a.movimientos.length > 200) throw new ErrorAgente('Máximo 200 movimientos por llamada')
      const admin = createAdminClient()
      const filas = []
      const cache = new Map<string, any>()
      const memo = async (k: string, f: () => Promise<any>) => { if (!cache.has(k)) cache.set(k, await f()); return cache.get(k) }

      for (const [i, m] of (a.movimientos as Args[]).entries()) {
        const fecha = texto(m.fecha)
        if (!/^\d{4}-\d{2}-\d{2}$/.test(fecha)) throw new ErrorAgente(`Movimiento ${i + 1}: fecha inválida (usa YYYY-MM-DD)`)
        if (m.tipo !== 'entrada' && m.tipo !== 'salida') throw new ErrorAgente(`Movimiento ${i + 1}: tipo debe ser entrada o salida`)
        const monto = Math.round(numero(m.monto) * 100) / 100
        if (!(monto > 0)) throw new ErrorAgente(`Movimiento ${i + 1}: el monto debe ser mayor que 0`)
        if (!CLASES.includes(m.clasificacion)) throw new ErrorAgente(`Movimiento ${i + 1}: clasificación inválida (${CLASES.join(', ')})`)
        const cuenta = await memo(`c:${texto(m.cuenta)}`, () => cuentaPorNombre(ctx, m.cuenta))
        const cat = await memo(`k:${texto(m.categoria)}|${m.clasificacion}`, () => categoriaPorNombre(ctx, m.categoria, m.clasificacion))
        let orden_ejecucion_id = null, proyecto_id = null
        if (texto(m.consecutivo_orden)) {
          const oe = await memo(`o:${texto(m.consecutivo_orden).toUpperCase()}`, () => ordenPorConsecutivo(ctx, m.consecutivo_orden))
          const proy = oe.proyecto?.id
          if (oe.tipo_venta !== 'directa' && proy) proyecto_id = proy
          else orden_ejecucion_id = oe.id
        }
        filas.push({
          tenant_id: ctx.tenantId, cuenta_id: cuenta.id, fecha, tipo: m.tipo, monto,
          concepto: texto(m.concepto) || null, clasificacion: m.clasificacion, categoria_id: cat?.id ?? null,
          orden_ejecucion_id, proyecto_id, recurrente: false, created_by: ctx.userId,
        })
      }

      // Duplicados: misma cuenta + fecha + tipo + monto (cuenta repeticiones)
      const fechas = filas.map(f => f.fecha).sort()
      const { data: existentes } = await admin.from('movimientos').select('cuenta_id, fecha, tipo, monto')
        .eq('tenant_id', ctx.tenantId).gte('fecha', fechas[0]).lte('fecha', fechas[fechas.length - 1])
      const ya = new Map<string, number>()
      for (const e of existentes ?? []) { const k = `${e.cuenta_id}|${clave(e.fecha, e.tipo, e.monto)}`; ya.set(k, (ya.get(k) ?? 0) + 1) }
      // Los que el bot ya registró desde el correo, con otra fecha o sin centavos
      const gemelos = await gemelosDelBot(ctx.tenantId, filas)
      const nuevas = [], omitidos = [], conciliados = []
      for (const [i, f] of filas.entries()) {
        const k = `${f.cuenta_id}|${clave(f.fecha, f.tipo, f.monto)}`
        if ((ya.get(k) ?? 0) > 0) { ya.set(k, ya.get(k)! - 1); omitidos.push(`${f.fecha} ${f.tipo} ${f.monto}`); continue }
        if (gemelos[i]) { await ajustarAlExtracto(ctx.tenantId, gemelos[i]!, f); conciliados.push(`${f.fecha} ${f.tipo} ${f.monto}`); continue }
        nuevas.push(f)
      }
      if (nuevas.length) {
        const { error } = await admin.from('movimientos').insert(nuevas)
        if (error) throw new Error(error.message)
        await auditar(ctx, 'registrar_movimiento', 'movimiento', undefined, { insertados: nuevas.length, omitidos: omitidos.length })
        revalidarFinanzas()
      }
      if (conciliados.length) revalidarFinanzas()
      return { registrados: nuevas.length, omitidos_por_duplicado: omitidos, ya_registrados_por_telegram: conciliados }
    },
  },

  {
    name: 'registrar_traspaso',
    description: 'Registra un traspaso entre dos cuentas propias (sale de una y entra a la otra, ligados). Omite si ya existe un traspaso igual.',
    inputSchema: {
      type: 'object',
      required: ['cuenta_origen', 'cuenta_destino', 'monto', 'fecha'],
      properties: {
        cuenta_origen:  { type: 'string' },
        cuenta_destino: { type: 'string' },
        monto:          { type: 'number' },
        fecha:          { type: 'string', description: 'YYYY-MM-DD' },
      },
    },
    async run(ctx, a) {
      const origen = await cuentaPorNombre(ctx, a.cuenta_origen)
      const destino = await cuentaPorNombre(ctx, a.cuenta_destino)
      if (origen.id === destino.id) throw new ErrorAgente('Las cuentas deben ser distintas')
      const monto = Math.round(numero(a.monto) * 100) / 100
      const fecha = texto(a.fecha)
      if (!(monto > 0) || !/^\d{4}-\d{2}-\d{2}$/.test(fecha)) throw new ErrorAgente('Revisa monto y fecha (YYYY-MM-DD)')
      const admin = createAdminClient()
      const { data: dup } = await admin.from('movimientos').select('id').eq('tenant_id', ctx.tenantId)
        .eq('cuenta_id', origen.id).eq('fecha', fecha).eq('tipo', 'salida').eq('monto', monto).eq('clasificacion', 'traspaso').limit(1)
      if (dup?.length) return { registrado: false, motivo: 'Ya existe ese traspaso' }
      const transferencia_id = crypto.randomUUID()
      const base = { tenant_id: ctx.tenantId, fecha, clasificacion: 'traspaso', transferencia_id, recurrente: false, created_by: ctx.userId }
      const { error } = await admin.from('movimientos').insert([
        { ...base, cuenta_id: origen.id, tipo: 'salida', monto, concepto: `Traspaso a ${destino.nombre}` },
        { ...base, cuenta_id: destino.id, tipo: 'entrada', monto, concepto: `Traspaso de ${origen.nombre}` },
      ])
      if (error) throw new Error(error.message)
      await auditar(ctx, 'registrar_traspaso', 'movimiento', undefined, { de: origen.nombre, a: destino.nombre, monto })
      revalidarFinanzas()
      return { registrado: true, de: origen.nombre, a: destino.nombre, monto, fecha }
    },
  },
]
