/**
 * Guarda en Vercel las variables del bot de Telegram que avisa los movimientos
 * de Davibank. No imprime ni guarda en disco ninguna clave.
 *
 * Uso (desde la carpeta del proyecto):  node scripts/configurar-bot-banco.mjs
 */
import { createInterface } from 'node:readline/promises'
import { randomBytes } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { homedir } from 'node:os'
import { join } from 'node:path'

const TENANT_HIFI = 'ab12675f-2cf6-4f10-937c-dc4c70fafe29'

// Composio: se toma de la conexión composio-hifi que ya usa Claude Code
const mcp = JSON.parse(readFileSync(join(homedir(), '.claude.json'), 'utf8')).mcpServers?.['composio-hifi']
const router = mcp?.url?.match(/trs_[A-Za-z0-9_-]+/)?.[0]
const composio = mcp?.headers?.['x-api-key']
if (!router || !composio) { console.error('No encontré composio-hifi en ~/.claude.json'); process.exit(1) }

const rl = createInterface({ input: process.stdin, output: process.stdout })
const token = (await rl.question('Pega el token que te dio BotFather: ')).trim()
const chat = (await rl.question('Tu ID de chat de Telegram: ')).trim()
rl.close()

const yo = await fetch(`https://api.telegram.org/bot${token}/getMe`).then(r => r.json()).catch(() => null)
if (!yo?.ok) { console.error('Telegram no reconoce ese token. Cópialo completo de BotFather.'); process.exit(1) }
if (!/^\d+$/.test(chat)) { console.error('El ID de chat son solo números.'); process.exit(1) }
console.log(`\nBot: @${yo.result.username}`)

const vars = {
  TELEGRAM_FINANZAS_TOKEN: token, TELEGRAM_FINANZAS_CHAT_ID: chat, BANCO_TENANT_ID: TENANT_HIFI,
  COMPOSIO_API_KEY: composio, COMPOSIO_HIFI_ROUTER: router, CRON_SECRET: randomBytes(32).toString('hex'),
}
for (const [k, v] of Object.entries(vars)) {
  spawnSync('vercel', ['env', 'rm', k, 'production', '--yes'], { shell: true, stdio: 'ignore' })
  const r = spawnSync('vercel', ['env', 'add', k, 'production'], { shell: true, input: v, encoding: 'utf8' })
  console.log(r.status === 0 ? `✓ ${k}` : `✗ ${k}: ${(r.stderr || '').split('\n').find(l => /error/i.test(l)) ?? 'falló'}`)
  if (r.status !== 0) process.exit(1)
}

const saludo = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
  method: 'POST', headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ chat_id: Number(chat), text: '✅ Conectado. Aquí te aviso los movimientos de Davibank de HiFi Market.' }),
}).then(r => r.json())
console.log(saludo.ok ? '\nListo: te llegó un mensaje de prueba en Telegram.' : `\n⚠️ Las claves quedaron, pero el bot no te pudo escribir. Ábrelo en Telegram (@${yo.result.username}) y toca Iniciar.`)
