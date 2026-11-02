'use client'

import { useFormStatus } from 'react-dom'

/** Botón de envío que se desactiva mientras el formulario se guarda (evita registros duplicados por doble clic). */
export default function SubmitButton({
  children, pendingText = 'Guardando…', className = '',
}: {
  children: React.ReactNode; pendingText?: string; className?: string
}) {
  const { pending } = useFormStatus()
  return (
    <button type="submit" disabled={pending} aria-disabled={pending}
      className={`${className} disabled:opacity-60 disabled:cursor-not-allowed`}>
      {pending ? pendingText : children}
    </button>
  )
}
