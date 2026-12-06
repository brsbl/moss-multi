// T9.57 lexy experiment: what a Lexical collaboration binding does with a co-editor's words in flight when the block he
// is typing into is removed. Shared by every binding; each runner (old.mjs, new.mjs) hands in its own modules and peers.
//
// Two people, Ada and Ben, on one note. In every case Ada changes the note on her copy and Ben types on his copy, each
// unseen by the other. Then Ada's update is delivered to Ben, then Ben's keystrokes to Ada one by one, then any
// follow-up writes either copy made while reading are exchanged until both are quiet. A third copy then loads Ada's
// state, as a reload (or the server) would. Each case runs twice: Ada's Yjs client id lower than Ben's, then higher,
// since Yjs orders concurrent inserts at one spot by client id.

export const BEN = ' BEN typed this';
const BEN_CORE = 'BEN typed this';
const NEXT_KEY = '#';
const NET = Symbol('x-lexy-net');

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
async function flush() {
  for (let i = 0; i < 3; i++) await tick();
}

function attach(peer) {
  peer.outbox = [];
  peer.doc.on('update', (update, origin) => {
    if (origin !== NET) peer.outbox.push(update);
  });
}

/** Delivers what `from` wrote since the last delivery to `to`, one update at a time. Returns the bytes sent. */
async function deliver(env, from, to) {
  let bytes = 0;
  for (const update of from.outbox.splice(0)) {
    env.Y.applyUpdate(to.doc, update, NET);
    bytes += update.length;
    await flush();
  }
  return bytes;
}

/** Exchanges follow-up writes until neither copy writes. Returns how many rounds carried something. */
async function settle(env, a, b) {
  let rounds = 0;
  for (let i = 0; i < 8; i++) {
    const sent = (await deliver(env, a, b)) + (await deliver(env, b, a));
    if (sent === 0) break;
    rounds++;
  }
  return rounds;
}

// ---------------------------------------------------------------------------------------------------------------------
// Reading a copy

function describeBlock(env, node) {
  const { List, Rich, Table } = env;
  if (Rich.$isHeadingNode(node)) return { kind: node.getTag(), text: node.getTextContent() };
  if (List.$isListNode(node)) {
    return { kind: 'list', items: node.getChildren().map((item) => item.getTextContent()) };
  }
  if (Table.$isTableNode(node)) {
    return {
      kind: 'table',
      rows: node.getChildren().map((row) =>
        typeof row.getChildren === 'function' ? row.getChildren().map((cell) => cell.getTextContent()) : [],
      ),
    };
  }
  return { kind: node.getType() === 'paragraph' ? 'p' : node.getType(), text: node.getTextContent() };
}

function snapshot(env, peer) {
  return peer.editor.getEditorState().read(() =>
    env.L.$getRoot()
      .getChildren()
      .map((node) => describeBlock(env, node)),
  );
}

export function render(blocks) {
  if (blocks.length === 0) return '(empty)';
  return blocks
    .map((b) => {
      if (b.kind === 'list') return `list[${b.items.map((t) => JSON.stringify(t)).join(', ')}]`;
      if (b.kind === 'table') return `table[${b.rows.map((r) => r.map((t) => JSON.stringify(t)).join(' | ')).join(' ; ')}]`;
      return `${b.kind} ${JSON.stringify(b.text)}`;
    })
    .join(' / ');
}

function flatLines(blocks) {
  const out = [];
  blocks.forEach((b, i) => {
    if (b.kind === 'list') {
      b.items.forEach((text, j) => out.push({ where: `block ${i + 1}, list item ${j + 1}`, kind: 'list item', text }));
    } else if (b.kind === 'table') {
      b.rows.forEach((row, r) =>
        row.forEach((text, c) => out.push({ where: `block ${i + 1}, table row ${r + 1} cell ${c + 1}`, kind: 'cell', text })),
      );
    } else {
      out.push({ where: `block ${i + 1}`, kind: b.kind, text: b.text });
    }
  });
  return out;
}

/** Where Ben's words are on a copy, in plain words, with the line that holds them. */
function whereAreBens(blocks, sc) {
  const lines = flatLines(blocks);
  const full = lines.filter((l) => l.text.includes(BEN_CORE));
  if (full.length === 0) {
    const partial = lines.filter((l) => /BEN|typed|this/.test(l.text));
    if (partial.length === 0) return { verdict: 'gone', line: null };
    return { verdict: 'partly gone', line: partial[0] };
  }
  if (full.length > 1) return { verdict: `twice (${full.length} lines)`, line: full[0] };
  const line = full[0];
  const rest = line.text.replace(BEN, '').replace(BEN_CORE, '');
  let verdict;
  if (rest.trim() === '') verdict = `own ${line.kind} line, his words only`;
  else if (sc.home && rest === sc.home && line.text.startsWith(sc.home)) verdict = `in his ${line.kind} line, after "${sc.home}"`;
  else if (sc.next && line.text.startsWith(BEN) && rest === sc.next) verdict = `glued to the start of the next line "${sc.next}" (${line.kind})`;
  else if (sc.prev && line.text.startsWith(sc.prev)) verdict = `in the line above "${sc.prev}" (${line.kind}): ${JSON.stringify(line.text)}`;
  else verdict = `in a ${line.kind} line: ${JSON.stringify(line.text)}`;
  return { verdict, line };
}

