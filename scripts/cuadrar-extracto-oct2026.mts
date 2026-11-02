import { readFileSync } from 'node:fs'
import { createClient } from '@supabase/supabase-js'
import { leerExtracto, clasificar } from '../lib/davibank.ts'

const env = readFileSync('./.env.local', 'utf8')
const get = (k: string) => (env.match(new RegExp('^' + k + '=(.*)$', 'm')) || [])[1]?.trim()
const admin = createClient(get('NEXT_PUBLIC_SUPABASE_URL')!, get('SUPABASE_SERVICE_ROLE_KEY')!)
const T  = 'ab12675f-2cf6-4f10-937c-dc4c70fafe29'
const CU = 'ae440458-7aaa-411e-a485-b9fb817c446a'
const f2 = (n: number) => n.toLocaleString('es-CO', { minimumFractionDigits: 2, maximumFractionDigits: 2 })

const csv = readFileSync('C:/Users/migue/Downloads/MVE_MovimientosCTACTE_31OCT2026.csv', 'utf8')
const extracto = leerExtracto(csv.split(/\r?\n/).map(l => l.split(';')))
const banco = extracto.map(f => ({ f, fecha: f.fecha, tipo: f.credito > 0 ? 'entrada' : 'salida', monto: f.credito || f.debito }))

const { data: db } = await admin.from('movimientos').select('id, fecha, tipo, monto, concepto').eq('cuenta_id', CU).gte('fecha', '2026-09-25')
const libres = (db ?? []).map(m => ({ ...m, monto: Number(m.monto) }))
const { data: cats } = await admin.from('movimiento_categorias').select('id, nombre, clase').eq('tenant_id', T)

// Correcciones puntuales que el cruce automático no empareja solo
async function corregir(fecha: string, monto: number, cambios: Record<string, unknown>, etiqueta: string) {
  const i = libres.findIndex(p => p.fecha === fecha && Math.abs(p.monto - monto) < 0.005)
  if (i < 0) throw new Error(`No encontré ${etiqueta}`)
  const p = libres.splice(i, 1)[0]
  const { error } = await admin.from('movimientos').update(cambios).eq('id', p.id)
  if (error) throw error
  console.log(`✓ ${etiqueta}`)
}
await corregir('2026-11-01', 53080, { fecha: '2026-10-05' }, '4x1000 $53.080: 1 nov → 5 oct')
await corregir('2026-10-05', 265,   { monto: 296.05 },        '4x1000 5 oct: $265 → $296,05')
// Quitar del banco las dos filas que acabamos de cubrir
const cubiertas = [{ fecha: '2026-10-05', monto: 53080 }, { fecha: '2026-10-05', monto: 296.05 }]
let pendientes = banco.filter(b => {
  const i = cubiertas.findIndex(c => c.fecha === b.fecha && Math.abs(c.monto - b.monto) < 0.005)
  if (i >= 0) { cubiertas.splice(i, 1); return false }
  return true
})

// 1) Exactos: no tocar
pendientes = pendientes.filter(b => {
  const i = libres.findIndex(p => p.fecha === b.fecha && p.tipo === b.tipo && Math.abs(p.monto - b.monto) < 0.005)
  if (i >= 0) { libres.splice(i, 1); return false }
  return true
})

// 2) Aproximados (centavos o fecha corrida ±3 días): dejar fecha y monto del banco
const dias = (a: string, b: string) => Math.abs((Date.parse(a) - Date.parse(b)) / 86400000)
const faltan: typeof banco = []
for (const b of pendientes) {
  const i = libres.findIndex(p => p.tipo === b.tipo && Math.abs(p.monto - b.monto) <= 1 && dias(p.fecha, b.fecha) <= 3)
  if (i < 0) { faltan.push(b); continue }
  const p = libres.splice(i, 1)[0]
  const { error } = await admin.from('movimientos').update({ fecha: b.fecha, monto: b.monto }).eq('id', p.id)
  if (error) throw error
  console.log(`✓ ${p.concepto}: ${p.fecha} $${f2(p.monto)} → ${b.fecha} $${f2(b.monto)}`)
}

// 3) Faltantes: cargarlos con las reglas
const filas = faltan.map(b => {
  const c = clasificar(b.f)
  const cat = (cats ?? []).find(x => x.nombre === c.categoria && x.clase === c.clasificacion) ?? (cats ?? []).find(x => x.nombre === c.categoria)
  return {
    tenant_id: T, cuenta_id: CU, fecha: b.fecha, tipo: b.tipo, monto: b.monto,
    concepto: c.concepto, clasificacion: cat?.clase ?? c.clasificacion, categoria_id: cat?.id ?? null, recurrente: false,
  }
})
const { error } = await admin.from('movimientos').insert(filas)
if (error) throw error
console.log(`\n✓ Cargados ${filas.length} movimientos faltantes:`)
for (const r of filas) console.log(`  ${r.fecha} | −${f2(r.monto)} | ${r.clasificacion} | ${(cats ?? []).find(c => c.id === r.categoria_id)?.nombre ?? 'SIN CATEGORÍA'} | ${r.concepto}`)

// Saldo final
const { data: todos } = await admin.from('movimientos').select('tipo, monto').eq('cuenta_id', CU)
const saldo = (todos ?? []).reduce((s, m) => s + (m.tipo === 'entrada' ? Number(m.monto) : -Number(m.monto)), 0)
console.log(`\nSaldo plataforma: ${f2(saldo)}  ·  Banco: ${f2(11942185)}  ·  Diferencia: ${f2(saldo - 11942185)}`)
