'use server'

import { revalidatePath } from 'next/cache'
import { createAdminClient } from '@/lib/supabase/admin'
import { getCurrentProfile } from '@/lib/auth'
import { logAudit } from '@/lib/audit'
import { generarToken } from '@/lib/agente/tokens'

async function requireAdmin() {
  const profile = await getCurrentProfile()
  if (!profile || profile.rol !== 'admin' || !profile.tenant_id) {
    throw new Error('No autorizado')
  }
  return profile
}

/** Crea una llave para un agente externo. La llave en claro solo se devuelve aquí. */
export async function generarLlaveAgente(nombre: string): Promise<{ token: string }> {
  const profile = await requireAdmin()
  const limpio  = nombre.trim()
  if (!limpio) throw new Error('Ponle un nombre a la llave (por ejemplo "Claude de Juan")')

  const { token, hash, prefijo } = generarToken()
  const admin = createAdminClient()
  const { data, error } = await admin.from('agente_tokens').insert({
    tenant_id:  profile.tenant_id,
    profile_id: profile.id,
    nombre:     limpio,
    token_hash: hash,
    prefijo,
  }).select('id').single()

  if (error) throw new Error(error.message)

  await logAudit({
    tenantId:   profile.tenant_id,
    userId:     profile.id,
    userNombre: profile.nombre,
    accion:     'crear_llave_agente',
    entidad:    'agente_token',
    entidadId:  data.id,
    detalles:   { nombre: limpio, prefijo },
  })

  revalidatePath('/admin/configuracion/agentes')
  return { token }
}

export async function revocarLlaveAgente(id: string) {
  const profile = await requireAdmin()
  const admin   = createAdminClient()

  const { error } = await admin
    .from('agente_tokens')
    .update({ activo: false, revocado_at: new Date().toISOString() })
    .eq('id', id)
    .eq('tenant_id', profile.tenant_id!)

  if (error) throw new Error(error.message)

  await logAudit({
    tenantId:   profile.tenant_id,
    userId:     profile.id,
    userNombre: profile.nombre,
    accion:     'revocar_llave_agente',
    entidad:    'agente_token',
    entidadId:  id,
  })

  revalidatePath('/admin/configuracion/agentes')
}
