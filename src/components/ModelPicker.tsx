import { Plus, Tag, X } from 'lucide-react'
import claude from '../assets/models/claude.png'
import deepseek from '../assets/models/deepseek.png'
import gemini from '../assets/models/gemini.png'
import openai from '../assets/models/openai.png'

const presets = [
  { name: 'Gemini', icon: gemini },
  { name: 'Claude', icon: claude },
  { name: 'GPT', icon: openai },
  { name: 'DeepSeek', icon: deepseek },
]

export function initialModel(tag = '') {
  const custom = tag !== '' && !presets.some(preset => preset.name === tag)
  return { tag, custom }
}

type Model = ReturnType<typeof initialModel>

export default function ModelPicker({ model, onChange }: { model: Model; onChange: (model: Model) => void }) {
  return (
    <div role="group" aria-label="来源模型" className="model-picker">
      <span className="model-label"><Tag size={15} />来源模型</span>
      {presets.map(({ name, icon }) => {
        const selected = !model.custom && name === model.tag
        return (
          <button
            className="model-chip"
            key={name}
            aria-pressed={selected}
            onClick={() => onChange(initialModel(selected ? '' : name))}
          >
            <img alt="" src={icon} className={name === 'GPT' ? 'dark:invert' : ''} />
            {name}
          </button>
        )
      })}
      {model.custom ? (
        <div className="model-input">
          <input
            autoFocus
            aria-label="自定义模型名称"
            placeholder="模型名称"
            value={model.tag}
            onChange={event => onChange({ tag: event.target.value, custom: true })}
            maxLength={50}
          />
          <button aria-label="取消自定义模型" onClick={() => onChange(initialModel())}><X size={14} /></button>
        </div>
      ) : (
        <button className="model-chip" onClick={() => onChange({ tag: '', custom: true })}>
          <Plus size={14} />自定义
        </button>
      )}
    </div>
  )
}