function whereIsKey(blocks) {
  const line = flatLines(blocks).find((l) => l.text.includes(NEXT_KEY));
  return line ? `${line.where} (${line.kind}) ${JSON.stringify(line.text)}` : 'nowhere';
}

// ---------------------------------------------------------------------------------------------------------------------
// The cases

const para = (env, text) => {
  const node = env.L.$createParagraphNode();
  if (text) node.append(env.L.$createTextNode(text));
  return node;
};
const block = (env, i) => env.L.$getRoot().getChildAtIndex(i);
const three = (env) => [para(env, 'Intro line.'), para(env, 'Alpha beta'), para(env, 'Closing line.')];

function table2x2(env) {
  const table = env.Table.$createTableNodeWithDimensions(2, 2, false);
  const texts = [
    ['A1', 'B1'],
    ['A2', 'B2'],
  ];
  table.getChildren().forEach((row, r) =>
    row.getChildren().forEach((cell, c) => {
      const p = cell.getFirstChild();
      p.clear();
      p.append(env.L.$createTextNode(texts[r][c]));
    }),
  );
  return table;
}
const cellParagraph = (env, r, c) => block(env, 1).getChildAtIndex(r).getChildAtIndex(c).getFirstChild();

function list3(env) {
  const { List, L } = env;
  return List.$createListNode('bullet').append(
    ...['One', 'Two', 'Three'].map((t) => List.$createListItemNode().append(L.$createTextNode(t))),
  );
}
const item = (env, i) => block(env, 1).getChildAtIndex(i);

