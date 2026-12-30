// The menu at the right end of "+ Note" (docs/design/sheet-page.md): the button itself still makes a note in one click;
// the chevron offers Note and Sheet. Only while the person's Sheet experiment is on.
import { ChevronDown, FileText, Table2 } from 'lucide-react';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@moss/shared/components/ui/dropdown-menu';
import { useExperiment } from '../experiments.ts';
import { SHEET_EXPERIMENT } from './page.ts';

export function NewNoteMenu({ onCreateNote, onCreateSheet }: { onCreateNote: () => void; onCreateSheet: () => void }) {
  if (!useExperiment(SHEET_EXPERIMENT)) return null;
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <button
          type="button"
          aria-label="More kinds of note"
          className="absolute right-1 top-1/2 flex h-7 w-6 -translate-y-1/2 items-center justify-center rounded-md text-ink-faint transition-colors hover:bg-surface-note-hover/40 hover:text-ink-muted focus-visible:outline-none"
        >
          <ChevronDown aria-hidden strokeWidth={1.5} className="h-3.5 w-3.5" />
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" side="bottom" sideOffset={6} collisionPadding={16} className="min-w-[9rem]">
        <DropdownMenuItem className="gap-2 text-xs" onSelect={() => onCreateNote()}>
          <FileText aria-hidden strokeWidth={1.5} className="h-3.5 w-3.5 text-ink-muted" />
          Note
        </DropdownMenuItem>
        <DropdownMenuItem className="gap-2 text-xs" onSelect={() => onCreateSheet()}>
          <Table2 aria-hidden strokeWidth={1.5} className="h-3.5 w-3.5 text-ink-muted" />
          Sheet
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
