/**
 * Cuadra Davibank Ahorros (HIFI MARKET) con el extracto del 31 oct 2026.
 * - Crea la categoría "Rendimientos financieros" si no existe.
 * - Carga los movimientos del extracto que falten (los ya cargados y los
 *   traspasos se omiten; los traspasos ya existen como par).
 * - Ajusta el saldo inicial de la cuenta con lo que había antes del 28 ago.
 * Se puede correr más de una vez: no duplica nada.
 *
 * Uso (desde la carpeta meetup-platform):
 *   node --experimental-strip-types scripts/cuadrar-ahorros-oct2026.mts
 */
import { readFileSync } from 'node:fs'
import { createClient } from '@supabase/supabase-js'
import { leerExtracto, clasificar } from '../lib/davibank.ts'

const env = readFileSync('./.env.local', 'utf8')
const get = (k: string) => (env.match(new RegExp('^' + k + '=(.*)$', 'm')) || [])[1]?.trim()
const admin = createClient(get('NEXT_PUBLIC_SUPABASE_URL')!, get('SUPABASE_SERVICE_ROLE_KEY')!)

const T     = 'ab12675f-2cf6-4f10-937c-dc4c70fafe29'   // HIFI MARKET
const CU    = '47192e5f-744b-47aa-b286-99677e76a80a'   // Davibank Ahorros
const BANCO = 244156                                    // saldo real al 31 oct 2026
const f2 = (n: number) => n.toLocaleString('es-CO', { minimumFractionDigits: 2, maximumFractionDigits: 2 })

// 1. Categoría para los intereses
let { data: cats } = await admin.from('movimiento_categorias').select('id, nombre, clase').eq('tenant_id', T)
if (!(cats ?? []).some(c => c.nombre === 'Rendimientos financieros')) {
  const { error } = await admin.from('movimiento_categorias').insert({ tenant_id: T, nombre: 'Rendimientos financieros', clase: 'financiero' })
  if (error) throw error
  console.log('✓ Categoría "Rendimientos financieros" creada')
  ;({ data: cats } = await admin.from('movimiento_categorias').select('id, nombre, clase').eq('tenant_id', T))
}

// 2. Movimientos del extracto que falten
const csv = readFileSync('C:/Users/migue/Downloads/MVE_MovimientosCTAAHO_31OCT2026.csv', 'utf8')
const extracto = leerExtracto(csv.split(/\r?\n/).map(l => l.split(';')))

const { data: ya } = await admin.from('movimientos').select('fecha, tipo, monto').eq('cuenta_id', CU)
const cargado = new Map<string, number>()
const clave = (f: string, t: string, m: number) => `${f}|${t}|${Number(m).toFixed(2)}`
for (const m of ya ?? []) { const k = clave(m.fecha, m.tipo, m.monto); cargado.set(k, (cargado.get(k) ?? 0) + 1) }

const nuevas = []
for (const f of extracto) {
  const tipo = f.credito > 0 ? 'entrada' : 'salida'
  const monto = f.credito || f.debito
  const k = clave(f.fecha, tipo, monto)
  if ((cargado.get(k) ?? 0) > 0) { cargado.set(k, cargado.get(k)! - 1); console.log(`  = ya estaba: ${f.fecha} ${f.descripcion} ${f2(monto)}`); continue }
  const c = clasificar(f)
  if (c.clasificacion === 'traspaso') { console.log(`  ⚠ traspaso sin su par, NO se carga: ${f.fecha} ${f2(monto)}`); continue }
  const cat = (cats ?? []).find(x => x.nombre === c.categoria && x.clase === c.clasificacion) ?? (cats ?? []).find(x => x.nombre === c.categoria)
  nuevas.push({
    tenant_id: T, cuenta_id: CU, fecha: f.fecha, tipo, monto, concepto: c.concepto,
    clasificacion: cat?.clase ?? c.clasificacion, categoria_id: cat?.id ?? null, recurrente: false,
  })
}
if (nuevas.length > 0) {
  const { error } = await admin.from('movimientos').insert(nuevas)
  if (error) throw error
}
console.log(`✓ Cargados ${nuevas.length} movimientos`)

// 3. Saldo inicial: lo que había en la cuenta antes del primer traspaso
const { data: todos } = await admin.from('movimientos').select('tipo, monto').eq('cuenta_id', CU)
const neto = (todos ?? []).reduce((s, m) => s + (m.tipo === 'entrada' ? Number(m.monto) : -Number(m.monto)), 0)
const inicial = Math.round((BANCO - neto) * 100) / 100
if (inicial >= 0 && inicial <= 10000) {
  const { error } = await admin.from('cuentas').update({ saldo_inicial: inicial }).eq('id', CU)
  if (error) throw error
  console.log(`✓ Saldo inicial de la cuenta: ${f2(inicial)}`)
} else {
  console.log(`⚠ El saldo inicial calculado (${f2(inicial)}) no es razonable; no lo cambio. Revisemos.`)
}

const { data: cta } = await admin.from('cuentas').select('saldo_inicial').eq('id', CU).single()
const saldo = Number(cta?.saldo_inicial ?? 0) + neto
console.log(`\nSaldo plataforma: ${f2(saldo)}  ·  Banco: ${f2(BANCO)}  ·  Diferencia: ${f2(saldo - BANCO)}`)
