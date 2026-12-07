/**
 * Lee los correos de Davibank y pregunta por Telegram. Vercel Cron lo llama dos
 * veces al día (vercel.json: 12 m. y 9 p. m. de Colombia). También deja
 * registrado el webhook del bot, así no hay que configurarlo a mano.
 */
import { NextRequest, NextResponse } from 'next/server'
import { ingerir } from '@/lib/banco/ingesta'
import { decir, faltantes, firmaWebhook, tg } from '@/lib/banco/telegram'

export const maxDuration = 60

export async function GET(req: NextRequest) {
  const secreto = process.env.CRON_SECRET?.trim()
  if (!secreto || req.headers.get('authorization') !== `Bearer ${secreto}`) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  }
  const faltan = faltantes()
  if (faltan.length) return NextResponse.json({ error: `Faltan variables: ${faltan.join(', ')}` }, { status: 500 })

  const host = process.env.VERCEL_PROJECT_PRODUCTION_URL
  if (host) {
    await tg('setWebhook', {
      url: `https://${host}/api/telegram/finanzas`, secret_token: firmaWebhook(), allowed_updates: ['message', 'callback_query'],
    })
  }
  const dias = Math.min(Math.max(Number(req.nextUrl.searchParams.get('dias')) || 2, 1), 30)
  try {
    return NextResponse.json(await ingerir(dias))
  } catch (e) {
    const error = e instanceof Error ? e.message : String(e)
    console.error('[banco] ingesta', error)
    await decir(`⚠️ No pude leer los correos de Davibank: ${error}`)
    return NextResponse.json({ error }, { status: 500 })
  }
}
