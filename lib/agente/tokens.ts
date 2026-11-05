/**
 * lib/agente/tokens.ts
 * Llaves de acceso para agentes externos (Claude Code de otra cuenta, etc.).
 * Formato: avc_<43 caracteres base64url>. En la base solo queda el SHA-256.
 */
import { createHash, randomBytes } from 'node:crypto'
import { createAdminClient } from '@/lib/supabase/admin'

export interface AgenteCtx {
  tokenId:   string
  tenantId:  string
  userId:    string
  userNombre: string
  agente:    string      // nombre de la llave, p. ej. "Claude de Juan"
}

export const hashToken = (token: string) => createHash('sha256').update(token).digest('hex')

export function generarToken() {
  const token = `avc_${randomBytes(32).toString('base64url')}`
  return { token, hash: hashToken(token), prefijo: token.slice(0, 10) }
}

/** Valida el header Authorization: Bearer <llave>. Devuelve null si no sirve. */
export async function autenticarAgente(authorization: string | null): Promise<AgenteCtx | null> {
  const token = authorization?.match(/^Bearer\s+(avc_[A-Za-z0-9_-]{20,})$/)?.[1]
  if (!token) return null

  const admin = createAdminClient()
  const { data } = await admin
    .from('agente_tokens')
    .select('id, tenant_id, nombre, activo, profiles(id, nombre, rol, activo, tenant_id), tenants(activo)')
    .eq('token_hash', hashToken(token))
    .maybeSingle()

  if (!data || !data.activo) return null
  const perfil = data.profiles as unknown as { id: string; nombre: string; rol: string; activo: boolean; tenant_id: string } | null
  const tenant = data.tenants as unknown as { activo: boolean } | null
  // El usuario dueño debe seguir siendo admin activo del mismo tenant
  if (!perfil || perfil.rol !== 'admin' || perfil.activo === false || perfil.tenant_id !== data.tenant_id) return null
  if (tenant && tenant.activo === false) return null

  await admin.from('agente_tokens').update({ last_used_at: new Date().toISOString() }).eq('id', data.id)

  return {
    tokenId:    data.id,
    tenantId:   data.tenant_id,
    userId:     perfil.id,
    userNombre: perfil.nombre,
    agente:     data.nombre,
  }
}
