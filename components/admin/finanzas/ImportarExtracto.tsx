'use client'

import { useState, useTransition } from 'react'
import { fmt } from '@/lib/format'
import { textoAFilas } from '@/lib/davibank'
import { previsualizarExtracto, importarExtracto, type FilaPreview } from '@/app/actions/extracto'

interface Cuenta    { id: string; nombre: string }
interface Categoria { id: string; nombre: string; clase: string }
interface Proyecto  { id: string; nombre: string }
interface Venta     { id: string; label: string }

const CLASES = [
  { v: 'operacional', l: 'Operacional' }, { v: 'ventas', l: 'Ventas' },
  { v: 'administrativo', l: 'Administrativo' }, { v: 'financiero', l: 'Financiero' },
  { v: 'proyecto', l: 'Proyecto' }, { v: 'traspaso', l: 'Traspaso (no se importa)' }, { v: 'otro', l: 'Otro' },
]

/** Fila del .xlsx → valores simples (las fechas pasan a YYYY-MM-DD). */
function celda(v: unknown): string | number {
  if (v instanceof Date) {
    return `${v.getFullYear()}-${String(v.getMonth() + 1).padStart(2, '0')}-${String(v.getDate()).padStart(2, '0')}`
  }
  return typeof v === 'number' ? v : String(v ?? '')
}