export const SCENARIOS = [
  {
    id: '1a',
    title: 'Ada deletes the whole paragraph Ben is typing in (the block is removed)',
    init: three,
    ben: (env) => block(env, 1).selectEnd(),
    ada: (env) => block(env, 1).remove(),
    home: 'Alpha beta',
    prev: 'Intro line.',
    next: 'Closing line.',
  },
  {
    id: '1b',
    title: 'The same, with his paragraph the last line of the note',
    init: (env) => [para(env, 'Intro line.'), para(env, 'Alpha beta')],
    ben: (env) => block(env, 1).selectEnd(),
    ada: (env) => block(env, 1).remove(),
    home: 'Alpha beta',
    prev: 'Intro line.',
    next: null,
  },
  {
    id: '1c',
    title: 'Ada selects from the end of the line above to the end of his line and presses Backspace',
    init: three,
    ben: (env) => block(env, 1).selectEnd(),
    ada: (env) => {
      const { L } = env;
      const above = block(env, 0).getFirstChild();
      const his = block(env, 1).getFirstChild();
      const selection = L.$createRangeSelection();
      selection.anchor.set(above.getKey(), above.getTextContentSize(), 'text');
      selection.focus.set(his.getKey(), his.getTextContentSize(), 'text');
      L.$setSelection(selection);
      selection.deleteCharacter(true);
    },
    home: 'Alpha beta',
    prev: 'Intro line.',
    next: 'Closing line.',
  },
  {
    id: '2a',
    title: 'Ada makes the line "Alpha" (Enter and typing, one step), Ben types in it, Ada presses Undo',
    init: (env) => [para(env, 'Intro line.'), para(env, 'Closing line.')],
    pre: (env) => {
      block(env, 0).selectEnd();
      env.L.$getSelection().insertParagraph();
      env.L.$getSelection().insertText('Alpha');
    },
    ben: (env) => block(env, 1).selectEnd(),
    ada: 'undo',
    home: 'Alpha',
    prev: 'Intro line.',
    next: 'Closing line.',
  },
  {
    id: '2b',
    title: 'Ada makes an empty line (Enter), Ben types in it, Ada presses Undo',
    init: (env) => [para(env, 'Intro line.'), para(env, 'Closing line.')],
    pre: (env) => {
      block(env, 0).selectEnd();
      env.L.$getSelection().insertParagraph();
    },
    ben: (env) => block(env, 1).selectEnd(),
    ada: 'undo',
    home: '',
    prev: 'Intro line.',
    next: 'Closing line.',
  },
  {
    id: '2c',
    title: 'Ada presses Enter, then types "Alpha" (two undo steps); Ben types in the line; Ada presses Undo once (her word goes, the line stays)',
    init: (env) => [para(env, 'Intro line.'), para(env, 'Closing line.')],
    pre: [
      (env) => {
        block(env, 0).selectEnd();
        env.L.$getSelection().insertParagraph();
      },
      (env) => {
        block(env, 1).selectEnd();
        env.L.$getSelection().insertText('Alpha');
      },
    ],
    ben: (env) => block(env, 1).selectEnd(),
    ada: 'undo',
    home: 'Alpha',
    prev: 'Intro line.',
    next: 'Closing line.',
  },
  {
    id: '2d',
    title: 'The same, and Ada presses Undo twice (her word, then her line)',
    init: (env) => [para(env, 'Intro line.'), para(env, 'Closing line.')],
    pre: [
      (env) => {
        block(env, 0).selectEnd();
        env.L.$getSelection().insertParagraph();
      },
      (env) => {
        block(env, 1).selectEnd();
        env.L.$getSelection().insertText('Alpha');
      },
    ],
    ben: (env) => block(env, 1).selectEnd(),
    ada: 'undo2',
    home: 'Alpha',
    prev: 'Intro line.',
    next: 'Closing line.',
  },
  {
    id: '3',
    title: 'Ada turns the paragraph into a heading (h2), caret in it',
    init: three,
    ben: (env) => block(env, 1).selectEnd(),
    ada: (env) => {
      block(env, 1).selectStart();
      env.Sel.$setBlocksType(env.L.$getSelection(), () => env.Rich.$createHeadingNode('h2'));
    },
    home: 'Alpha beta',
    prev: 'Intro line.',
    next: 'Closing line.',
  },
  {
    id: '4a',
    title: 'Ada deletes a 2x2 table; Ben types in the cell "A2" (row 2, column 1)',
    init: (env) => [para(env, 'Intro line.'), table2x2(env), para(env, 'Closing line.')],
    ben: (env) => cellParagraph(env, 1, 0).selectEnd(),
    ada: (env) => block(env, 1).remove(),
    home: 'A2',
    prev: 'Intro line.',
    next: 'Closing line.',
  },
  {
    id: '4b',
    title: 'Ada deletes row 2 of the table; Ben types in its cell "A2"',
    init: (env) => [para(env, 'Intro line.'), table2x2(env), para(env, 'Closing line.')],
    ben: (env) => cellParagraph(env, 1, 0).selectEnd(),
    ada: (env) => block(env, 1).getChildAtIndex(1).remove(),
    home: 'A2',
    prev: 'B1',
    next: 'Closing line.',
  },
  {
    id: '5a',
    title: 'Ada deletes the list item "Two" (middle of One, Two, Three); Ben types in it',
    init: (env) => [para(env, 'Intro line.'), list3(env), para(env, 'Closing line.')],
    ben: (env) => item(env, 1).selectEnd(),
    ada: (env) => item(env, 1).remove(),
    home: 'Two',
    prev: 'One',
    next: 'Three',
  },
  {
    id: '5b',
    title: 'Ada deletes the last list item "Three"; Ben types in it',
    init: (env) => [para(env, 'Intro line.'), list3(env), para(env, 'Closing line.')],
    ben: (env) => item(env, 2).selectEnd(),
    ada: (env) => item(env, 2).remove(),
    home: 'Three',
    prev: 'Two',
    next: 'Closing line.',
  },
  {
    id: '6',
    title: 'Ada presses Backspace at the start of his paragraph, joining it to the line above',
    init: three,
    ben: (env) => block(env, 1).selectEnd(),
    ada: (env) => {
      block(env, 1).getFirstChild().select(0, 0);
      env.L.$getSelection().deleteCharacter(true);
    },
    home: 'Alpha beta',
    prev: 'Intro line.',
    next: 'Closing line.',
  },
];

// ---------------------------------------------------------------------------------------------------------------------
// One run

function errText(error) {
  return String((error && (error.stack || error.message)) || error)
    .split('\n')
    .slice(0, 4)
    .join(' | ');
}

