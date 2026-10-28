'use client';

import { useRef, type KeyboardEvent, type ReactNode } from 'react';

import { cn } from '@/lib/utils';

/**
 * The settings tab strip: one shared implementation with roving tabindex,
 * arrow/Home/End keys and the 44 px touch floor.
 */
export function SettingsTabs<T extends string>({
  tabs,
  value,
  onChange,
  getLabel,
  ariaLabel,
}: {
  tabs: readonly T[];
  value: T;
  onChange: (tab: T) => void;
  getLabel: (tab: T) => string;
  ariaLabel: string;
}) {
  const refs = useRef<Record<string, HTMLButtonElement | null>>({});

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const current = tabs.indexOf(value);
    if (current < 0) return;
    let next = current;
    if (event.key === 'ArrowRight') next = (current + 1) % tabs.length;
    else if (event.key === 'ArrowLeft')
      next = (current - 1 + tabs.length) % tabs.length;
    else if (event.key === 'Home') next = 0;
    else if (event.key === 'End') next = tabs.length - 1;
    else return;
    event.preventDefault();
    const tab = tabs[next];
    onChange(tab);
    refs.current[tab]?.focus();
  };

  return (
    <div
      role="tablist"
      aria-label={ariaLabel}
      onKeyDown={onKeyDown}
      className="border-border flex gap-1 overflow-x-auto overflow-y-hidden border-b"
    >
      {tabs.map((tab) => (
        <button
          key={tab}
          ref={(element) => {
            refs.current[tab] = element;
          }}
          id={`tab-${tab}`}
          type="button"
          role="tab"
          aria-selected={value === tab}
          aria-controls={`panel-${tab}`}
          tabIndex={value === tab ? 0 : -1}
          onClick={() => onChange(tab)}
          className={cn(
            'focus-visible:ring-ring/50 -mb-px min-h-11 border-b-2 px-4 py-2 text-sm font-medium whitespace-nowrap transition-colors outline-none focus-visible:ring-3 sm:min-h-0',
            value === tab
              ? 'border-primary text-foreground'
              : 'text-muted-foreground hover:text-foreground border-transparent'
          )}
        >
          {getLabel(tab)}
        </button>
      ))}
    </div>
  );
}

export function SettingsTabPanel({
  tab,
  children,
}: {
  tab: string;
  children: ReactNode;
}) {
  return (
    <div
      role="tabpanel"
      id={`panel-${tab}`}
      aria-labelledby={`tab-${tab}`}
      tabIndex={0}
    >
      {children}
    </div>
  );
}