export default function ImportarExtracto({
  cuentas, categorias, proyectos, ventas,
}: {
  cuentas: Cuenta[]; categorias: Categoria[]; proyectos: Proyecto[]; ventas: Venta[]
}) {
  const [pending, start] = useTransition()
  const [texto, setTexto]     = useState('')
  const [filas, setFilas]     = useState<(FilaPreview & { incluir: boolean })[]>([])
  const [cuentaId, setCuenta] = useState(cuentas[0]?.id ?? '')
  const [msg, setMsg]         = useState('')

  function previsualizar(crudas: (string | number)[][]) {
    setMsg('')
    start(async () => {
      const r = await previsualizarExtracto(crudas)
      setFilas(r.filas.map(f => ({ ...f, incluir: !f.duplicado && f.clasificacion !== 'traspaso' })))
      if (r.cuentaSugerida) setCuenta(r.cuentaSugerida)
      if (r.filas.length === 0) setMsg('No encontré movimientos. Copia las filas del Excel incluyendo la columna de fecha.')
    })
  }

  async function leerArchivo(file: File) {
    const XLSX = await import('xlsx')
    const wb = XLSX.read(await file.arrayBuffer(), { type: 'array', cellDates: true })
    const ws = wb.Sheets[wb.SheetNames[0]]
    const rows = XLSX.utils.sheet_to_json<unknown[]>(ws, { header: 1, raw: true, defval: '' })
    previsualizar(rows.map(r => r.map(celda)))
  }

  function editar(i: number, patch: Partial<FilaPreview & { incluir: boolean }>) {
    setFilas(fs => fs.map((f, j) => j === i ? { ...f, ...patch } : f))
  }

  function importar() {
    const elegidas = filas.filter(f => f.incluir)
    start(async () => {
      const r = await importarExtracto(cuentaId, elegidas)
      setMsg(`✓ Importados ${r.insertados} movimiento(s)${r.omitidos ? ` · ${r.omitidos} ya existían y se omitieron` : ''}.`)
      setFilas([]); setTexto('')
    })
  }

  const elegidas = filas.filter(f => f.incluir)
  const totEnt = elegidas.filter(f => f.tipo === 'entrada').reduce((s, f) => s + f.monto, 0)
  const totSal = elegidas.filter(f => f.tipo === 'salida').reduce((s, f) => s + f.monto, 0)
  const nDup   = filas.filter(f => f.duplicado).length
  const nRev   = filas.filter(f => f.revisar && !f.duplicado).length

  return (
    <details className="bg-white rounded-2xl border border-gray-200 overflow-hidden group">
      <summary className="px-5 py-3 cursor-pointer list-none flex items-center gap-2 text-sm font-bold text-gray-800">
        <span className="text-gray-400 text-xs transition-transform group-open:rotate-90">▶</span>
        📥 Importar extracto Davibank
      </summary>

      <div className="px-5 pb-5 space-y-4">
        <p className="text-xs text-gray-500">
          Copia las filas del Excel del banco (con o sin encabezados) y pégalas aquí, o sube el archivo.
          Se clasifican solas; revisa y confirma antes de guardar. Lo que ya esté cargado se marca como duplicado.
        </p>

        {filas.length === 0 && (
          <>
            <textarea value={texto} onChange={e => setTexto(e.target.value)} rows={5}
              placeholder="Pega aquí las filas del extracto…"
              className="w-full px-3 py-2 border border-gray-300 rounded-lg text-xs font-mono focus:outline-none focus:ring-2 focus:ring-blue-500" />
            <div className="flex flex-wrap items-center gap-3">
              <button onClick={() => previsualizar(textoAFilas(texto))} disabled={pending || !texto.trim()}
                className="px-4 py-2 bg-blue-600 text-white rounded-lg text-sm font-medium hover:bg-blue-700 disabled:opacity-50">
                {pending ? 'Leyendo…' : 'Previsualizar'}
              </button>
              <label className="px-4 py-2 border border-gray-300 rounded-lg text-sm text-gray-600 hover:bg-gray-50 cursor-pointer">
                Subir Excel
                <input type="file" accept=".xlsx,.xls,.csv" className="hidden"
                  onChange={e => { const f = e.target.files?.[0]; if (f) leerArchivo(f); e.target.value = '' }} />
              </label>
            </div>
          </>
        )}

        {msg && <p className="text-sm font-medium text-emerald-700">{msg}</p>}

        {filas.length > 0 && (
          <>
            <div className="flex flex-wrap items-center gap-3 text-sm">
              <label className="text-xs text-gray-500">Cuenta:</label>
              <select value={cuentaId} onChange={e => setCuenta(e.target.value)}
                className="px-3 py-1.5 border border-gray-300 rounded-lg text-sm">
                {cuentas.map(c => <option key={c.id} value={c.id}>{c.nombre}</option>)}
              </select>
              <span className="text-xs text-gray-500">
                {filas.length} filas · {elegidas.length} a importar
                {nDup > 0 && <> · <span className="text-gray-400">{nDup} duplicadas</span></>}
                {nRev > 0 && <> · <span className="text-amber-600">{nRev} por revisar</span></>}
              </span>
            </div>

            <div className="overflow-x-auto border border-gray-200 rounded-xl">
              <table className="w-full text-xs min-w-[980px]">
                <thead className="bg-gray-50 text-gray-500">
                  <tr>
                    <th className="px-2 py-2 w-8"></th>
                    <th className="px-2 py-2 text-left">Fecha</th>
                    <th className="px-2 py-2 text-left">Banco</th>
                    <th className="px-2 py-2 text-right">Monto</th>
                    <th className="px-2 py-2 text-left">Concepto</th>
                    <th className="px-2 py-2 text-left">Clasificación</th>
                    <th className="px-2 py-2 text-left">Categoría</th>
                    <th className="px-2 py-2 text-left">Proyecto / Venta</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-gray-100">
                  {filas.map((f, i) => (
                    <tr key={i} className={f.duplicado ? 'bg-gray-50 text-gray-400' : f.revisar ? 'bg-amber-50/50' : ''}>
                      <td className="px-2 py-1.5 text-center">
                        <input type="checkbox" checked={f.incluir} onChange={e => editar(i, { incluir: e.target.checked })} />
                      </td>
                      <td className="px-2 py-1.5 whitespace-nowrap">
                        {f.fecha.slice(8, 10)}/{f.fecha.slice(5, 7)}
                        {f.duplicado && <span className="block text-[10px]">ya cargado</span>}
                        {f.gemelo_id && <span className="block text-[10px] text-blue-600">ya por Telegram</span>}
                        {!f.duplicado && !f.gemelo_id && f.revisar && <span className="block text-[10px] text-amber-600">revisar</span>}
                      </td>
                      <td className="px-2 py-1.5 max-w-[200px]">
                        <p className="truncate" title={f.descripcion}>{f.descripcion}</p>
                        {f.detalle && <p className="truncate text-gray-400" title={f.detalle}>{f.detalle}</p>}
                      </td>
                      <td className={`px-2 py-1.5 text-right font-semibold whitespace-nowrap ${f.tipo === 'entrada' ? 'text-emerald-600' : 'text-red-600'}`}>
                        {f.tipo === 'entrada' ? '+' : '−'}${f.monto.toLocaleString('es-CO', { maximumFractionDigits: 2 })}
                      </td>
                      <td className="px-2 py-1.5">
                        <input value={f.concepto} onChange={e => editar(i, { concepto: e.target.value })}
                          className="w-full min-w-[160px] px-2 py-1 border border-gray-200 rounded" />
                      </td>
                      <td className="px-2 py-1.5">
                        <select value={f.clasificacion} onChange={e => editar(i, { clasificacion: e.target.value, categoria_id: null })}
                          className="px-1 py-1 border border-gray-200 rounded">
                          {CLASES.map(c => <option key={c.v} value={c.v}>{c.l}</option>)}
                        </select>
                      </td>
                      <td className="px-2 py-1.5">
                        <select value={f.categoria_id ?? ''} onChange={e => editar(i, { categoria_id: e.target.value || null })}
                          className="px-1 py-1 border border-gray-200 rounded max-w-[160px]">
                          <option value="">— Sin categoría —</option>
                          {categorias.filter(c => c.clase === f.clasificacion || c.clase === 'otro')
                            .map(c => <option key={c.id} value={c.id}>{c.nombre}</option>)}
                        </select>
                      </td>
                      <td className="px-2 py-1.5">
                        <select value={f.asociado} onChange={e => editar(i, { asociado: e.target.value })}
                          className="px-1 py-1 border border-gray-200 rounded max-w-[170px]">
                          <option value="">— Ninguno —</option>
                          {proyectos.length > 0 && <optgroup label="Proyectos">
                            {proyectos.map(p => <option key={p.id} value={`p:${p.id}`}>{p.nombre}</option>)}
                          </optgroup>}
                          {ventas.length > 0 && <optgroup label="Ventas directas">
                            {ventas.map(v => <option key={v.id} value={`v:${v.id}`}>{v.label}</option>)}
                          </optgroup>}
                        </select>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>

            <div className="flex flex-wrap items-center justify-between gap-3">
              <p className="text-xs text-gray-500">
                Entradas <span className="font-semibold text-emerald-600">+${fmt(totEnt)}</span> ·
                Salidas <span className="font-semibold text-red-600">−${fmt(totSal)}</span>
              </p>
              <div className="flex gap-2">
                <button onClick={() => { setFilas([]); setMsg('') }} className="px-4 py-2 text-sm text-gray-500">Cancelar</button>
                <button onClick={importar} disabled={pending || elegidas.length === 0 || !cuentaId}
                  className="px-4 py-2 bg-emerald-600 text-white rounded-lg text-sm font-medium hover:bg-emerald-700 disabled:opacity-50">
                  {pending ? 'Importando…' : `Importar ${elegidas.length} movimiento(s)`}
                </button>
              </div>
            </div>
          </>
        )}
      </div>
    </details>
  )
}
