import Link from 'next/link'
import { headers } from 'next/headers'
import { createAdminClient } from '@/lib/supabase/admin'
import { getCurrentProfile } from '@/lib/auth'
import LlavesAgente from '@/components/admin/LlavesAgente'

export default async function AgentesPage() {
  const profile = await getCurrentProfile()
  const admin   = createAdminClient()

  const { data: llaves } = await admin
    .from('agente_tokens')
    .select('id, nombre, prefijo, activo, created_at, last_used_at')
    .eq('tenant_id', profile?.tenant_id!)
    .order('created_at', { ascending: false })

  const h        = await headers()
  const host     = h.get('x-forwarded-host') ?? h.get('host') ?? 'localhost:3000'
  const proto    = h.get('x-forwarded-proto') ?? (host.startsWith('localhost') ? 'http' : 'https')
  const endpoint = `${proto}://${host}/api/mcp`

  return (
    <div className="max-w-2xl">
      <div className="mb-6">
        <Link href="/admin/configuracion" className="text-xs text-gray-400 hover:text-gray-600 mb-1 inline-block">← Configuración</Link>
        <h1 className="text-2xl font-bold text-gray-900">Agentes de IA</h1>
        <p className="text-sm text-gray-500 mt-1">
          Una llave deja que un agente (por ejemplo Claude Code en otra cuenta) busque clientes y productos y cree o
          edite cotizaciones de {profile?.tenant_nombre ?? 'tu empresa'} desde el chat. Solo ve esta empresa y todo lo
          que haga queda en la bitácora con el nombre de la llave.
        </p>
      </div>
      <LlavesAgente llaves={llaves ?? []} endpoint={endpoint} />
    </div>
  )
}
