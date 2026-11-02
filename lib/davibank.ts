/**
 * lib/davibank.ts
 * Lectura del extracto de Davibank (copiado de Excel o .xlsx) y reglas de
 * clasificación automática de movimientos.
 *
 * Las reglas recogen las convenciones acordadas para HIFI MARKET:
 *  - Cargos del banco (4x1000, banca virtual, recaudo, Credibanco) → Financiero / Comisiones bancarias
 *  - Retenciones y pagos a la DIAN                                  → Financiero / Impuestos
 *  - Las comisiones vienen SEPARADAS de su IVA (no se suman)
 *  - Pago de proveedores                                            → Ventas / Pago a proveedor
 *  - Abonos de clientes                                             → Ventas / Venta de productos
 * Para agregar una regla nueva, añádela a REGLAS (gana la primera que coincida).
 */

export interface FilaExtracto {
  tipoCuenta:     string        // "Cuenta Corriente" | "Cuenta de Ahorros"
  fecha:          string        // YYYY-MM-DD
  descripcion:    string
  debito:         number
  credito:        number
  identificacion: string
  factura:        string
  adicional:      string
}

export interface Clasificacion {
  clasificacion: string
  categoria:     string | null   // nombre de la categoría
  concepto:      string
  revisar:       boolean         // true = ninguna regla segura, conviene mirarla
  pistaCliente:  string | null   // nombre de cliente para asociar la venta
}

/* ── Utilidades de lectura ────────────────────────────────── */

function limpio(v: unknown) {
  return String(v ?? '').replace(/\s+/g, ' ').trim()
}

/** "$ 1.730,00" → 1730 · "$ -" → 0 · 1730.5 (número) → 1730.5 */
export function parseMonto(v: unknown): number {
  if (typeof v === 'number') return Math.abs(v)
  let s = String(v ?? '').replace(/[$\s]/g, '')
  if (!s || s === '-') return 0
  if (s.includes(',')) s = s.replace(/\./g, '').replace(',', '.')
  else if (!/^\d+\.\d{1,2}$/.test(s)) s = s.replace(/\./g, '')
  const n = parseFloat(s)
  return isNaN(n) ? 0 : Math.abs(n)
}

/** "30/10/2026" (día/mes/año) → "2026-10-30". También acepta YYYY-MM-DD y serial de Excel. */
export function parseFecha(v: unknown): string | null {
  if (typeof v === 'number' && v > 20000) {
    const d = new Date(Math.round((v - 25569) * 86400 * 1000))
    return d.toISOString().slice(0, 10)
  }
  const s = limpio(v)
  let m = s.match(/^(\d{4})-(\d{2})-(\d{2})/)
  if (m) return `${m[1]}-${m[2]}-${m[3]}`
  m = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})/)
  if (m) return `${m[3]}-${m[2].padStart(2, '0')}-${m[1].padStart(2, '0')}`
  return null
}

function claveEncabezado(h: unknown) {
  return String(h ?? '').normalize('NFD').replace(/[^a-zA-Z]/g, '').toLowerCase()
}

/**
 * Convierte filas crudas (texto pegado de Excel o filas de un .xlsx) en filas
 * del extracto. Si hay fila de encabezados la usa; si no, asume el orden
 * estándar de Davibank.
 */
