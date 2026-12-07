/**
 * lib/banco/avisos.ts
 * Lee el texto de un correo de Davibank y saca el movimiento. Sin IA: el banco
 * usa formatos fijos. Solo avisa salidas (tarjeta débito, PSE, ScotiaConnect);
 * abonos, comisiones, 4x1000 y retenciones solo salen en el extracto.
 */

export interface Aviso {
  fuente:     'tarjeta' | 'banca_online' | 'scotiaconnect'
  clase:      'compra' | 'pse' | 'pago' | 'traspaso'
  comercio:   string
  monto:      number
  tipoCuenta: 'corriente' | 'ahorros' | null   // la tarjeta no dice de qué cuenta salió
}
export type Lectura = { estado: 'ok'; aviso: Aviso } | { estado: 'ignorado' } | { estado: 'sin_plantilla' }

export function htmlATexto(html: string): string {
  const ENT: Record<string, string> = {
    nbsp: ' ', amp: '&', lt: '<', gt: '>', quot: '"', aacute: 'á', eacute: 'é', iacute: 'í', oacute: 'ó', uacute: 'ú',
    ntilde: 'ñ', Aacute: 'Á', Eacute: 'É', Iacute: 'Í', Oacute: 'Ó', Uacute: 'Ú', Ntilde: 'Ñ',
  }
  return html
    .replace(/<(style|script)[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)))
    .replace(/&([a-zA-Z]+);/g, (e, n) => ENT[n] ?? e)
    .replace(/\s+/g, ' ')
    .trim()
}

/** Deja solo la frase del movimiento, sin el pie de página del banco. */
export function cuerpo(texto: string): string {
  const i = texto.search(/Apreciado\(a\)|Estimado\(a\)/)
  return (i >= 0 ? texto.slice(i) : texto).split(/Si requieres más|Para consultar más/)[0].trim().slice(0, 500)
}

const tipoCuenta = (s: string): Aviso['tipoCuenta'] => /ahorro/i.test(s) ? 'ahorros' : /corriente/i.test(s) ? 'corriente' : null
/** "44,864" o "64,711.80": la coma separa miles */
const montoUS = (s: string) => Number(s.replace(/,/g, ''))
/** "$1.600.000,00": el punto separa miles */
const montoCO = (s: string) => Number(s.replace(/\./g, '').replace(',', '.'))

export function leerAviso(t: string): Lectura {
  if (/transacción no monetaria|siguiente inscripción|activar un usuario/i.test(t)) return { estado: 'ignorado' }

  let m = t.match(/con tu tarjeta .*?Comercio (.+?) Monto \$?\s?([\d,.]+)/i)
  if (m) return ok({ fuente: 'tarjeta', clase: 'compra', comercio: m[1].trim(), monto: montoUS(m[2]), tipoCuenta: null })

  m = t.match(/Banca Online .*?Tipo de Producto (.+?) Producto \d+ Monto en pesos \$?\s?([\d,.]+) Tipo Transacción (.+)$/i)
  if (m) {
    const tipo = m[3].trim()
    return ok({
      fuente: 'banca_online', clase: /PSE/i.test(tipo) ? 'pse' : 'pago', comercio: tipo,
      monto: montoUS(m[2]), tipoCuenta: tipoCuenta(m[1]),
    })
  }

  m = t.match(/transacción monetaria en ScotiaConnect.*?Producto de origen (.+?) Destinatario (.+?) Monto de la transacción \$\s?([\d.,]+) COP Tipo de operación (.+?) Número/i)
  if (m) {
    const propia = /productos propios/i.test(m[4])
    return ok({
      fuente: 'scotiaconnect', clase: propia ? 'traspaso' : /PSE/i.test(m[4]) ? 'pse' : 'pago',
      comercio: m[2].trim(), monto: montoCO(m[3]), tipoCuenta: tipoCuenta(m[1]),
    })
  }
  return { estado: 'sin_plantilla' }
}

const ok = (aviso: Aviso): Lectura => aviso.monto > 0 ? { estado: 'ok', aviso } : { estado: 'sin_plantilla' }

/** Día en Colombia en que llegó el correo (la fecha escrita en el aviso a veces viene en otra zona horaria). */
export const diaBogota = (iso: string) => new Date(iso).toLocaleDateString('en-CA', { timeZone: 'America/Bogota' })

/**
 * Clave para recordar el comercio. null = no se aprende: un retiro, un PSE o
 * un pago sin nombre puede ser cosa distinta cada vez.
 */
export function claveRegla(a: { clase: string; comercio: string }): string | null {
  if (a.clase === 'pse' || a.clase === 'traspaso') return null
  const c = a.comercio.toUpperCase()
  if (/^(DAVI |BE |PAGO)/.test(c)) return null
  if (c.startsWith('FACEBK')) return 'FACEBK'
  return c.replace(/\d{3,}/g, '').replace(/^DLO\*/, '').replace(/[^A-Z0-9*&. ]/g, ' ').replace(/\s+/g, ' ').trim() || null
}

/** Lo que ya sabemos de octubre y noviembre, para sugerir desde el primer día. */
const SUGERENCIAS: [RegExp, { clase: string; categoria: string; concepto: string; cuenta?: 'ahorros' }][] = [
  [/INFORMATICA Y GESTION|SIIGO/i, { clase: 'administrativo', categoria: 'Contabilidad / Legal', concepto: 'Siigo' }],
  [/FACEBK/i,                      { clase: 'operacional', categoria: 'Publicidad', concepto: 'Publicidad Meta' }],
  [/GOOGLE \*?\s?ADS/i,            { clase: 'operacional', categoria: 'Publicidad', concepto: 'Publicidad Google Ads', cuenta: 'ahorros' }],
  [/WORKSPACE/i,                   { clase: 'administrativo', categoria: 'Software y suscripciones', concepto: 'Google Workspace', cuenta: 'ahorros' }],
  [/KOMMO/i,                       { clase: 'administrativo', categoria: 'Software y suscripciones', concepto: 'Kommo CRM', cuenta: 'ahorros' }],
  [/TIDAL/i,                       { clase: 'administrativo', categoria: 'Software y suscripciones', concepto: 'Tidal' }],
  [/ANTHROPIC/i,                   { clase: 'administrativo', categoria: 'Software y suscripciones', concepto: 'Claude (suscripción)' }],
  [/CANVA/i,                       { clase: 'administrativo', categoria: 'Software y suscripciones', concepto: 'Canva' }],
  [/COMCEL|CLARO/i,                { clase: 'operacional', categoria: 'Servicios públicos', concepto: 'Pago Celular HiFi' }],
  [/PERIODO|PSE/i,                 { clase: 'financiero', categoria: 'Impuestos', concepto: 'Pago PSE (DIAN)' }],
]
export const sugerencia = (comercio: string) => SUGERENCIAS.find(([re]) => re.test(comercio))?.[1] ?? null
