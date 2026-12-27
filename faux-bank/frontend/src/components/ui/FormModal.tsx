import { useState, type FormEvent, type ReactNode } from 'react'
import { Alert } from './Alert'
import { Button } from './Button'
import { Modal, type ModalProps } from './Modal'

/** Submitted values, with blanks read as undefined. */
export type FormValues = (name: string) => string | undefined

interface FormModalProps extends Omit<ModalProps, 'open'> {
  submitLabel: string
  danger?: boolean
  /** Closes the dialog when it resolves; shows the message when it throws. */
  onSubmit: (values: FormValues, form: FormData) => Promise<unknown>
}

/** A dialog holding one form. Render it only while it should be open. */
export function FormModal({ submitLabel, danger, onSubmit, onClose, children, ...modal }: FormModalProps) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    const form = new FormData(event.currentTarget)
    setBusy(true)
    setError('')
    try {
      await onSubmit((name) => String(form.get(name) ?? '').trim() || undefined, form)
      onClose()
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Something went wrong')
      setBusy(false)
    }
  }

  return (
    <Modal open onClose={onClose} {...modal}>
      <form onSubmit={submit} className="space-y-4">
        {children}
        {error && <Alert variant="error">{error}</Alert>}
        <div className="flex justify-end gap-3 pt-4">
          <Button variant="outline" onClick={onClose}>
            Cancel
          </Button>
          <Button type="submit" variant={danger ? 'danger' : 'primary'} loading={busy}>
            {submitLabel}
          </Button>
        </div>
      </form>
    </Modal>
  )
}

/** Label and value rows inside a dialog or card. */
export function Facts({ items }: { items: [string, ReactNode][] }) {
  return (
    <dl className="space-y-3 text-sm">
      {items.map(([label, value]) => (
        <div key={label} className="flex justify-between gap-6">
          <dt className="text-slate-500">{label}</dt>
          <dd className="text-right text-slate-900 break-all">{value}</dd>
        </div>
      ))}
    </dl>
  )
}
