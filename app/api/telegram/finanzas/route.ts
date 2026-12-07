/**
 * Webhook del bot de finanzas. Solo obedece llamadas firmadas por Telegram y
 * que vengan del chat configurado (TELEGRAM_FINANZAS_CHAT_ID).
 */
import { alResponder, alTocarBoton, pendientes, saldos } from '@/lib/banco/flujo'
import { ingerir } from '@/lib/banco/ingesta'
import { config, decir, faltantes, firmaWebhook, tg } from '@/lib/banco/telegram'

export const maxDuration = 60

const AYUDA = [
  'Te aviso los movimientos de Davibank de HiFi Market y los cargo en AV CORE con los botones.',
  '',
  'revisar · lee el correo ahora (revisar 7 = últimos 7 días)',
  'pendientes · los que faltan por categoría',
  'saldo · saldo de las cuentas en AV CORE',
  '',
  'Para cambiar el concepto de uno ya registrado, responde a su mensaje.',
].join('\n')

async function alEscribir(msg: any) {
  const texto: string = msg.text
  if (msg.reply_to_message && await alResponder(msg.reply_to_message.message_id, texto)) return
  const t = texto.trim().toLowerCase().replace(/^\//, '')

  const revisar = t.match(/^revisar(?:\s+(\d{1,2}))?$/)
  if (revisar) {
    const r = await ingerir(Math.min(Math.max(Number(revisar[1]) || 2, 1), 30))
    if (!r.nuevos) await decir('Revisé el correo: no hay movimientos nuevos.')
    else if (r.ya_estaba) await decir(`${r.ya_estaba} ya estaban en AV CORE y no los repetí.`)
    return
  }
  if (t === 'pendientes') { if (!await pendientes()) await decir('🎉 No hay pendientes.'); return }
  if (t === 'saldo' || t === 'saldos') { await decir(await saldos()); return }
  await decir(AYUDA)
}

export async function POST(request: Request) {
  if (faltantes().length || request.headers.get('x-telegram-bot-api-secret-token') !== firmaWebhook()) {
    return new Response('forbidden', { status: 403 })
  }
  try {
    const u = await request.json()
    const q = u.callback_query
    const { chatId } = config()
    if (q) {
      let nota = ''
      if (q.message?.chat?.id === chatId) {
        try { nota = await alTocarBoton(q.data ?? '') }
        catch (e) { console.error('[telegram] botón', q.data, e); nota = 'Algo falló, intenta de nuevo' }
      }
      await tg('answerCallbackQuery', { callback_query_id: q.id, text: nota || undefined })
    } else if (u.message?.text && u.message.chat.id === chatId) {
      try { await alEscribir(u.message) }
      catch (e) { console.error('[telegram] mensaje', e); await decir('⚠️ Algo falló, intenta de nuevo.') }
    }
  } catch (e) {
    console.error('[telegram]', e)
  }
  // Siempre 200: si Telegram recibe error, reenvía el mismo mensaje
  return new Response('ok')
}
