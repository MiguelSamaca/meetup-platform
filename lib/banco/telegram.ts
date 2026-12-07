/**
 * lib/banco/telegram.ts
 * Configuración del bot de finanzas y llamadas mínimas a Telegram.
 * Todo sale de variables de entorno de Vercel (el repositorio es público).
 */
import { createHash } from 'node:crypto'

const env = (k: string) => (process.env[k] ?? '').trim()

export const config = () => ({
  tenantId:    env('BANCO_TENANT_ID'),
  chatId:      Number(env('TELEGRAM_FINANZAS_CHAT_ID')),
  token:       env('TELEGRAM_FINANZAS_TOKEN'),
  composioKey: env('COMPOSIO_API_KEY'),
  router:      env('COMPOSIO_HIFI_ROUTER'),
})

/** Nombres de las variables que faltan (vacío = todo listo). */
export function faltantes(): string[] {
  return ['BANCO_TENANT_ID', 'TELEGRAM_FINANZAS_CHAT_ID', 'TELEGRAM_FINANZAS_TOKEN', 'COMPOSIO_API_KEY', 'COMPOSIO_HIFI_ROUTER', 'CRON_SECRET']
    .filter(k => !env(k))
}

/** Firma que Telegram manda en cada llamada: sin ella el webhook no responde. */
export const firmaWebhook = () =>
  createHash('sha256').update(`webhook|${env('CRON_SECRET')}|${env('TELEGRAM_FINANZAS_TOKEN')}`).digest('hex')

export async function tg(metodo: string, body: Record<string, unknown>): Promise<any> {
  const r = await fetch(`https://api.telegram.org/bot${config().token}/${metodo}`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  })
  const j = await r.json()
  if (!j.ok) console.error(`[telegram] ${metodo}:`, j.description)
  return j
}

export const decir = (text: string) => tg('sendMessage', { chat_id: config().chatId, text })

export type Boton = [texto: string, dato: string]
export const teclado = (filas: Boton[][]) => ({
  inline_keyboard: filas.map(f => f.map(([text, callback_data]) => ({ text, callback_data }))),
})
export const dePares = <T,>(xs: T[], n = 2): T[][] =>
  Array.from({ length: Math.ceil(xs.length / n) }, (_, i) => xs.slice(i * n, i * n + n))
