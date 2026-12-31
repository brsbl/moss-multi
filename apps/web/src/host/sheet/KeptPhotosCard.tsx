// The card offering the photos a page that went away left uploading to this note, kept on this device
// (kept-photos.ts): Add them goes on where they were going (kept-resume.ts); Dismiss lets them go. Nothing uploads by
// itself. In the look of the card offering back unsent words (collab/suggest/UnsavedCard.tsx).
import { KEPT_PHOTOS_ATTR } from '@moss-multi/protocol/dom-contract';
import { AlertTriangle } from 'lucide-react';
import { useEffect, useState } from 'react';
import { Banner } from '../../../../../packages/ui/src/Banner.tsx';
import { NOTICE_ACTION, NOTICE_DISMISS } from '../notice-stack.ts';
import { dropLeft, onKeptChange } from './kept-photos.ts';
import { addKept, keptToOffer } from './kept-resume.ts';

export function KeptPhotosCard({ docId }: { docId: string }) {
  const [count, setCount] = useState<{ docId: string; n: number }>({ docId, n: 0 });
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    let live = true;
    const look = () => void keptToOffer(docId).then((n) => live && setCount({ docId, n }), () => undefined);
    look();
    // The pane's editor registers just after this mounts; another tab may let a batch go at any time.
    const retry = setTimeout(look, 500);
    const stop = onKeptChange(look);
    window.addEventListener('focus', look);
    return () => {
      live = false;
      clearTimeout(retry);
      stop();
      window.removeEventListener('focus', look);
    };
  }, [docId]);
  const n = count.docId === docId ? count.n : 0;
  if (n === 0) return null;
  const act = (run: () => Promise<unknown>) => () => {
    setBusy(true);
    void run().finally(() => {
      setBusy(false);
      setCount({ docId, n: 0 });
    });
  };
  const icon = <AlertTriangle aria-hidden className="h-3.5 w-3.5 shrink-0 text-accent-terracotta/80" />;
  const action = (
    <>
      <button type="button" className={NOTICE_ACTION} disabled={busy} onClick={act(() => addKept(docId))}>Add them</button>
      <button type="button" className={NOTICE_DISMISS} disabled={busy} onClick={act(() => dropLeft(docId))}>Dismiss</button>
    </>
  );
  return (
    <Banner {...{ [KEPT_PHOTOS_ATTR]: '', role: 'alert' }} icon={icon} action={action}>
      {n === 1 ? '1 photo didn’t finish uploading.' : `${n} photos didn’t finish uploading.`}
    </Banner>
  );
}
