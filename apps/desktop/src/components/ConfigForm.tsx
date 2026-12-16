import { useState } from 'react'
import type { BlockDef } from '@coil/blocks'
import { shell } from '../host/shell'
import { generateKey, secretIdFor } from '../model/doc'
import { fieldErrors, fieldsOf } from '../model/fields'
import type { Field } from '../model/fields'
import { useStore } from '../store'
import { DevicePicker } from './DevicePicker'
import { TrackPicker } from './TrackPicker'

const INPUT =
  'w-full rounded-md border border-slate-700 bg-slate-900 px-2.5 py-1.5 text-sm text-slate-100 placeholder:text-slate-600 focus:border-sky-500 focus:outline-none'
const BUTTON =
  'rounded-md border border-slate-700 bg-slate-800 px-2.5 py-1.5 text-xs font-medium text-slate-200 hover:bg-slate-700 disabled:opacity-50'

/** zod's wording for a missing value is accurate but not friendly. */
const friendly = (message: string): string => (/received undefined/.test(message) ? 'Required' : message)

interface Props {
  nodeId: string
  block: BlockDef
  config: Record<string, unknown>
}

/** A block's settings form, generated from its schema. */
export function ConfigForm({ nodeId, block, config }: Props) {
  const updateConfig = useStore((s) => s.updateConfig)
  const errors = fieldErrors(block, config)

  const setValue = (key: string, value: unknown) => {
    const next = { ...config }
    if (value === undefined || value === '') delete next[key]
    else next[key] = value
    updateConfig(nodeId, next)
  }

  return (
    <div className="flex flex-col gap-3.5">
      {block.ui.presets && (
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="text-xs text-slate-500">Fill in for</span>
          {block.ui.presets.map((preset) => (
            <button
              key={preset.label}
              type="button"
              className={BUTTON}
              onClick={() => updateConfig(nodeId, { ...config, ...preset.config })}
            >
              {preset.label}
            </button>
          ))}
        </div>
      )}
      {fieldsOf(block).map((field) => {
        const inputId = `${nodeId}-${field.key}`
        const error = errors[field.key]
        return (
          <div key={field.key}>
            <label htmlFor={inputId} className="mb-1 block text-xs font-medium text-slate-300">
              {field.title}
              {!field.required && field.default === undefined && (
                <span className="ml-1 font-normal text-slate-500">(optional)</span>
              )}
            </label>
            <FieldInput
              id={inputId}
              nodeId={nodeId}
              blockType={block.type}
              field={field}
              value={config[field.key]}
              onChange={(v) => setValue(field.key, v)}
            />
            {error ? (
              <p className="mt-1 text-xs text-red-400">{friendly(error)}</p>
            ) : field.description ? (
              <p className="mt-1 text-xs text-slate-500">{field.description}</p>
            ) : null}
            {field.kind === 'device' && (
              <DevicePicker
                kind={field.deviceKind ?? 'video'}
                value={config[field.key]}
                onChange={(v) => setValue(field.key, v)}
              />
            )}
            {field.kind === 'tracks' && block.probe && (
              <TrackPicker
                nodeId={nodeId}
                blockType={block.type}
                config={config}
                fieldKey={field.key}
                onChange={(v) => setValue(field.key, v)}
              />
            )}
          </div>
        )
      })}
    </div>
  )
}

interface FieldInputProps {
  id: string
  nodeId: string
  blockType: string
  field: Field
  value: unknown
  onChange: (value: unknown) => void
}

