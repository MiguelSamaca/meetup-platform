'use client'

import { useState, useTransition } from 'react'
import { generarLlaveAgente, revocarLlaveAgente } from '@/app/actions/agentes'

interface Llave {
  id:           string
  nombre:       string
  prefijo:      string
  activo:       boolean
  created_at:   string
  last_used_at: string | null
}

const fecha = (s: string | null) => s
  ? new Date(s).toLocaleString('es-CO', { dateStyle: 'medium', timeStyle: 'short' })
  : 'Nunca'

export default function LlavesAgente({ llaves, endpoint }: { llaves: Llave[]; endpoint: string }) {
  const [pending, start] = useTransition()
  const [nombre, setNombre] = useState('')
  const [nueva, setNueva]   = useState<string | null>(null)
  const [copiado, setCopiado] = useState(false)
  const [error, setError]   = useState('')

  const comando = nueva
    ? `claude mcp add --transport http avcore ${endpoint} --header "Authorization: Bearer ${nueva}"`
    : ''

  function generar() {
    setError('')
    start(async () => {
      try {
        const r = await generarLlaveAgente(nombre)
        setNueva(r.token); setNombre(''); setCopiado(false)
      } catch (e) { setError(e instanceof Error ? e.message : 'No se pudo generar') }
    })
  }

  function revocar(l: Llave) {
    if (!confirm(`¿Revocar la llave "${l.nombre}"? El agente que la use pierde el acceso de inmediato.`)) return
    start(() => revocarLlaveAgente(l.id))
  }

  return (
    <div className="space-y-6">
      <div className="bg-white rounded-xl border border-gray-200 p-6 space-y-3">
        <h2 className="font-semibold text-gray-800 text-sm uppercase tracking-wide">Nueva llave</h2>
        <div className="flex flex-wrap gap-2">
          <input value={nombre} onChange={e => setNombre(e.target.value)}
            placeholder='Nombre, por ejemplo "Claude de Juan"'
            className="flex-1 min-w-[220px] px-4 py-2.5 border border-gray-300 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-emerald-500" />
          <button onClick={generar} disabled={pending || !nombre.trim()}
            className="px-4 py-2.5 bg-emerald-600 text-white rounded-lg text-sm font-medium hover:bg-emerald-700 disabled:opacity-50">
            {pending ? 'Generando…' : 'Generar llave'}
          </button>
        </div>
        {error && <p className="text-sm text-red-600">{error}</p>}

        {nueva && (
          <div className="rounded-lg border border-amber-300 bg-amber-50 p-4 space-y-2">
            <p className="text-sm font-semibold text-amber-800">
              Copia esto ahora: la llave no se vuelve a mostrar.
            </p>
            <p className="text-xs text-amber-700">
              En la otra cuenta, abre una terminal y pega este comando. Luego, en Claude Code, ya puede pedir cotizaciones.
            </p>
            <pre className="text-xs bg-white border border-amber-200 rounded p-3 whitespace-pre-wrap break-all">{comando}</pre>
            <button onClick={() => { navigator.clipboard?.writeText(comando); setCopiado(true) }}
              className="px-3 py-1.5 border border-amber-300 rounded-lg text-xs font-medium text-amber-800 hover:bg-amber-100">
              {copiado ? '✓ Copiado' : 'Copiar comando'}
            </button>
          </div>
        )}
      </div>

      <div className="bg-white rounded-xl border border-gray-200 overflow-hidden">
        <h2 className="px-6 py-4 font-semibold text-gray-800 text-sm uppercase tracking-wide border-b border-gray-100">
          Llaves ({llaves.length})
        </h2>
        {llaves.length === 0 ? (
          <p className="px-6 py-8 text-center text-sm text-gray-400">Todavía no hay llaves.</p>
        ) : (
          <div className="divide-y divide-gray-100">
            {llaves.map(l => (
              <div key={l.id} className="flex flex-wrap items-center gap-3 px-6 py-3 text-sm">
                <div className="flex-1 min-w-[180px]">
                  <p className={`font-medium ${l.activo ? 'text-gray-800' : 'text-gray-400 line-through'}`}>{l.nombre}</p>
                  <p className="text-xs text-gray-400">
                    {l.prefijo}… · creada {fecha(l.created_at)} · último uso {fecha(l.last_used_at)}
                  </p>
                </div>
                {l.activo
                  ? <button onClick={() => revocar(l)} disabled={pending}
                      className="px-3 py-1.5 border border-red-200 text-red-600 rounded-lg text-xs hover:bg-red-50 disabled:opacity-50">
                      Revocar
                    </button>
                  : <span className="text-xs text-gray-400">Revocada</span>}
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  )
}
