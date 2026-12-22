import { effortNames, supportedEfforts, type Effort, type Capabilities } from '../preferences'

export function ThinkingControl({ model, label, value, change, disabled }: {
  model?: Capabilities; label: string; value: Effort
  change: (value: Effort) => void; disabled?: boolean
}) {
  const options = supportedEfforts(model)
  if (options.length === 1) return null
  return <label className="thinking-control">{label}
    <select aria-label={label} value={options.includes(value) ? value : 'auto'} disabled={disabled}
      onChange={event => change(event.target.value as Effort)}>
      {options.map(key => <option key={key} value={key}>{effortNames[key]}</option>)}
    </select>
  </label>
}