function FieldInput({ id, nodeId, blockType, field, value, onChange }: FieldInputProps) {
  switch (field.kind) {
    case 'boolean':
      return (
        <input
          id={id}
          type="checkbox"
          checked={value === true}
          onChange={(e) => onChange(e.target.checked)}
          className="h-4 w-4 rounded border-slate-600 bg-slate-900 accent-sky-500"
        />
      )
    case 'select':
      return (
        <select
          id={id}
          value={typeof value === 'string' || typeof value === 'number' ? String(value) : ''}
          onChange={(e) => {
            const picked = field.options?.find((o) => String(o) === e.target.value)
            onChange(picked)
          }}
          className={INPUT}
        >
          {field.options?.map((o) => (
            <option key={String(o)} value={String(o)}>
              {field.labels?.[String(o)] ?? o}
            </option>
          ))}
        </select>
      )
    case 'number':
      return (
        <input
          id={id}
          type="number"
          value={typeof value === 'number' ? value : ''}
          min={field.min}
          max={field.max}
          step={field.integer ? 1 : 'any'}
          onChange={(e) => onChange(e.target.value === '' ? undefined : Number(e.target.value))}
          className={INPUT}
        />
      )
    case 'color':
      return (
        <input
          id={id}
          type="color"
          value={typeof value === 'string' && /^#[0-9a-fA-F]{6}$/.test(value) ? value : '#ffffff'}
          onChange={(e) => onChange(e.target.value)}
          className="h-8 w-14 cursor-pointer rounded-md border border-slate-700 bg-slate-900 p-0.5"
        />
      )
    case 'secret':
      return (
        <SecretInput
          id={id}
          nodeId={nodeId}
          field={field}
          value={value}
          onChange={onChange}
          canGenerate={blockType.startsWith('input.') || blockType === 'output.srtListen'}
        />
      )
    case 'path': {
      const kind = field.pathKind ?? 'file'
      const current = typeof value === 'string' ? value : ''
      return (
        <div className="flex items-center gap-2">
          <input
            id={id}
            type="text"
            spellCheck={false}
            value={current}
            placeholder={kind === 'directory' ? 'Full path to the folder' : 'Full path to the file'}
            onChange={(e) => onChange(e.target.value)}
            className={`${INPUT} font-mono text-xs`}
          />
          {/* Only the desktop app can show a file chooser that returns a full path. */}
          {shell && (
            <button
              type="button"
              className={BUTTON}
              onClick={() =>
                void shell?.pick(kind, current || undefined).then((picked) => {
                  if (picked) onChange(picked)
                })
              }
            >
              Browse…
            </button>
          )}
        </div>
      )
    }
    default:
      return (
        <input
          id={id}
          type="text"
          spellCheck={false}
          value={typeof value === 'string' ? value : ''}
          onChange={(e) => onChange(e.target.value)}
          className={INPUT}
        />
      )
  }
}

interface SecretInputProps {
  id: string
  nodeId: string
  field: Field
  value: unknown
  onChange: (value: unknown) => void
  /** Ingest keys are ours to choose, so offer to make a strong one. Destination keys come from the platform. */
  canGenerate: boolean
}

/**
 * A stream key or passphrase. The value goes straight to the host and is never
 * kept in the editor or in the pipeline document, which only holds a reference
 * to it. Once saved it cannot be read back here, only replaced.
 */
function SecretInput({ id, nodeId, field, value, onChange, canGenerate }: SecretInputProps) {
  const secretId = secretIdFor(nodeId, field.key)
  const referenced = typeof value === 'object' && value !== null && '$secret' in value
  const stored = useStore((s) => s.secretIds.includes(secretId))
  const setSecret = useStore((s) => s.setSecret)
  const deleteSecret = useStore((s) => s.deleteSecret)
  const [draft, setDraft] = useState('')
  const [replacing, setReplacing] = useState(false)

  const save = async (text: string) => {
    if (!text) return
    await setSecret(secretId, text)
    onChange({ $secret: secretId })
    setDraft('')
    setReplacing(false)
  }
  const clear = async () => {
    await deleteSecret(secretId)
    onChange(undefined)
  }

  if (referenced && stored && !replacing) {
    return (
      <div className="flex items-center gap-2">
        <span className="flex-1 rounded-md border border-slate-700 bg-slate-900/50 px-2.5 py-1.5 text-sm text-slate-400">
          ●●●●●●●● saved
        </span>
        <button type="button" className={BUTTON} onClick={() => setReplacing(true)}>
          Replace
        </button>
        <button type="button" className={BUTTON} onClick={() => void clear()}>
          Clear
        </button>
      </div>
    )
  }
  return (
    <div className="flex flex-col gap-1.5">
      <div className="flex items-center gap-2">
        <input
          id={id}
          type="password"
          autoComplete="off"
          value={draft}
          placeholder={referenced && !stored ? 'Enter the key again' : ''}
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') void save(draft)
          }}
          className={INPUT}
        />
        <button type="button" className={BUTTON} disabled={!draft} onClick={() => void save(draft)}>
          Save
        </button>
      </div>
      <div className="flex gap-2">
        {canGenerate && (
          <button type="button" className={BUTTON} onClick={() => void save(generateKey())}>
            Generate a key
          </button>
        )}
        {replacing && (
          <button type="button" className={BUTTON} onClick={() => setReplacing(false)}>
            Cancel
          </button>
        )}
      </div>
    </div>
  )
}
