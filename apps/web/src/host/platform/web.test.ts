// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import { browserPrint, PDF_EXPORT_FRAME_ATTR } from './web.ts';

afterEach(() => {
  vi.restoreAllMocks();
  sessionStorage.clear();
  document.body.innerHTML = '';
});

it('keeps one print job in session storage, for the print page this tab opens with its share link', () => {
  const open = vi.spyOn(window, 'open').mockReturnValue({} as Window);
  const print = browserPrint((path) => path, () => false);
  const id = print.prepare({ noteId: 'd1', title: 'Plans' });
  expect(print.job(id)).toEqual({ noteId: 'd1', title: 'Plans' });
  expect(print.job('another')).toBeNull();
  expect(print.print(id, 'tok en/1?&')).toBe(true);
  const opened = new URL(String(open.mock.calls[0][0]), 'https://moss.example');
  expect(opened.pathname).toBe('/pdf-export');
  expect(Object.fromEntries(opened.searchParams)).toEqual({ pdfExportSessionId: id, share: 'tok en/1?&' });
  // The next Save as PDF replaces the job, so session storage never accumulates.
  const next = print.prepare({ noteId: 'd2' });
  expect(print.job(id)).toBeNull();
  expect(print.job(next)).toEqual({ noteId: 'd2' });
});

it('reports a blocked print tab', () => {
  vi.spyOn(window, 'open').mockReturnValue(null);
  const print = browserPrint((path) => path, () => false);
  expect(print.print(print.prepare({ noteId: 'd1' }), null)).toBe(false);
});

it("prints in place inside a frame on another site, where a new tab would hold none of the frame's session (A§18)", () => {
  const open = vi.spyOn(window, 'open');
  const print = browserPrint((path) => '/app' + path, () => true);
  const id = print.prepare({ noteId: 'd1' });
  expect(print.print(id, null)).toBe(true);
  expect(open).not.toHaveBeenCalled();
  const frame = document.querySelector<HTMLIFrameElement>('iframe[' + PDF_EXPORT_FRAME_ATTR + ']');
  expect(frame?.getAttribute('src')).toBe('/app/pdf-export?pdfExportSessionId=' + id);
  // The print page is a frame of this page: it reads the job from the same session storage.
  expect(print.job(id)).toEqual({ noteId: 'd1' });
});
