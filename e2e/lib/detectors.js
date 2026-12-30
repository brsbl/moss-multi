// Browser-side detectors, shared with the bb QA prelude (S-test §4.4). Each function is self-contained so it
// survives page.evaluate serialization; attribute names come in through `names` (e2e/lib/contract.ts NAMES).

/** @typedef {import('./contract.ts').Names} Names */

/**
 * Invariant 2 input: the SSR meta and the client stamp of the current document, and whether it has finished loading.
 * @param {{ names: Names }} arg
 * @returns {{ meta: string | null, client: string | null, loaded: boolean }}
 */
export function readStamps({ names }) {
  const meta = document.querySelector(`meta[name="${names.buildMeta}"]`);
  return {
    meta: meta ? meta.getAttribute('content') : null,
    client: document.documentElement.getAttribute(names.clientBuild),
    loaded: document.readyState === 'complete',
  };
}

/**
 * Invariant 5: nothing but overlay surfaces, moss's toolbar and remote cursors may cover the editor canvas.
 * @param {{ names: Names }} arg
 * @returns {string[]}
 */
export function floatingOverCanvas({ names }) {
  /** @param {Element} el */
  const describe = (el) =>
    `<${el.tagName.toLowerCase()}${el.id ? `#${el.id}` : ''}${[...el.attributes].filter((a) => a.name !== 'style').map((a) => ` ${a.name}${a.value ? `="${a.value.slice(0, 40)}"` : ''}`).join('')}> "${(el.textContent ?? '').trim().slice(0, 40)}"`;
  // moss's own floating chrome: its selection and bottom toolbars, and its bottom band (the Trash view's retention
  // notice, and the role, Review and Suggesting bands in its place), its feedback pill, and its table chrome: column
  // handles over the table the caret is in (after a redo, the caret is back in the redone table, as in moss). The
  // connection notice and pending cue (T9.40) and the input refusal (T9.35) float in that same bottom region.
  const allowed = [names.overlay, names.toolbar, names.retentionNotice, names.roleBand, names.reviewBand, names.modeRow, names.actionFeedback, names.connectionBanner, names.connectionCue, names.inputRefusal, names.restoreNotice, names.suggestUnsaved, names.tableUi, ...names.remote].map((name) => `[${name}]`).join(', ');
  const found = new Set();
  for (const canvas of document.querySelectorAll(`[${names.canvas}]`)) {
    const r = canvas.getBoundingClientRect();
    const left = Math.max(r.left, 0);
    const top = Math.max(r.top, 0);
    const right = Math.min(r.right, window.innerWidth);
    const bottom = Math.min(r.bottom, window.innerHeight);
    if (right - left < 2 || bottom - top < 2) continue;
    for (let i = 0; i < 9; i += 1) {
      for (let j = 0; j < 9; j += 1) {
        const x = left + ((right - left) * (i + 0.5)) / 9;
        const y = top + ((bottom - top) * (j + 0.5)) / 9;
        const hit = document.elementFromPoint(x, y);
        if (!hit || canvas.contains(hit) || hit.closest(allowed)) continue;
        found.add(`${describe(hit)} covers the canvas at (${Math.round(x)}, ${Math.round(y)})`);
      }
    }
    for (const chrome of document.querySelectorAll(`[${names.collabChrome}]`)) {
      const c = chrome.getBoundingClientRect();
      if (c.width === 0 || c.height === 0 || chrome.closest(`[${names.overlay}]`)) continue; // e.g. the phone's notes panel
      if (c.left < r.right && c.right > r.left && c.top < r.bottom && c.bottom > r.top) {
        found.add(`collab chrome ${describe(chrome)} intersects the canvas`);
      }
    }
  }
  return [...found];
}

/**
 * Invariant 6: no comment or suggestion marker text is rendered.
 * @param {{ names: Names }} arg
 * @returns {string[]}
 */
export function markerLeak({ names }) {
  const marker = /%%?m:[^%\s]{1,64}:(start|end)%%?/;
  const texts = [['the page', document.body.innerText]];
  for (const el of document.querySelectorAll(`[${names.titleBinding}]`)) texts.push(['a title', el.textContent ?? '']);
  for (const el of document.querySelectorAll(`[${names.sidebarRow}]`)) texts.push(['a sidebar row', el.textContent ?? '']);
  return texts.flatMap(([where, text]) => {
    const match = marker.exec(text);
    return match ? [`marker "${match[0]}" rendered in ${where}`] : [];
  });
}

/**
 * Invariant 9: nothing under a binding that is not live is focusable, editable or focused, except a read-only tab
 * group's tabs and a block's comment controls in a `readonly` body (a commenter comments on blocks, and picks the part of
 * a picture a comment covers), which may also hold focus there.
 * @param {{ names: Names }} arg
 * @returns {string[]}
 */
