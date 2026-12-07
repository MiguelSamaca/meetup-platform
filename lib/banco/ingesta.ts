/**
 * lib/banco/ingesta.ts
 * Lee los correos de Davibank (Gmail vía Composio), guarda los avisos nuevos
 * y los manda a Telegram.
 */
import { createAdminClient } from '@/lib/supabase/admin'
import { cuerpo, diaBogota, htmlATexto, leerAviso } from '@/lib/banco/avisos'
import { cuentaInicial, procesarNuevo, type AvisoFila } from '@/lib/banco/flujo'
import { config, decir } from '@/lib/banco/telegram'

const REMITENTES = ['davibankinforma@davibank.com', 'noreply_scotiaconnect@davibank.com']

interface Correo { messageId: string; messageText?: string; messageTimestamp: string; sender?: string }

async function leerCorreos(dias: number): Promise<Correo[]> {
  const { composioKey, router } = config()
  const out: Correo[] = []
  let pagina: string | undefined
  do {
    const r = await fetch(`https://backend.composio.dev/api/v3.1/tool_router/session/${router}/execute`, {
      method: 'POST',
      headers: { 'x-api-key': composioKey, 'content-type': 'application/json' },
      body: JSON.stringify({
        tool_slug: 'GMAIL_FETCH_EMAILS',
        arguments: {
          query: `(${REMITENTES.map(x => `from:${x}`).join(' OR ')}) newer_than:${dias}d`,
          max_results: 100, verbose: true, include_payload: false, ...(pagina ? { page_token: pagina } : {}),
        },
      }),
    })
    if (!r.ok) throw new Error(`Composio respondió ${r.status}`)
    const j = await r.json()
    if (j.error) throw new Error(`Composio: ${JSON.stringify(j.error).slice(0, 200)}`)
    out.push(...(j.data?.messages ?? []))
    pagina = j.data?.nextPageToken || undefined
  } while (pagina)
  // El buscador de Gmail es flexible: aquí se exige el remitente exacto
  return out
    .filter(m => REMITENTES.some(x => (m.sender ?? '').toLowerCase().includes(x)))
    .sort((a, b) => a.messageTimestamp.localeCompare(b.messageTimestamp))
}

/** El mismo PSE llega por dos correos (Banca Online y ScotiaConnect) con segundos de diferencia. */
async function repetido(tenantId: string, fuente: string, monto: number, recibido: string): Promise<boolean> {
  const t = Date.parse(recibido)
  const { count } = await createAdminClient().from('banco_avisos').select('id', { count: 'exact', head: true })
    .eq('tenant_id', tenantId).eq('monto', monto).neq('fuente', fuente).neq('estado', 'duplicado')
    .gte('recibido_at', new Date(t - 15 * 60000).toISOString()).lte('recibido_at', new Date(t + 15 * 60000).toISOString())
  return !!count
}

export async function ingerir(dias = 2): Promise<Record<string, number>> {
  const { tenantId } = config()
  const admin = createAdminClient()
  const correos = await leerCorreos(dias)
  const { data: conocidos, error } = await admin.from('banco_avisos').select('gmail_id')
    .in('gmail_id', correos.map(c => c.messageId))
  if (error) throw new Error(error.message)
  const vistos = new Set((conocidos ?? []).map(c => c.gmail_id))

  const r: Record<string, number> = { correos: correos.length, nuevos: 0, preguntado: 0, auto: 0, ya_estaba: 0, sin_plantilla: 0 }
  const nuevos: AvisoFila[] = []
  for (const c of correos) {
    if (vistos.has(c.messageId)) continue
    const texto = cuerpo(htmlATexto(c.messageText ?? ''))
    const l = leerAviso(texto)
    const fila: Record<string, unknown> = {
      tenant_id: tenantId, gmail_id: c.messageId, recibido_at: c.messageTimestamp, texto,
      estado: l.estado === 'ok' ? 'nuevo' : l.estado,
    }
    if (l.estado === 'ok') {
      const v = l.aviso
      Object.assign(fila, {
        fuente: v.fuente, clase_aviso: v.clase, comercio: v.comercio, monto: v.monto, fecha: diaBogota(c.messageTimestamp),
        cuenta_id: await cuentaInicial(tenantId, v.tipoCuenta, v.comercio, v.clase),
        ...(v.fuente !== 'tarjeta' && await repetido(tenantId, v.fuente, v.monto, c.messageTimestamp) ? { estado: 'duplicado' } : {}),
      })
    }
    const { data, error } = await admin.from('banco_avisos').insert(fila).select('*').single()
    if (error) { console.error('[banco]', c.messageId, error.message); continue }   // otra lectura lo guardó primero
    if (data.estado === 'nuevo') nuevos.push(data)
    if (data.estado === 'sin_plantilla') {
      r.sin_plantilla++
      await decir(`⚠️ Llegó un correo de Davibank que no supe leer:\n\n${texto.slice(0, 300)}`)
    }
  }

  // Los que quedaron "nuevo" porque Telegram falló se reintentan
  const { data: atrasados } = await admin.from('banco_avisos').select('*').eq('tenant_id', tenantId).eq('estado', 'nuevo').order('recibido_at')
  const lista = (atrasados ?? []) as AvisoFila[]
  r.nuevos = nuevos.length
  if (lista.length > 1) {
    const total = lista.reduce((s, a) => s + Number(a.monto), 0)
    await decir(`🏦 HiFi Market: ${lista.length} movimientos nuevos en Davibank por $${Math.round(total).toLocaleString('es-CO')}`)
  }
  for (const a of lista) {
    try { r[await procesarNuevo(a)]++ } catch (e) { console.error('[banco] aviso', a.seq, e) }
  }
  return r
}
