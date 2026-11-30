'use client';

import { useEffect, useMemo, useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import { ChevronDown, Search } from 'lucide-react';
import { cn } from '@/lib/utils';

export type PickerOption = { id: string; name: string };

/** Lower-case, no diacritics: «Niepodległości» is found by «niepodleglosci». */
export function normalizeForSearch(s: string): string {
  return s
    .toLowerCase()
    .replace(/ł/g, 'l')
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '');
}

/** Every word of the query must occur somewhere in the name, in any order. */
export function filterOptions(options: PickerOption[], query: string): PickerOption[] {
  const words = normalizeForSearch(query).split(/\s+/).filter(Boolean);
  if (!words.length) return options;
  return options.filter((o) => {
    const name = normalizeForSearch(o.name);
    return words.every((w) => name.includes(w));
  });
}

/** Property switcher with a search field (any part of the name), replaces the native select. */
export function PropertyPicker({
  value,
  currentLabel,
  options,
  onPick,
  ariaLabel,
  searchPlaceholder,
  noMatchText,
}: {
  value: string;
  currentLabel: string;
  options: PickerOption[];
  onPick: (id: string) => void;
  ariaLabel: string;
  searchPlaceholder: string;
  noMatchText: string;
}) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [active, setActive] = useState(0);
  const rootRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const listRef = useRef<HTMLUListElement>(null);
  const shown = useMemo(() => filterOptions(options, query), [options, query]);

  useEffect(() => {
    if (!open) return;
    setQuery('');
    const i = options.findIndex((o) => o.id === value);
    setActive(i < 0 ? 0 : i);
    const onDown = (e: MouseEvent | TouchEvent) => {
      if (!rootRef.current?.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener('mousedown', onDown);
    document.addEventListener('touchstart', onDown);
    return () => {
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('touchstart', onDown);
    };
    // only when it opens
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  useEffect(() => {
    listRef.current?.querySelector<HTMLElement>(`[data-idx="${active}"]`)?.scrollIntoView({ block: 'nearest' });
  }, [active, open]);

  const close = () => {
    setOpen(false);
    buttonRef.current?.focus();
  };

  const pick = (id: string) => {
    close();
    if (id !== value) onPick(id);
  };

  return (
    <div
      ref={rootRef}
      className="relative w-full"
      onBlur={(e) => {
        if (open && !rootRef.current?.contains(e.relatedTarget as Node | null) && e.relatedTarget) setOpen(false);
      }}
    >
      <button
        type="button"
        aria-label={ariaLabel}
        ref={buttonRef}
        aria-haspopup="dialog"
        aria-expanded={open}
        onClick={() => {
          if (open) return setOpen(false);
          // focus in the same tap, or iOS will not open the keyboard
          flushSync(() => setOpen(true));
          inputRef.current?.focus();
        }}
        className="flex h-9 w-full items-center justify-between gap-2 rounded-md border border-input bg-background px-3 text-left text-base sm:text-sm"
      >
        <span className="truncate">{currentLabel}</span>
        <ChevronDown className="h-4 w-4 shrink-0 opacity-60" aria-hidden />
      </button>
      {open ? (
        <div className="absolute left-0 top-full z-50 mt-1 w-full min-w-[14rem] sm:w-[22rem] rounded-md border border-border bg-popover text-popover-foreground shadow-lg">
          <div className="flex items-center gap-2 border-b border-border px-2">
            <Search className="h-4 w-4 shrink-0 text-muted-foreground" aria-hidden />
            <input
              ref={inputRef}
              value={query}
              placeholder={searchPlaceholder}
              aria-label={searchPlaceholder}
              className="h-10 w-full bg-transparent text-base outline-none sm:text-sm"
              onChange={(e) => {
                setQuery(e.target.value);
                setActive(0);
              }}
              onKeyDown={(e) => {
                if (e.key === 'ArrowDown') {
                  e.preventDefault();
                  setActive((a) => Math.min(a + 1, shown.length - 1));
                } else if (e.key === 'ArrowUp') {
                  e.preventDefault();
                  setActive((a) => Math.max(a - 1, 0));
                } else if (e.key === 'Enter') {
                  e.preventDefault();
                  const o = shown[Math.min(active, shown.length - 1)];
                  if (o) pick(o.id);
                } else if (e.key === 'Escape') {
                  close();
                }
              }}
            />
          </div>
          <ul ref={listRef} role="listbox" aria-label={ariaLabel} className="max-h-[60vh] overflow-y-auto py-1">
            {shown.length === 0 ? (
              <li className="px-3 py-2 text-sm text-muted-foreground">{noMatchText}</li>
            ) : (
              shown.map((o, i) => (
                <li
                  key={o.id}
                  data-idx={i}
                  role="option"
                  aria-selected={o.id === value}
                  onMouseEnter={() => setActive(i)}
                  onClick={() => pick(o.id)}
                  className={cn(
                    'cursor-pointer px-3 py-2 text-sm',
                    i === active && 'bg-muted',
                    o.id === value && 'font-semibold',
                  )}
                >
                  {o.name}
                </li>
              ))
            )}
          </ul>
        </div>
      ) : null}
    </div>
  );
}