export function leerExtracto(filas: (string | number)[][]): FilaExtracto[] {
  let col = { tipo: 0, fecha: 2, desc: 4, deb: 5, cred: 6, ident: 7, fact: 8, adic: 9 }
  let inicio = 0

  const iEnc = filas.findIndex(f => {
    const k = f.map(claveEncabezado).join('|')
    return k.includes('fecha') && k.includes('descrip')
  })
  if (iEnc >= 0) {
    const h = filas[iEnc].map(claveEncabezado)
    const idx = (p: (k: string) => boolean, def: number) => { const i = h.findIndex(p); return i >= 0 ? i : def }
    col = {
      tipo:  idx(k => k.includes('tipocuenta'), 0),
      fecha: idx(k => k === 'fecha' || k.startsWith('fecha'), 2),
      desc:  idx(k => k.includes('descrip'), 4),
      deb:   idx(k => k.includes('valor') && k.includes('bito'), 5),
      cred:  idx(k => k.includes('valor') && k.includes('dito'), 6),
      ident: idx(k => k.includes('identific'), 7),
      fact:  idx(k => k.includes('factura'), 8),
      adic:  idx(k => k.includes('adicional'), 9),
    }
    inicio = iEnc + 1
  }

  const out: FilaExtracto[] = []
  for (const f of filas.slice(inicio)) {
    const fecha = parseFecha(f[col.fecha])
    if (!fecha) continue
    const debito  = parseMonto(f[col.deb])
    const credito = parseMonto(f[col.cred])
    if (debito === 0 && credito === 0) continue
    out.push({
      tipoCuenta:     limpio(f[col.tipo]),
      fecha,
      descripcion:    limpio(f[col.desc]),
      debito,
      credito,
      identificacion: limpio(f[col.ident]),
      factura:        limpio(f[col.fact]),
      adicional:      limpio(f[col.adic]),
    })
  }
  return out
}

/** Texto pegado de Excel (columnas separadas por tabulador) → filas crudas. */
export function textoAFilas(texto: string): string[][] {
  return texto.split(/\r?\n/).filter(l => l.trim()).map(l => l.split('\t'))
}

/* ── Reglas de clasificación ──────────────────────────────── */

interface Regla {
  si:            (f: FilaExtracto, todo: string) => boolean
  clasificacion: string
  categoria:     string | null
  concepto?:     (f: FilaExtracto) => string
}

const has = (txt: string, re: RegExp) => re.test(txt)

/** Nombre del cliente en textos como "PAGO DE CLIENTE - Victor David" o "Commision de Venta Victor David". */
function pistaCliente(f: FilaExtracto): string | null {
  const t = `${f.identificacion} ${f.adicional}`
  const m = t.match(/pago de cliente\s*-\s*(.+)/i) ?? t.match(/de venta\s+(.+)/i)
  if (m) return limpio(m[1])
  if (/pago de proveedores/i.test(f.descripcion) && f.adicional) return f.adicional
  return null
}

