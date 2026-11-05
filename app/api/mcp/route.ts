/**
 * Conector MCP del ERP para agentes externos (Claude Code de otra cuenta).
 * Transporte "Streamable HTTP" sin estado: cada POST trae un mensaje
 * JSON-RPC y la respuesta va como JSON. Se autentica con una llave de
 * /admin/configuracion/agentes en el header Authorization: Bearer avc_...
 *
 * Conectar desde Claude Code:
 *   claude mcp add --transport http avcore https://<dominio>/api/mcp --header "Authorization: Bearer avc_..."
 */
import { NextResponse } from 'next/server'
import { autenticarAgente } from '@/lib/agente/tokens'
import { HERRAMIENTAS, ErrorAgente } from '@/lib/agente/herramientas'

const VERSIONES = ['2025-06-18', '2025-03-26', '2024-11-05']

interface Mensaje { jsonrpc: '2.0'; id?: string | number | null; method?: string; params?: any }

const ok    = (id: Mensaje['id'], result: unknown) => ({ jsonrpc: '2.0', id, result })
const fallo = (id: Mensaje['id'], code: number, message: string) => ({ jsonrpc: '2.0', id: id ?? null, error: { code, message } })

export async function POST(request: Request) {
  const ctx = await autenticarAgente(request.headers.get('authorization'))
  if (!ctx) {
    return NextResponse.json(fallo(null, -32001, 'Llave de agente inválida o revocada'), { status: 401 })
  }

  let cuerpo: Mensaje | Mensaje[]
  try { cuerpo = await request.json() }
  catch { return NextResponse.json(fallo(null, -32700, 'JSON inválido'), { status: 400 }) }

  const baseUrl = new URL(request.url).origin
  const lote = Array.isArray(cuerpo) ? cuerpo : [cuerpo]
  const respuestas = []

  for (const msg of lote) {
    // Notificaciones (sin id): no llevan respuesta
    if (msg.id === undefined || msg.id === null) continue

    switch (msg.method) {
      case 'initialize': {
        const pedida = msg.params?.protocolVersion
        respuestas.push(ok(msg.id, {
          protocolVersion: VERSIONES.includes(pedida) ? pedida : VERSIONES[0],
          capabilities:    { tools: {} },
          serverInfo:      { name: 'avcore-erp', version: '1.0.0' },
          instructions:
            `ERP AV CORE de ${ctx.userNombre}. Trabajas como "${ctx.agente}". ` +
            'Para cotizar: busca el cliente con buscar_contactos (o créalo con crear_contacto), ' +
            'luego crear_cotizacion con sus productos. Precios en COP sin IVA. ' +
            'Confirma con el usuario los precios y cantidades antes de crear o cambiar una cotización.',
        }))
        break
      }
      case 'ping':
        respuestas.push(ok(msg.id, {}))
        break
      case 'tools/list':
        respuestas.push(ok(msg.id, {
          tools: HERRAMIENTAS.map(({ name, description, inputSchema }) => ({ name, description, inputSchema })),
        }))
        break
      case 'tools/call': {
        const h = HERRAMIENTAS.find(t => t.name === msg.params?.name)
        if (!h) { respuestas.push(fallo(msg.id, -32602, `Herramienta desconocida: ${msg.params?.name}`)); break }
        try {
          const resultado = await h.run(ctx, msg.params?.arguments ?? {}, baseUrl)
          respuestas.push(ok(msg.id, { content: [{ type: 'text', text: JSON.stringify(resultado, null, 2) }] }))
        } catch (e) {
          const texto = e instanceof ErrorAgente ? e.message : `Error del ERP: ${e instanceof Error ? e.message : String(e)}`
          if (!(e instanceof ErrorAgente)) console.error('[mcp]', h.name, e)
          respuestas.push(ok(msg.id, { content: [{ type: 'text', text: texto }], isError: true }))
        }
        break
      }
      default:
        respuestas.push(fallo(msg.id, -32601, `Método no soportado: ${msg.method}`))
    }
  }

  if (respuestas.length === 0) return new Response(null, { status: 202 })
  return NextResponse.json(Array.isArray(cuerpo) ? respuestas : respuestas[0])
}

// Sin flujo SSE del servidor: el cliente usa solo POST
export function GET() {
  return new Response(null, { status: 405, headers: { Allow: 'POST' } })
}
