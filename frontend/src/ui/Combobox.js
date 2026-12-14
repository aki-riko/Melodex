import { useId, useRef, useState } from 'react';
import { Check, ChevronDown } from 'lucide-react';
import { cn } from './cn';
import { MenuPopover } from './Menu';

// Fluent 风格下拉多选控件(Combobox)。
//
// 为什么不用原生 <select multiple>:它是系统控件,样式不跟主题走、移动端是
// 全屏选择器,与 Fluent 的控件面/浮层语言完全不搭(项目此前所有下拉都走
// MenuPopover 的定位 + Portal + Esc/外点关闭,见 ui/Menu.js 的说明)。
//
// 语义:
//   · value 是**已选项数组**;空前缀选项 allLabel 代表"默认/全部"那一档;
//   · 面板里每项是 role=option + aria-selected,外壳是 role=listbox,
//     trigger 上 aria-haspopup="listbox" / aria-expanded —— 读屏能说清当前状态;
//   · 多选时不自动关面板(用户通常会连选几个源),Esc / 外点 / 再次点 trigger 关闭。
//
// 放置位置:调用方自己决定;本组件只保证控件面与浮层符合 Fluent 语言。
const optionLabel = (value, options) => {
  const found = options.find((opt) => opt.value === value);
  return found ? found.label : value;
};

const OptionRow = ({ selected, label, hint, onClick }) => (
  <button
    type="button"
    role="option"
    aria-selected={selected}
    onClick={onClick}
    title={hint ? `${label}（${hint}）` : label}
    className={cn(
      'flex min-h-touch w-full items-center gap-2 px-3 py-2 text-left type-body',
      'transition-colors duration-base ease-standard hover:bg-secondary',
      'focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-[hsl(var(--ring))]',
      selected ? 'text-foreground' : 'text-foreground',
    )}
  >
    <span
      className={cn(
        'flex h-4 w-4 flex-shrink-0 items-center justify-center rounded-control border',
        selected
          ? 'border-primary bg-primary text-primary-foreground'
          : 'border-muted-foreground/60',
      )}
      aria-hidden="true"
    >
      {selected && <Check size={12} strokeWidth={3} />}
    </span>
    <span className="min-w-0">
      <span className="block truncate font-medium">{label}</span>
      {hint && <span className="block truncate type-micro text-muted-foreground">{hint}</span>}
    </span>
  </button>
);

/**
 * @param {object} props
 * @param {string} [props.label]        trigger 左侧的字段名(如「来源」)
 * @param {string[]} [props.value]      已选值数组;空数组 = allLabel 那一档
 * @param {{value:string,label:string}[]} [props.options]
 * @param {(next:string[]) => void} [props.onChange]
 * @param {string} [props.allLabel]     「全部/默认」那一档的文案
 * @param {string} [props.allHint]      「全部/默认」那一档的说明(如包含哪些源)
 * @param {boolean} [props.disabled]
 * @param {string} [props.width]        面板宽度类(默认 w-64)
 */
export default function Combobox({
  label = '选项',
  value = [],
  options = [],
  onChange,
  allLabel = '全部',
  allHint = '',
  disabled = false,
  width = 'w-64',
  className = '',
}) {
  const [open, setOpen] = useState(false);
  const anchorRef = useRef(null);
  const listId = useId();
  const selectedValues = new Set(value);

  const summary = value.length === 0
    ? allLabel
    : value.length <= 2
      ? value.map((item) => optionLabel(item, options)).join('、')
      : `${optionLabel(value[0], options)} +${value.length - 1}`;

  const toggle = (optionValue) => {
    const next = selectedValues.has(optionValue)
      ? value.filter((item) => item !== optionValue)
      : [...value, optionValue];
    onChange?.(next);
  };

  return (
    <div className={cn('relative', className)}>
      <button
        ref={anchorRef}
        type="button"
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-controls={listId}
        aria-label={`${label}：${summary}`}
        onClick={() => setOpen((prev) => !prev)}
        disabled={disabled}
        className={cn(
          'inline-flex h-size-control max-w-full items-center gap-1.5 rounded-control border border-border bg-card px-3',
          'type-caption font-semibold text-foreground',
          'transition-colors duration-base ease-standard hover:bg-secondary',
          'focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[hsl(var(--ring))]',
          disabled && 'cursor-not-allowed opacity-50',
        )}
      >
        <span className="text-muted-foreground">{label}</span>
        <span className="max-w-[12rem] truncate">{summary}</span>
        <ChevronDown
          size={14}
          aria-hidden="true"
          className={cn(
            'flex-shrink-0 text-muted-foreground transition-transform duration-base ease-standard',
            open && 'rotate-180',
          )}
        />
      </button>
      <MenuPopover
        anchorRef={anchorRef}
        open={open}
        onClose={() => setOpen(false)}
        align="start"
        width={width}
        role="listbox"
        ariaLabel={label}
      >
        <div id={listId} className="scroll-area max-h-80 overflow-y-auto py-1">
          <OptionRow
            selected={value.length === 0}
            label={allLabel}
            hint={allHint}
            onClick={() => onChange?.([])}
          />
          <div className="my-1 h-px bg-border" role="presentation" />
          {options.map((opt) => (
            <OptionRow
              key={opt.value}
              selected={selectedValues.has(opt.value)}
              label={opt.label}
              onClick={() => toggle(opt.value)}
            />
          ))}
        </div>
      </MenuPopover>
    </div>
  );
}