const REGLAS: Regla[] = [
  // Impuestos
  { si: (_, t) => has(t, /DB RETENC|DB RTEICA|RETENCI[OÓ]N|RETENCIONES|DIAN|A[ÑN]O:\s*\d{4}\s*PERIODO/i),
    clasificacion: 'financiero', categoria: 'Impuestos' },

  // Cargos del banco
  { si: f => has(f.descripcion, /Imp\/Transacciones financieras/i),
    clasificacion: 'financiero', categoria: 'Comisiones bancarias', concepto: () => 'Imp/Transacciones financieras' },
  { si: f => has(f.descripcion, /Com\.IVA Mes B\.Vir/i),
    clasificacion: 'financiero', categoria: 'Comisiones bancarias', concepto: () => 'Com.IVA Mes B.Vir' },
  { si: f => has(f.descripcion, /Com\.Mes B\.Virtual/i),
    clasificacion: 'financiero', categoria: 'Comisiones bancarias', concepto: () => 'Com.Mes B.Virtual' },
  { si: f => has(f.descripcion, /COMIS_COMP_INT/i),
    clasificacion: 'financiero', categoria: 'Comisiones bancarias',
    concepto: f => {
      const comercio = f.descripcion.match(/COMIS_COMP_INT_TD_([A-Z]+)/i)?.[1]?.toUpperCase()
      const nombre = comercio === 'FACEBK' || /facebook|meta/i.test(f.identificacion) ? 'Meta'
        : comercio === 'GOOGLE' ? 'Google' : comercio === 'KOMMO' ? 'Kommo' : comercio ?? ''
      return `Comisión compra internacional tarjeta${nombre ? ` (${nombre})` : ''}`
    } },
  // Traspasos entre cuentas propias: se registran como par con "Traspaso entre cuentas"
  { si: f => has(f.descripcion, /TRAN\.FON/i),
    clasificacion: 'traspaso', categoria: null, concepto: () => 'Traspaso entre cuentas' },
  // Rendimientos de la cuenta de ahorros
  { si: f => f.credito > 0 && has(f.descripcion, /PAGO DE INTERESES/i),
    clasificacion: 'financiero', categoria: 'Rendimientos financieros', concepto: () => 'Intereses cuenta de ahorros' },
  { si: (_, t) => has(t, /credibanco|creditbanco/i),
    clasificacion: 'financiero', categoria: 'Comisiones bancarias', concepto: () => 'CREDITBANCO' },
  { si: f => has(f.descripcion, /COM\.POR RECAUDO|DEBITO IVA CONV CASH|DB COMISI|COMISI[OÓ]N/i),
    clasificacion: 'financiero', categoria: 'Comisiones bancarias' },

  // Gastos operativos
  { si: (_, t) => has(t, /celular/i),
    clasificacion: 'operacional', categoria: 'Servicios públicos', concepto: () => 'Pago Celular HiFi' },
  { si: (_, t) => has(t, /facebook|meta ads|facebk/i),
    clasificacion: 'operacional', categoria: 'Publicidad', concepto: () => 'Publicidad Meta' },
  { si: (_, t) => has(t, /google\s*\*?\s*ads|google ads|ads google/i),
    clasificacion: 'operacional', categoria: 'Publicidad', concepto: () => 'Publicidad Google Ads' },
  { si: (_, t) => has(t, /kommo/i),
    clasificacion: 'administrativo', categoria: 'Software y suscripciones', concepto: () => 'Kommo CRM' },
  { si: (_, t) => has(t, /workspace/i),
    clasificacion: 'administrativo', categoria: 'Software y suscripciones', concepto: () => 'Google Workspace' },
  { si: (_, t) => has(t, /juan abril|servicios de juan/i),
    clasificacion: 'operacional', categoria: 'Nómina', concepto: () => 'PAGO SERVICIOS JUAN' },
  { si: (_, t) => has(t, /transporte|flete/i),
    clasificacion: 'operacional', categoria: 'Transporte / Logística' },
  { si: (_, t) => has(t, /siigo/i),
    clasificacion: 'administrativo', categoria: 'Contabilidad / Legal', concepto: () => 'Siigo' },
  { si: (_, t) => has(t, /canva/i),
    clasificacion: 'administrativo', categoria: 'Software y suscripciones', concepto: () => 'Canva' },

  // Ventas
  { si: f => has(f.descripcion, /pago de proveedores/i),
    clasificacion: 'ventas', categoria: 'Pago a proveedor',
    concepto: f => f.factura || f.identificacion || 'Pago a proveedor' },
  { si: f => f.credito > 0 && has(`${f.descripcion} ${f.identificacion}`, /ABONO|PAGO DE CLIENTE/i),
    clasificacion: 'ventas', categoria: 'Venta de productos',
    concepto: f => { const c = pistaCliente(f); return c ? `Venta ${c}` : 'Venta' } },
]

export function clasificar(f: FilaExtracto): Clasificacion {
  const todo = `${f.descripcion} ${f.identificacion} ${f.factura} ${f.adicional}`
  const pista = pistaCliente(f)
  const regla = REGLAS.find(r => r.si(f, todo))

  if (regla) {
    let concepto = regla.concepto ? regla.concepto(f) : f.descripcion
    // Comisiones/retenciones de una venta con tarjeta: dejar el cliente en el concepto
    if (regla.clasificacion === 'financiero' && pista && !/Imp\/Transacciones/i.test(concepto)) {
      concepto = `${concepto}  ${pista}`
    }
    return { clasificacion: regla.clasificacion, categoria: regla.categoria, concepto, revisar: false, pistaCliente: pista }
  }

  // Sin regla: entradas como venta y salidas como operacional, marcadas para revisar
  return f.credito > 0
    ? { clasificacion: 'ventas', categoria: 'Venta de productos', concepto: f.identificacion || f.descripcion, revisar: true, pistaCliente: pista }
    : { clasificacion: 'operacional', categoria: null, concepto: f.identificacion || f.descripcion, revisar: true, pistaCliente: pista }
}