export function editableUnbound({ names }) {
  const focusable = 'a[href], button, input, select, textarea, iframe, summary, [tabindex]';
  // A tab of a read-only tab group, a direct child of its tablist, stays reachable and may hold focus, because
  // switching tabs is navigation and writes nothing. Its resize handles and everything else in the bar still count.
  const navigation = '[role="tablist"] > div[role="tab"]';
  const found = [];
  for (const attr of [names.titleBinding, names.bodyBinding]) {
    for (const field of document.querySelectorAll(`[${attr}]`)) {
      const state = field.getAttribute(attr);
      if (state === 'live') continue;
      const where = `[${attr}="${state}"]`;
      for (const el of [field, ...field.querySelectorAll('*')]) {
        const html = /** @type {HTMLElement} */ (el);
        if (html.isContentEditable) found.push(`${where}: <${el.tagName.toLowerCase()}> is editable`);
        else if (
          el.matches(focusable) && !el.matches(':disabled') && !el.matches(navigation)
          && !(state === 'readonly' && el.closest(`[${names.commentEntry}]`))
        ) {
          found.push(`${where}: <${el.tagName.toLowerCase()}> is focusable`);
        }
      }
      const active = document.activeElement;
      if (active && field.contains(active) && !active.matches(navigation) && !(state === 'readonly' && active.closest(`[${names.commentEntry}]`))) {
        found.push(`${where}: holds focus`);
      }
    }
  }
  return found;
}

/**
 * Invariant 4 start: marks the pane's body root and returns its generation, or null with no live body.
 * @param {{ names: Names, docId: string, mark: string }} arg
 * @returns {string | null}
 */
export function observeEditor({ names, docId, mark }) {
  const root = document.querySelector(`[${names.pane}][${names.docId}="${docId}"] [${names.generation}]`);
  if (!root) return null;
  root.setAttribute(names.observe, mark);
  return root.getAttribute(names.generation);
}

/**
 * Invariant 4 end: while the pane is open, the marked element must still be its body root, at the same generation.
 * @param {{ names: Names, docId: string, mark: string, generation: string }} arg
 * @returns {string[]}
 */
export function remountSince({ names, docId, mark, generation }) {
  const pane = document.querySelector(`[${names.pane}][${names.docId}="${docId}"]`);
  if (!pane) return []; // the pane closed (a note switch); a pane that comes back has no mark
  const root = pane.querySelector(`[${names.generation}]`);
  if (!root) return [`${docId}: the body root is gone`];
  const found = [];
  if (root.getAttribute(names.observe) !== mark) found.push(`${docId}: the body root is a new element (React remount)`);
  const now = root.getAttribute(names.generation);
  if (now !== generation) found.push(`${docId}: editor generation ${generation} -> ${now}`);
  return found;
}

/**
 * Invariant 7 input: the title and body text of every pane showing the doc, with each field's binding state.
 * @param {{ names: Names, docId: string }} arg
 * @returns {{ title: string, body: string, titleBinding: string | null, bodyBinding: string | null }[]}
 */
export function fieldTexts({ names, docId }) {
  return [...document.querySelectorAll(`[${names.pane}][${names.docId}="${docId}"]`)].map((pane) => {
    const title = pane.querySelector(`[${names.titleBinding}]`);
    // The bound root carries the binding attribute; moss also marks its editor wrapper `data-lexical-editor`.
    const body = pane.querySelector(`[${names.bodyBinding}]`) ?? pane.querySelector(names.lexical);
    return {
      title: title ? (title.textContent ?? '') : '',
      body: body ? (body.textContent ?? '') : '',
      // `unbound` while a field binds or rebinds: what it shows is not the doc's text yet (A§19).
      titleBinding: title?.getAttribute(names.titleBinding) ?? null,
      bodyBinding: body?.getAttribute(names.bodyBinding) ?? null,
    };
  });
}

/**
 * A dropped doc's replica as its first pane shows it (T8.F): the pane's mode and its title and body text, with remote
 * carets and labels left out; null while the pane is missing or a field is still binding.
 * @param {{ names: Names, docId: string }} arg
 * @returns {{ mode: string | null, title: string, body: string } | null}
 */
export function paneExport({ names, docId }) {
  const pane = document.querySelector(`[${names.pane}][${names.docId}="${docId}"]`);
  if (!pane) return null;
  const title = pane.querySelector(`[${names.titleBinding}]`);
  const body = pane.querySelector(`[${names.bodyBinding}]`) ?? pane.querySelector(names.lexical);
  if (!title || !body) return null;
  if (title.getAttribute(names.titleBinding) === 'unbound' || body.getAttribute(names.bodyBinding) === 'unbound') return null;
  const copy = /** @type {Element} */ (body.cloneNode(true));
  for (const remote of copy.querySelectorAll(names.remote.map((name) => `[${name}]`).join(', '))) remote.remove();
  return { mode: pane.getAttribute(names.editMode), title: title.textContent ?? '', body: copy.textContent ?? '' };
}
