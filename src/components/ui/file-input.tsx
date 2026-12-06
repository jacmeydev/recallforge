'use client';

import * as React from 'react';
import { cn } from '@/lib/utils';

/** File picker with a Spanish label that shows the chosen file (the browser's own says "Choose File"). */
const FileInput = React.forwardRef<HTMLInputElement, Omit<React.InputHTMLAttributes<HTMLInputElement>, 'type'> & { label?: string }>(
  ({ className, label = 'Elegir archivo', onChange, ...props }, ref) => {
    const [name, setName] = React.useState('');
    return (
      <label
        className={cn(
          'flex h-9 min-w-0 cursor-pointer items-center gap-2 rounded-lg border border-dashed border-input px-3 text-sm hover:bg-accent focus-within:ring-2 focus-within:ring-ring',
          className
        )}
      >
        <input
          ref={ref}
          type="file"
          className="sr-only"
          onChange={(event) => {
            setName(event.target.files?.[0]?.name ?? '');
            onChange?.(event);
          }}
          {...props}
        />
        <span className="shrink-0 font-medium">{label}</span>
        <span className="min-w-0 truncate text-muted-foreground">{name || 'ningún archivo elegido'}</span>
      </label>
    );
  }
);
FileInput.displayName = 'FileInput';

export { FileInput };