export async function runScenario(env, sc, order) {
  const [adaId, benId] = order === 'ada-lower' ? [101, 202] : [202, 101];
  const res = { env: env.name, case: sc.id, title: sc.title, order, adaId, benId };
  const peers = [];
  const make = (name, id) => {
    const peer = env.makePeer(name, id);
    peers.push(peer);
    return peer;
  };
  try {
    const ada = make('ada', adaId);
    const ben = make('ben', benId);
    attach(ada);
    attach(ben);

    // The note, made on Ada's copy and loaded by Ben's.
    ada.editor.update(
      () => {
        const root = env.L.$getRoot();
        root.clear();
        root.append(...sc.init(env));
      },
      { discrete: true },
    );
    await flush();
    ada.initialize();
    await flush();
    await settle(env, ada, ben);
    ben.initialize();
    await flush();
    await settle(env, ada, ben);
    res.status = `${ada.status()}/${ben.status()}`;
    ada.clearUndo();
    ben.clearUndo();

    if (sc.pre) {
      // Each step is its own update and its own undo step.
      for (const step of [].concat(sc.pre)) {
        ada.stopCapturing();
        ada.editor.update(() => step(env), { discrete: true });
        await flush();
      }
      await settle(env, ada, ben);
    }
    res.start = render(snapshot(env, ada));
    res.startBen = render(snapshot(env, ben));

    // Ben puts his caret and types, one key per update. Nothing is sent yet.
    ben.editor.update(() => sc.ben(env), { discrete: true });
    for (const ch of BEN) {
      ben.editor.update(
        () => {
          const selection = env.L.$getSelection();
          if (!env.L.$isRangeSelection(selection)) throw new Error('Ben has no caret');
          selection.insertText(ch);
        },
        { discrete: true },
      );
    }
    await flush();

    // Ada's change, on her copy, unseen by Ben.
    ada.stopCapturing();
    if (sc.ada === 'undo' || sc.ada === 'undo2') {
      ada.undo();
      await flush();
      if (sc.ada === 'undo2') ada.undo();
    } else ada.editor.update(() => sc.ada(env), { discrete: true });
    await flush();
    res.adaAfterOwn = render(snapshot(env, ada));
    res.benAfterTyping = render(snapshot(env, ben));

    // The exchange: Ada's change reaches Ben after his typing; his keys reach Ada after her change.
    res.adaToBenBytes = await deliver(env, ada, ben);
    res.benToAdaBytes = await deliver(env, ben, ada);
    res.followUpRounds = await settle(env, ada, ben);

    const A = snapshot(env, ada);
    const B = snapshot(env, ben);
    res.ada = render(A);
    res.ben = render(B);

    const fresh = make('fresh', 999);
    env.Y.applyUpdate(fresh.doc, env.Y.encodeStateAsUpdate(ada.doc), NET);
    await flush();
    fresh.initialize();
    await flush();
    const F = snapshot(env, fresh);
    res.fresh = render(F);
    res.converged = res.ada === res.ben && res.ben === res.fresh;
    res.bens = whereAreBens(A, sc).verdict;
    res.bensOnBen = whereAreBens(B, sc).verdict;

    // Ben's next key, where his caret now is.
    try {
      ben.editor.update(
        () => {
          const selection = env.L.$getSelection();
          if (!env.L.$isRangeSelection(selection)) throw new Error('no caret');
          selection.insertText(NEXT_KEY);
        },
        { discrete: true },
      );
      await flush();
      await settle(env, ada, ben);
      res.nextKey = whereIsKey(snapshot(env, ada));
      res.nextKeyBen = whereIsKey(snapshot(env, ben));
    } catch (error) {
      res.nextKey = `not typed: ${errText(error)}`;
    }
  } catch (error) {
    res.error = errText(error);
  }
  res.errors = peers.flatMap((p) => p.errors.map((e) => `${p.name}: ${e}`));
  res.warnings = peers.flatMap((p) => p.warnings.map((w) => `${p.name}: ${w}`));
  for (const p of peers) {
    try {
      p.dispose();
    } catch {
      // ignore
    }
  }
  return res;
}

const cell = (s) => String(s ?? '').replace(/\|/g, '\\|');

export async function runAll(env) {
  const results = [];
  for (const sc of SCENARIOS) {
    for (const order of ['ada-lower', 'ben-lower']) {
      const res = await runScenario(env, sc, order);
      results.push(res);
      console.log(`XLEXY ${JSON.stringify(res)}`);
    }
  }
  console.log(`\n## ${env.name}\n`);
  for (const line of env.versions) console.log(`- ${line}`);
  console.log('\n| case | ids | Ada after her own change | Ben after typing | final (Ada) | Ben final = Ada? | reload = Ada? | Ben\'s words | next key | errors/warnings |');
  console.log('| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |');
  for (const r of results) {
    const problems = [r.error ? `ERROR ${r.error}` : '', ...(r.errors || []), ...(r.warnings || [])].filter(Boolean).join('; ');
    console.log(
      `| ${r.case} | ${r.order} | ${cell(r.adaAfterOwn)} | ${cell(r.benAfterTyping)} | ${cell(r.ada)} | ${r.error ? 'n/a' : r.ada === r.ben ? 'yes' : `NO: ${cell(r.ben)}`} | ${r.error ? 'n/a' : r.ada === r.fresh ? 'yes' : `NO: ${cell(r.fresh)}`} | ${cell(r.bens)} | ${cell(r.nextKey)} | ${cell(problems)} |`,
    );
  }
  const bad = results.filter((r) => r.error).length;
  console.log(`\nXLEXY-DONE ${env.name}: ${results.length} runs, ${bad} with a thrown error`);
}
