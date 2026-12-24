import type { ReactNode } from 'react';

interface Props {
  title: string;
  description?: string;
  danger?: boolean;
  action?: { label: string; icon?: ReactNode; onClick?: () => void };
}

export function SectionHead({ title, description, danger, action }: Props) {
  return (
    <header className="mb-3 flex flex-wrap items-center justify-between gap-3">
      <div className="min-w-0">
        <h3 className="vm-section-title" style={danger ? { color: '#fca5a5' } : undefined}>
          {title}
        </h3>
        {description && <p className="mt-1 text-[13px] leading-5 text-zinc-400">{description}</p>}
      </div>
      {action && (
        <button type="button" onClick={action.onClick} className="vm-command">
          {action.icon}{action.label}
        </button>
      )}
    </header>
  );
}
