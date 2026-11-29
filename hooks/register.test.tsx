import { expect, mock, test } from 'claude-code/testing'

const PANE = {
  plugin: 'ontology-observer',
  component: 'Pane',
  requestId: 'ontology',
  props: {
    title: 'Ontology',
    isFocused: false,
    bodyColumns: 60,
    placement: 'dock',
    scroll: { offset: 0, bodyRows: 30 },
    view: {},
  },
} as const

const STATE = [
  { ts: '2026-10-24T10:00:00-0500', mode: 'validate', exit: 0, domains: ['orders'], errors: 0, warnings: 2,
    problems: ['warn: orders.md: invariant without a gate: Every Item has a price.', 'warn: orders.md: invariant without a gate: Start is before end.'] },
  { ts: '2026-10-24T10:01:00-0500', mode: 'changed', exit: 0, tier: 'touched', files: [], domains: [], ontology_changed: false, skip: null, base: null, staged: false, message: '' },
  { ts: '2026-10-24T10:02:00-0500', mode: 'touched', exit: 0, tier: 'touched',
    files: [{ path: 'src/utils/totals.ts', tier: 'touched', signals: [], domains: ['orders'] }],
    domains: ['orders'], message: '' },
  { ts: '2026-10-24T10:03:00-0500', mode: 'touched', exit: 2, tier: 'affecting',
    files: [{ path: 'src/types/orders.ts', tier: 'affecting',
      signals: [{ kind: 'declaration', name: 'ItemRecord', entity: 'Item', change: 'changed' }], domains: ['orders'] }],
    domains: ['orders'], message: 'ontology: orders.ts changes what ontology/orders.md describes' },
]
const TEXT = STATE.map(r => JSON.stringify(r)).join('\n') + '\n'

type Body = Extract<Parameters<typeof test>[1], (...args: never[]) => unknown>

const ONTOLOGY = `---
domain: demo
governs:
  - "src/**"
declarations:
  - "Item: ItemRecord, Item"
  - "Order: OrderRecord"
---

# Demo

## Intent

Keep the well document honest.

## Entities

- **Item** — a product line. Key: \`id\`.
- **Order** — a customer purchase.

## Relationships

- \`(Order)-[CONTAINS]->(Item)\`  0..*
- \`(Item)-[SHIPPED_IN]->(Parcel)\`

## Invariants

Contents

- An Order is larger than any Item in it. [confirmed: reviewer 2026-10-24] [gate: \`itemPlacement.test.ts\`]
- Every Item has a price. (inferred)

Dates

- An Order has a date.
- A Item's \`weight\` is positive.

## Disagreements

- Order-to-item margin: 0.1 (\`validate.ts:MARGIN\`) against 2 (\`Canvas.tsx:AUTO_MARGIN\`); the Item form checks neither.
- An order may equal the order before it in size (\`clampSizeEdit\`) but the canvas requires it smaller.

## Vocabulary

- **Item** — any product line.

## Out of scope

- Billing.
`

const DIFF = '--- ItemRecord\n+++ ItemRecord\n@@ -2,3 +2,4 @@\n   id: string;\n   price: number;\n+  weight: number;\n }'

const INSTALLED = '/repo/.claude/skills/ontology-driven-dev/scripts'

function engine(on: Parameters<Body>[1], status: string[], file: { text: string | null }, ontology: string | null = null, submitted: string[] = [], logs: Record<string, string> = {}, scripts: string = INSTALLED, linked: string[] = []) {
  mock.store(on)
  on('prompt.submit', (_, e) => {
    submitted.push(e.text)
    return { text: e.text }
  })
  on('command.register', () => ({ value: { command: 'ontology' } }))
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('ui.status', (_, e) => {
    status.push(String(e.text))
    return { value: undefined }
  })
  on('session.root', () => ({ value: '/repo' }))
  on('fs.exists', (_, e) => {
    if (e.path.endsWith('/ontology_verify.py')) return { value: e.path === `${scripts}/ontology_verify.py` }
    expect(e.path).toBe('/repo/.claude/ontology-state.jsonl')
    return { value: file.text !== null }
  })
  on('fs.list', (_, e) => {
    const folder = (name: string) => ({ name, kind: 'dir', size: 1, mtimeMs: 0, isLink: linked.includes(name) })
    if (e.path === '/repo') return { value: [folder('.claude'), folder('ontology')] }
    if (e.path === '/repo/.claude') return { value: [folder('ontology-state.evidence')] }
    if (e.path.endsWith('/.claude/ontology-state.evidence')) {
      // every log the test supplies in that folder; a name with "link" in it is a symlink
      return { value: Object.keys(logs).filter(k => k.startsWith(`${e.path}/`)).map(k => k.slice(e.path.length + 1))
        .map(name => ({ name, kind: name.includes('link') ? 'other' : 'file', size: logs[`${e.path}/${name}`]!.length, mtimeMs: 0, isLink: name.includes('link') })) }
    }
    if (ontology === null) throw new Error('ENOENT')
    return { value: [
      { name: 'README.md', kind: 'file', size: 1, mtimeMs: 0, isLink: false },
      { name: 'demo.md', kind: 'file', size: 1, mtimeMs: 0, isLink: false },
    ] }
  })
  on('fs.read', (_, e) => {
    if (e.path.endsWith('.log')) {
      const log = logs[e.path]
      if (log === undefined) throw new Error('ENOENT')
      return { value: log }
    }
    if (e.path.endsWith('.md')) {
      if (ontology === null || e.path.endsWith('README.md')) throw new Error('ENOENT')
      return { value: ontology }
    }
    if (file.text === null) throw new Error('ENOENT')
    return { value: file.text }
  })
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('classic.PostToolUse', () => ({}))
  on('classic.Stop', () => ({}))
}

test('the pane shows each stage, this turn\'s files and the status line', async ($, on) => {
  const status: string[] = []
  engine(on, status, { text: TEXT })
  await $.session.start({ cwd: '/repo', surface: 'desktop', isInteractive: true })

  for (const surface of ['terminal', 'desktop'] as const) {
    const ui = await $.ui.mount({ ...PANE, surface })
    expect((await ui.find({ type: 'Text', text: /^Ontology file/ }))?.text).toMatch(/well-formed, 2 warnings/)
    // each warning is an issue of its own, as a sentence
    expect((await ui.find({ type: 'Text', text: /Every Item has a price/ }))?.text).toMatch(/^No gate: /)
    expect(await ui.find({ type: 'Text', text: /Start is before end/ })).toBeDefined()
    expect((await ui.find({ type: 'Text', text: /^Last edit/ }))?.text).toMatch(/orders\.ts changed Item, ontology\/orders\.md not updated/)
    // the block is an issue too, said plainly, not the checker's message
    expect((await ui.find({ type: 'Text', text: /not updated for Item/ }))?.text).toMatch(/ItemRecord changed in .*orders\.ts/)
    expect(await ui.find({ type: 'Text', text: /changes what ontology/ })).toBeUndefined()
    expect((await ui.find({ type: 'Text', text: /^End of turn/ }))?.text).toMatch(/in step|ontology updated|no governed code/)
    expect((await ui.find({ type: 'Text', text: /^Last commit/ }))?.text).toMatch(/not run yet/)
    // this turn = touched records after the last stop record: both files, with tier and signal
    expect((await ui.find({ type: 'Text', text: /^totals\.ts/ }))?.text).toMatch(/nothing the ontology names changed/)
    expect((await ui.find({ type: 'Text', text: /^orders\.ts:/ }))?.text).toMatch(/ItemRecord changed, which describes Item/)
    await ui.unmount()
  }
  expect(status.at(-1)).toMatch(/ontology: blocked/)
  expect(status.at(-1)).toMatch(/orders\.ts/)
})

test('a settings hook run refreshes the pane and the status line', async ($, on) => {
  const status: string[] = []
  const file = { text: '' }
  engine(on, status, file)
  await $.session.start({ cwd: '/repo', surface: 'desktop', isInteractive: true })
  expect(status.at(-1)).toMatch(/no checks yet/)

  file.text = TEXT
  await $.classic.PostToolUse({ tool_name: 'Edit', tool_input: { file_path: 'x' }, tool_response: {}, tool_use_id: 't1' })
  expect(status.at(-1)).toMatch(/ontology: blocked/)
  const open = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect(await open.find({ type: 'Text', text: /not updated for Item/ })).toBeDefined()
  await open.unmount()

  file.text = TEXT + JSON.stringify({ ts: '2026-10-24T10:04:00-0500', mode: 'changed', exit: 0, tier: 'affecting',
    files: [], domains: ['orders'], ontology_changed: true, skip: null, base: null, staged: false, message: '' }) + '\n'
  await $.classic.Stop({ stop_hook_active: false })
  expect(status.at(-1)).toMatch(/ontology: passed/)
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect((await ui.find({ type: 'Text', text: /^End of turn/ }))?.text).toMatch(/ontology updated with the code/)
  // the ontology was updated: the block is resolved, not an open issue any more
  expect(await ui.find({ type: 'Text', text: /not updated for Item/ })).toBeUndefined()
  // nothing of it is listed; the Last edit line says it was resolved
  expect(await ui.find({ type: 'Text', text: /^RESOLVED/ })).toBeUndefined()
  expect((await ui.find({ type: 'Text', text: /^Last edit/ }))?.text).toMatch(/resolved at 10:04:00/)
  // the turn that just ended stays on screen until the next turn's first edit check
  expect(await ui.find({ type: 'Text', text: /totals\.ts/ })).toBeDefined()
  await ui.unmount()

  // a turn with no edits at all (a second stop check) does not clear it either
  file.text += JSON.stringify({ ts: '2026-10-24T10:04:30-0500', mode: 'changed', exit: 0, tier: 'none',
    files: [], domains: [], ontology_changed: false, skip: null, base: null, staged: false, message: '' }) + '\n'
  await $.classic.Stop({ stop_hook_active: false })
  const quiet = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect(await quiet.find({ type: 'Text', text: /totals\.ts/ })).toBeDefined()
  await quiet.unmount()

  file.text += JSON.stringify({ ts: '2026-10-24T10:05:00-0500', mode: 'touched', exit: 0, tier: 'touched',
    files: [{ path: 'src/next.ts', tier: 'touched', signals: [], domains: ['orders'] }], domains: ['orders'], message: '' }) + '\n'
  await $.classic.PostToolUse({ tool_name: 'Write', tool_input: { file_path: 'src/next.ts' }, tool_response: {}, tool_use_id: 't2' })
  const next = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect(await next.find({ type: 'Text', text: /next\.ts/ })).toBeDefined()
  expect(await next.find({ type: 'Text', text: /totals\.ts/ })).toBeUndefined()
  await next.unmount()
})

test('a missing state file leaves the pane empty, not broken', async ($, on) => {
  const status: string[] = []
  engine(on, status, { text: null })
  await $.session.start({ cwd: '/repo', surface: 'desktop', isInteractive: true })
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect((await ui.find({ type: 'Text', text: /no checks/ }))?.text).toMatch(/no checks yet/)
  await ui.unmount()
})

test('an affecting edit draws a card per entity: change, diff, chain and invariants', async ($, on) => {
  const status: string[] = []
  const rec = { ts: '2026-10-24T10:05:00-0500', mode: 'touched', exit: 2, tier: 'affecting',
    files: [{ path: 'src/types.ts', tier: 'affecting',
      signals: [{ kind: 'declaration', name: 'ItemRecord', entity: 'Item', change: 'changed', diff: DIFF }],
      domains: ['demo'] }],
    domains: ['demo'], message: 'ontology: src/types.ts changes what ontology/demo.md describes' }
  engine(on, status, { text: JSON.stringify(rec) + '\n' }, ONTOLOGY)
  await $.session.start({ cwd: '/repo', surface: 'desktop', isInteractive: true })

  for (const surface of ['terminal', 'desktop'] as const) {
    const ui = await $.ui.mount({ ...PANE, surface })
    // the card names the entity, then its ontology description on its own line
    expect(await ui.find({ type: 'Text', text: /^Item$/ })).toBeDefined()
    expect(await ui.find({ type: 'Text', text: /^a product line/ })).toBeDefined()
    // what changed, in which declaration, as the changed lines alone; the full diff is behind a toggle
    expect((await ui.find({ type: 'Text', text: /ItemRecord changed in/ }))?.text).toMatch(/src\/types\.ts/)
    expect((await ui.find({ type: 'Text', text: /weight: number/ }))?.text).toMatch(/^\s*\+/)
    expect(await ui.find({ type: 'Code' })).toBeUndefined()
    // rules at risk: the one that names the changed field; the entity's other rules are folded
    expect(await ui.find({ type: 'Text', text: /weight.*is positive/ })).toBeDefined()
    expect(await ui.find({ type: 'Text', text: /^no gate$/ })).toBeDefined()
    expect(await ui.find({ type: 'Text', text: /larger than any Item/ })).toBeUndefined()
    expect(await ui.find({ type: 'Text', text: /An Order has a date/ })).toBeUndefined()
    // relationships: none names weight, so none is at risk; the chain is behind a toggle
    expect(await ui.find({ type: 'Text', text: /none at risk/ })).toBeDefined()
    expect(await ui.find({ type: 'Text', text: /CONTAINS/ })).toBeUndefined()
    await ui.unmount()
  }

  // the toggles unfold the rest: the entity's rules, every rule, every relationship, the full diff
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  const press = async (re: RegExp) => {
    const b = await ui.find({ type: 'Button', text: re })
    expect(b?.key).toBeDefined()
    await $.ui.press({ plugin: 'ontology-observer', key: b!.key!, requestId: 'ontology', surface: 'desktop' })
  }
  await press(/about Item \(3\)/)
  expect(await ui.find({ type: 'Text', text: /larger than any Item/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /^gate  itemPlacement\.test\.ts$/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /is positive.*\(at risk\)/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /An Order has a date/ })).toBeUndefined()
  await press(/all \(4\)/)
  expect(await ui.find({ type: 'Text', text: /An Order has a date/ })).toBeDefined()
  await press(/all \(2\)/)
  expect((await ui.find({ type: 'Text', text: /CONTAINS/ }))?.text).toMatch(/\(Order\)-\[CONTAINS\]->\(Item\)/)
  expect(await ui.find({ type: 'Text', text: /SHIPPED_IN/ })).toBeDefined()
  await press(/full diff/)
  const code = await ui.find({ type: 'Code' })
  expect(code?.props.source).toContain('+  weight: number;')
  expect(code?.props.format).toBe('diff')
  await ui.unmount()
})

test('without an ontology directory the card still names the entity and the change', async ($, on) => {
  const status: string[] = []
  const rec = { ts: '2026-10-24T10:05:00-0500', mode: 'touched', exit: 2, tier: 'affecting',
    files: [{ path: 'src/types.ts', tier: 'affecting',
      signals: [{ kind: 'declaration', name: 'Item', entity: 'Item', change: 'added' }], domains: ['demo'] }],
    domains: ['demo'], message: '' }
  engine(on, status, { text: JSON.stringify(rec) + '\n' })
  await $.session.start({ cwd: '/repo', surface: 'desktop', isInteractive: true })
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect((await ui.find({ type: 'Text', text: /^Item$/ }))?.text).toBe('Item')
  expect((await ui.find({ type: 'Text', text: /Item added in/ }))?.text).toMatch(/src\/types\.ts/)
  await ui.unmount()
})

test('each issue is a bordered box with fix, explore and leave actions', async ($, on) => {
  const status: string[] = []
  const submitted: string[] = []
  const lines = [
    { ts: '2026-10-24T10:00:00-0500', mode: 'validate', exit: 0, domains: ['demo'], errors: 0, warnings: 1,
      problems: ['warn: demo.md: invariant without a gate: Every Item has a price.'] },
    { ts: '2026-10-24T10:05:00-0500', mode: 'touched', exit: 2, tier: 'affecting',
      files: [{ path: 'src/types.ts', tier: 'affecting',
        signals: [{ kind: 'declaration', name: 'ItemRecord', entity: 'Item', change: 'changed', diff: DIFF }], domains: ['demo'] }],
      domains: ['demo'], message: 'ontology: src/types.ts changes what ontology/demo.md describes' },
  ]
  engine(on, status, { text: lines.map(l => JSON.stringify(l)).join('\n') + '\n' }, ONTOLOGY, submitted)
  on('turn.complete', (_, e) => ({ text: e.answer }))
  const turnEnds = () => $.turn.complete({ reason: 'answer', answer: 'done', durationMs: 1, isAborted: false, turnId: 't1' })
  await $.session.start({ cwd: '/repo', surface: 'desktop', isInteractive: true })

  for (const surface of ['terminal', 'desktop'] as const) {
    const ui = await $.ui.mount({ ...PANE, surface })
    // the block comes first, as an error, with the rules the change puts at risk
    const block = await ui.find({ type: 'Text', text: /not updated for Item/ })
    expect(block?.text).toMatch(/ItemRecord changed in src\/types\.ts/)
    expect(await ui.find({ type: 'Text', text: /weight.*is positive/ })).toBeDefined()
    expect(await ui.find({ type: 'Text', text: /^no gate$/ })).toBeDefined()
    expect(await ui.find({ type: 'Text', text: /larger than any Item/ })).toBeUndefined()
    // then the gate warning
    expect((await ui.find({ type: 'Text', text: /No gate: Every Item has a price/ }))?.text).toBeDefined()
    // three actions on the first issue
    const fix = await ui.find({ type: 'Button', text: /Fix it/ })
    const look = await ui.find({ type: 'Button', text: /Explore issue/ })
    const leave = await ui.find({ type: 'Button', text: /Leave it/ })
    expect(fix?.key).toBeDefined()
    expect(look?.key).toBeDefined()
    expect(leave?.key).toBeDefined()
    await ui.unmount()
  }

  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  const fix = await ui.find({ type: 'Button', text: /Fix it/ })
  await $.ui.press({ plugin: 'ontology-observer', key: fix!.key!, requestId: 'ontology', surface: 'desktop' })
  expect(submitted.at(-1)).toMatch(/ontology\/demo\.md/)
  expect(submitted.at(-1)).toMatch(/ItemRecord/)
  expect(submitted.at(-1)).toMatch(/It adds weight\./)
  await turnEnds() // the fix turn ran; the actions are back

  const look = await ui.find({ type: 'Button', text: /Explore issue/ })
  await $.ui.press({ plugin: 'ontology-observer', key: look!.key!, requestId: 'ontology', surface: 'desktop' })
  const explore = submitted.at(-1) ?? ''
  // a brainstorming chat, seeded with the rule, its gate, and the disagreement that names the entity
  expect(explore).toMatch(/brainstorm/i)
  expect(explore).toMatch(/without editing/i)
  expect(explore).toMatch(/larger than any Item.*itemPlacement\.test\.ts/)
  expect(explore).toMatch(/Every Item has a price.*no gate/)
  expect(explore).toMatch(/Order-to-item margin/)
  expect(explore).not.toMatch(/order before it in size/)
  await turnEnds()

  const leave = await ui.find({ type: 'Button', text: /Leave it/ })
  await $.ui.press({ plugin: 'ontology-observer', key: leave!.key!, requestId: 'ontology', surface: 'desktop' })
  await ui.unmount()

  // left alone: gone from the pane, counted, and still gone on a fresh draw
  const again = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect(await again.find({ type: 'Text', text: /not updated for Item/ })).toBeUndefined()
  expect(await again.find({ type: 'Text', text: /1 left alone/ })).toBeDefined()
  expect(await again.find({ type: 'Text', text: /^LEFT ALONE$/ })).toBeUndefined()
  // the gate warning is still there with its own actions
  expect(await again.find({ type: 'Text', text: /No gate: Every Item has a price/ })).toBeDefined()
  const fixGate = await again.find({ type: 'Button', text: /Fix it/ })
  await $.ui.press({ plugin: 'ontology-observer', key: fixGate!.key!, requestId: 'ontology', surface: 'desktop' })
  expect(submitted.at(-1)).toMatch(/gate/i)
  expect(submitted.at(-1)).toMatch(/Every Item has a price/)
  // Show lists it, dim, with a way back; Take it back reopens it with its actions
  const show = await again.find({ type: 'Button', text: /^Show$/ })
  await $.ui.press({ plugin: 'ontology-observer', key: show!.key!, requestId: 'ontology', surface: 'desktop' })
  expect(await again.find({ type: 'Text', text: /^LEFT ALONE$/ })).toBeDefined()
  const back = await again.find({ type: 'Button', text: /Take it back/ })
  await $.ui.press({ plugin: 'ontology-observer', key: back!.key!, requestId: 'ontology', surface: 'desktop' })
  expect(await again.find({ type: 'Text', text: /not updated for Item/ })).toBeDefined()
  expect(await again.find({ type: 'Text', text: /left alone/ })).toBeUndefined()
  await again.unmount()
})

test('a pressed action shows in the box until the turn it started ends', async ($, on) => {
  const status: string[] = []
  const submitted: string[] = []
  const lines = [
    { ts: '2026-10-24T10:00:00-0500', mode: 'validate', exit: 0, domains: ['demo'], errors: 0, warnings: 1,
      problems: ['warn: demo.md: invariant without a gate: Every Item has a price.'] },
  ]
  engine(on, status, { text: lines.map(l => JSON.stringify(l)).join('\n') + '\n' }, ONTOLOGY, submitted)
  on('turn.complete', (_, e) => ({ text: e.answer }))
  await $.session.start({ cwd: '/repo', surface: 'desktop', isInteractive: true })

  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  const fix = await ui.find({ type: 'Button', text: /Fix it/ })
  await $.ui.press({ plugin: 'ontology-observer', key: fix!.key!, requestId: 'ontology', surface: 'desktop' })
  // the box says what is happening, and its actions are gone while it does
  expect((await ui.find({ type: 'Text', text: /Fixing in chat/ }))?.text).toMatch(/Fixing in chat/)
  expect(await ui.find({ type: 'Button', text: /Fix it/ })).toBeUndefined()
  expect(await ui.find({ type: 'Button', text: /Explore issue/ })).toBeUndefined()
  await ui.unmount()

  // the turn the prompt started ends: the actions come back
  await $.turn.complete({ reason: 'answer', answer: 'done', durationMs: 1, isAborted: false, turnId: 't1' })
  const after = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect(await after.find({ type: 'Text', text: /Fixing in chat/ })).toBeUndefined()
  expect(await after.find({ type: 'Button', text: /Fix it/ })).toBeDefined()
  await after.unmount()
})


test('every rule is on the pane, grouped as the file groups them, unfolding on request', async ($, on) => {
  const status: string[] = []
  engine(on, status, { text: '' }, ONTOLOGY)
  await $.session.start({ cwd: '/repo', surface: 'desktop', isInteractive: true })
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect((await ui.find({ type: 'Text', text: /4 in ontology\/demo\.md/ }))?.text).toMatch(/3 without a gate/)
  const contents = await ui.find({ type: 'Button', text: /Contents \(2\)/ })
  expect(contents?.text).toMatch(/^▸/)
  expect(await ui.find({ type: 'Button', text: /Dates \(2\)/ })).toBeDefined()
  // folded: no rule text on the pane
  expect(await ui.find({ type: 'Text', text: /larger than any Item/ })).toBeUndefined()
  await $.ui.press({ plugin: 'ontology-observer', key: contents!.key!, requestId: 'ontology', surface: 'desktop' })
  expect((await ui.find({ type: 'Button', text: /Contents \(2\)/ }))?.text).toMatch(/^▾/)
  expect(await ui.find({ type: 'Text', text: /larger than any Item/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /^gate  itemPlacement/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /Every Item has a price/ })).toBeDefined()
  // the file's status markers are bookkeeping, not part of the rule
  expect(await ui.find({ type: 'Text', text: /confirmed:|\(inferred\)/ })).toBeUndefined()
  expect(await ui.find({ type: 'Text', text: /An Order has a date/ })).toBeUndefined()
  await ui.unmount()
})

test('an edit to a rule\'s gate file is an issue box naming the rule, with fix, explore and leave', async ($, on) => {
  const status: string[] = []
  const submitted: string[] = []
  const lines = [
    { ts: '2026-10-25T07:48:24-0500', mode: 'touched', exit: 2, tier: 'affecting',
      files: [{ path: 'src/fit.ts', tier: 'affecting',
        signals: [{ kind: 'gate-file', name: 'fit.ts', invariant: 'An Order is larger than any Item in it.', gate: '`fit.ts:findItemsLargerThanOrder`',
          match: 'function', functions: ['findItemsLargerThanOrder'], lines: [[75, 75]],
          diff: "@@ -74,2 +74,3 @@\n export function findItemsLargerThanOrder() {\n+  console.log('fit check');\n   const orders = [];" }], domains: ['demo'] }],
      domains: ['demo'], message: 'ontology: src/fit.ts changes what ontology/demo.md describes' },
  ]
  engine(on, status, { text: lines.map(l => JSON.stringify(l)).join('\n') + '\n' }, ONTOLOGY, submitted)
  on('turn.complete', (_, e) => ({ text: e.answer }))
  await $.session.start({ cwd: '/repo', surface: 'desktop', isInteractive: true })

  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  // where: file, function and line in the title, the full path under it
  const title = await ui.find({ type: 'Text', text: /fit\.ts › findItemsLargerThanOrder, line 75 changed/ })
  expect(title?.text).toMatch(/enforces the rule "An Order is larger than any Item in it\."/)
  expect(title?.text).toMatch(/ontology\/demo\.md was not updated/)
  expect(await ui.find({ type: 'Text', text: /^in src\/fit\.ts$/ })).toBeDefined()
  // what: the changed line, and why this rule was flagged
  expect(await ui.find({ type: 'Text', text: /\+  console\.log\('fit check'\);/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /findItemsLargerThanOrder changed, and this rule's gate names it/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /^the rule this code enforces$/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /rules at risk/ })).toBeUndefined()
  expect(await ui.find({ type: 'Text', text: /^ERROR$/ })).toBeDefined()
  expect(await ui.find({ type: 'Button', text: /Explore issue/ })).toBeDefined()
  expect(await ui.find({ type: 'Button', text: /Leave it/ })).toBeDefined()

  const fix = await ui.find({ type: 'Button', text: /Fix it/ })
  await $.ui.press({ plugin: 'ontology-observer', key: fix!.key!, requestId: 'ontology', surface: 'desktop' })
  const fixText = submitted.at(-1) ?? ''
  expect(fixText).toMatch(/src\/fit\.ts › findItemsLargerThanOrder, line 75/)
  expect(fixText).toMatch(/console\.log\('fit check'\)/)
  expect(fixText).toMatch(/An Order is larger than any Item in it\./)
  expect(fixText).toMatch(/ontology\/demo\.md/)
  expect(fixText).toMatch(/ontology-skip:/)
  await $.turn.complete({ reason: 'answer', answer: 'done', durationMs: 1, isAborted: false, turnId: 't1' })

  const look = await ui.find({ type: 'Button', text: /Explore issue/ })
  await $.ui.press({ plugin: 'ontology-observer', key: look!.key!, requestId: 'ontology', surface: 'desktop' })
  const explore = submitted.at(-1) ?? ''
  expect(explore).toMatch(/larger than any Item.*itemPlacement\.test\.ts/)
  expect(explore).toMatch(/Order-to-item margin/)
  await ui.unmount()
})

test('a rule gated by another function of the changed file says which function changed and which one its gate is', async ($, on) => {
  const status: string[] = []
  const lines = [
    { ts: '2026-10-25T09:00:00-0500', mode: 'touched', exit: 2, tier: 'affecting',
      files: [{ path: 'src/fit.ts', tier: 'affecting',
        signals: [{ kind: 'gate-file', name: 'fit.ts', invariant: 'Every Item has a price.', gate: '`fit.ts:priceOf`',
          match: 'same-file', gate_functions: ['priceOf'], functions: ['findItemsLargerThanOrder'], lines: [[75, 75]],
          diff: "@@ -74,2 +74,3 @@\n+  console.log('fit check');" }], domains: ['demo'] }],
      domains: ['demo'], message: '' },
  ]
  engine(on, status, { text: lines.map(l => JSON.stringify(l)).join('\n') + '\n' }, ONTOLOGY)
  await $.session.start({ cwd: '/repo', surface: 'desktop', isInteractive: true })
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect(await ui.find({ type: 'Text', text: /fit\.ts › findItemsLargerThanOrder, line 75 changed/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /findItemsLargerThanOrder changed, not priceOf, which this rule's gate names\. Check whether priceOf calls it\./ })).toBeDefined()
  await ui.unmount()
})

test('the end-of-turn check carries each rule\'s acceptance evidence: failed is ERROR with the output, unavailable is WARNING, the rest are rows', async ($, on) => {
  const status: string[] = []
  const submitted: string[] = []
  const rec = { ts: '2026-11-04T11:40:00-0500', mode: 'changed', exit: 0, tier: 'none', files: [], domains: [],
    ontology_changed: false, skip: null, base: null, staged: false, message: '', review: 'not_required',
    verification: [
      { domain: 'demo', rule: 'An Order is larger than any Item in it.', status: 'failed', command: ['python3', '-m', 'pytest', 'tests/test_fit.py', '-q'], exit: 1, output: '/repo/.claude/ontology-state.evidence/1.log' },
      { domain: 'demo', rule: 'Every Item has a price.', status: 'passed', command: ['python3', '-m', 'pytest', 'tests/test_price.py', '-q'], exit: 0, output: '/repo/.claude/ontology-state.evidence/2.log' },
      { domain: 'demo', rule: 'An Order has a date.', status: 'stale', command: ['python3', '-m', 'pytest', 'tests/test_date.py', '-q'], exit: 0, output: '/repo/.claude/ontology-state.evidence/3.log' },
      { domain: 'demo', rule: "A Item's `weight` is positive.", status: 'not_run' },
      { domain: 'demo', rule: 'Start is before end.', status: 'unavailable', command: ['/missing/command'], exit: null, output: '/repo/.claude/ontology-state.evidence/5.log' },
    ] }
  const logs = { '/repo/.claude/ontology-state.evidence/1.log': 'FAILED tests/test_fit.py::test_order_larger - AssertionError: expected [] to have length 1\n1 failed in 0.1s\n' }
  const file = { text: '' }
  engine(on, status, file, ONTOLOGY, submitted, logs)
  on('turn.complete', (_, e) => ({ text: e.answer }))
  await $.session.start({ cwd: '/repo', surface: 'desktop', isInteractive: true })
  // this session's end-of-turn check records the evidence
  file.text = JSON.stringify(rec) + '\n'
  await $.classic.Stop({ stop_hook_active: false })

  for (const surface of ['terminal', 'desktop'] as const) {
    const ui = await $.ui.mount({ ...PANE, surface })
    // the failed check is an ERROR issue: the rule, the command that ran, and the output it left
    expect((await ui.find({ type: 'Text', text: /acceptance check fails/ }))?.text).toMatch(/An Order is larger than any Item in it/)
    expect(await ui.find({ type: 'Text', text: /^ERROR$/ })).toBeDefined()
    expect(await ui.find({ type: 'Text', text: /python3 -m pytest tests\/test_fit\.py -q/ })).toBeDefined()
    expect(await ui.find({ type: 'Text', text: /AssertionError: expected \[\] to have length 1/ })).toBeDefined()
    // a check that could not run is a WARNING, not a pass
    expect((await ui.find({ type: 'Text', text: /could not run/ }))?.text).toMatch(/Start is before end/)
    // stale and not-run rules are rows under VERIFIED, not issue boxes
    expect(await ui.find({ type: 'Text', text: /acceptance check.*An Order has a date/ })).toBeUndefined()
    expect(await ui.find({ type: 'Text', text: /^VERIFIED/ })).toBeDefined()
    expect(await ui.find({ type: 'Text', text: /1 of 5 passed: 1 failed, 1 stale, 1 not run, 1 could not run/ })).toBeDefined()
    expect(await ui.find({ type: 'Text', text: /^✓ Every Item has a price/ })).toBeDefined()
    expect((await ui.find({ type: 'Text', text: /^▲ An Order has a date/ }))?.text).toMatch(/stale/)
    expect((await ui.find({ type: 'Text', text: /^· A Item's weight is positive/ }))?.text).toMatch(/not run/)
    // the status line still reports the review gate, not the evidence
    expect(status.at(-1)).toMatch(/ontology: passed/)
    await ui.unmount()
  }

  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  // Fix it on the failed check: the rule, the output, and the exact command to rerun
  const fix = await ui.find({ type: 'Button', text: /Fix it/ })
  await $.ui.press({ plugin: 'ontology-observer', key: fix!.key!, requestId: 'ontology', surface: 'desktop' })
  const fixText = submitted.at(-1) ?? ''
  expect(fixText).toMatch(/An Order is larger than any Item in it\./)
  expect(fixText).toMatch(/AssertionError: expected \[\] to have length 1/)
  expect(fixText).toMatch(/python3 \.claude\/skills\/ontology-driven-dev\/scripts\/ontology_verify\.py --rule 'An Order is larger than any Item in it\.' --domain demo -- python3 -m pytest tests\/test_fit\.py -q/)
  await $.turn.complete({ reason: 'answer', answer: 'done', durationMs: 1, isAborted: false, turnId: 't1' })

  // Verify on a stale row reruns the command it recorded
  const stale = await ui.find({ type: 'Button', text: /Verify An Order has a date/ })
  await $.ui.press({ plugin: 'ontology-observer', key: stale!.key!, requestId: 'ontology', surface: 'desktop' })
  expect(submitted.at(-1)).toMatch(/python3 \.claude\/skills\/ontology-driven-dev\/scripts\/ontology_verify\.py --rule 'An Order has a date\.' --domain demo -- python3 -m pytest tests\/test_date\.py -q/)
  await $.turn.complete({ reason: 'answer', answer: 'done', durationMs: 1, isAborted: false, turnId: 't2' })

  // Verify on a never-run rule asks for a command to be chosen, naming the rule and that it has no gate
  const fresh = await ui.find({ type: 'Button', text: /Verify A Item's weight is positive/ })
  await $.ui.press({ plugin: 'ontology-observer', key: fresh!.key!, requestId: 'ontology', surface: 'desktop' })
  const freshText = submitted.at(-1) ?? ''
  expect(freshText).toMatch(/A Item's weight is positive\./)
  expect(freshText).toMatch(/no gate/)
  // an apostrophe and backticks in the rule survive the shell: single quotes, the apostrophe spliced in
  expect(freshText).toContain("ontology_verify.py --rule 'A Item'\\''s `weight` is positive.' --domain demo -- <command>")
  // a passed row has nothing to press
  expect(await ui.find({ type: 'Button', text: /Verify Every Item has a price/ })).toBeUndefined()
  await ui.unmount()
})

test('a record without verification draws no VERIFIED section', async ($, on) => {
  const status: string[] = []
  engine(on, status, { text: TEXT }, ONTOLOGY)
  await $.session.start({ cwd: '/repo', surface: 'desktop', isInteractive: true })
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect(await ui.find({ type: 'Text', text: /^VERIFIED/ })).toBeUndefined()
  expect(await ui.find({ type: 'Text', text: /acceptance check/ })).toBeUndefined()
  await ui.unmount()
})

test('verify prompts quote every argument for the shell and name the runner where it is installed', async ($, on) => {
  const status: string[] = []
  const submitted: string[] = []
  const rec = { ts: '2026-11-04T12:00:00-0500', mode: 'changed', exit: 0, tier: 'none', files: [], domains: [],
    ontology_changed: false, skip: null, base: null, staged: false, message: '', review: 'not_required',
    verification: [
      { domain: 'demo', rule: 'An Order has a date.', status: 'stale', command: ['python3', '-c', 'assert 1 == 1', '--name', 'a$b'], exit: 0, output: '/repo/.claude/ontology-state.evidence/3.log' },
    ] }
  engine(on, status, { text: JSON.stringify(rec) + '\n' }, ONTOLOGY, submitted, {}, '/repo/ontology/scripts')
  on('turn.complete', (_, e) => ({ text: e.answer }))
  await $.session.start({ cwd: '/repo', surface: 'desktop', isInteractive: true })
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  const stale = await ui.find({ type: 'Button', text: /Verify An Order has a date/ })
  await $.ui.press({ plugin: 'ontology-observer', key: stale!.key!, requestId: 'ontology', surface: 'desktop' })
  const text = submitted.at(-1) ?? ''
  // the tracked copy wins when it exists; a multiword argument and a $ keep their boundaries and meaning
  expect(text).toContain("python3 ontology/scripts/ontology_verify.py --rule 'An Order has a date.' --domain demo -- python3 -c 'assert 1 == 1' --name 'a$b'")
  await ui.unmount()
})

test('verify prompts name the rule\'s domain, so the same wording in two domains still selects one rule', async ($, on) => {
  const status: string[] = []
  const submitted: string[] = []
  const rec = { ts: '2026-11-04T12:00:00-0500', mode: 'changed', exit: 0, tier: 'none', files: [], domains: [],
    ontology_changed: false, skip: null, base: null, staged: false, message: '', review: 'not_required',
    verification: [{ domain: 'billing', rule: 'An Order has a date.', status: 'stale', command: ['pytest', '-q'], exit: 0, output: '/repo/.claude/ontology-state.evidence/3.log' }] }
  engine(on, status, { text: JSON.stringify(rec) + '\n' }, ONTOLOGY, submitted, {}, '/repo/ontology/scripts')
  on('turn.complete', (_, e) => ({ text: e.answer }))
  await $.session.start({ cwd: '/repo', surface: 'desktop', isInteractive: true })
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  const b = await ui.find({ type: 'Button', text: /Verify An Order has a date/ })
  await $.ui.press({ plugin: 'ontology-observer', key: b!.key!, requestId: 'ontology', surface: 'desktop' })
  expect(submitted.at(-1)).toContain("--rule 'An Order has a date.' --domain billing -- pytest -q")
  await ui.unmount()
})

test('a failed check shows only a log the evidence folder holds, never a path elsewhere or a link', async ($, on) => {
  const status: string[] = []
  const submitted: string[] = []
  const failed = (rule: string, output: string) => ({ domain: 'demo', rule, status: 'failed', command: ['pytest', '-q'], exit: 1, output })
  const rec = { ts: '2026-11-04T12:00:00-0500', mode: 'changed', exit: 0, tier: 'none', files: [], domains: [],
    ontology_changed: false, skip: null, base: null, staged: false, message: '', review: 'not_required',
    verification: [
      failed('An Order has a date.', '/Users/me/.ssh/id_rsa'),
      failed('Every Item has a price.', '/repo/.claude/ontology-state.evidence/../../secrets.env'),
      failed('Start is before end.', '/repo/.claude/ontology-state.evidence/link.log'),
      failed('An Order is larger than any Item in it.', '/repo/.claude/ontology-state.evidence/1.log'),
    ] }
  const logs = {
    '/Users/me/.ssh/id_rsa': 'PRIVATE KEY one',
    '/repo/.claude/ontology-state.evidence/../../secrets.env': 'PRIVATE KEY two',
    '/repo/.claude/ontology-state.evidence/link.log': 'PRIVATE KEY three',
    '/repo/.claude/ontology-state.evidence/1.log': 'AssertionError: real output',
  }
  const file = { text: '' }
  engine(on, status, file, ONTOLOGY, submitted, logs)
  on('turn.complete', (_, e) => ({ text: e.answer }))
  await $.session.start({ cwd: '/repo', surface: 'desktop', isInteractive: true })
  file.text = JSON.stringify(rec) + '\n'
  await $.classic.Stop({ stop_hook_active: false })
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect(await ui.find({ type: 'Text', text: /AssertionError: real output/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /PRIVATE KEY/ })).toBeUndefined()
  for (const button of await ui.findAll({ type: 'Button', text: /Fix it/ })) {
    await $.ui.press({ plugin: 'ontology-observer', key: button.key!, requestId: 'ontology', surface: 'desktop' })
    await $.turn.complete({ reason: 'answer', answer: 'done', durationMs: 1, isAborted: false, turnId: button.key! })
  }
  expect(submitted.length).toBe(4)
  expect(submitted.join('\n')).not.toMatch(/PRIVATE KEY/)
  await ui.unmount()
})

test('leaving one run\'s check card alone does not hide a later run\'s failure', async ($, on) => {
  const status: string[] = []
  const check = (ts: string, status: string, n: number) => ({ ts, mode: 'changed', exit: 0, tier: 'none', files: [], domains: [],
    ontology_changed: false, skip: null, base: null, staged: false, message: '', review: 'not_required',
    verification: [{ domain: 'demo', rule: 'An Order has a date.', status, command: ['pytest', '-q'], exit: status === 'failed' ? 1 : null, output: `/repo/.claude/ontology-state.evidence/${n}.log` }] })
  const file = { text: '' }
  engine(on, status, file, ONTOLOGY, [], { '/repo/.claude/ontology-state.evidence/2.log': 'AssertionError: no date' })
  await $.session.start({ cwd: '/repo', surface: 'desktop', isInteractive: true })
  file.text = JSON.stringify(check('2026-11-04T12:00:00-0500', 'unavailable', 1)) + '\n'
  await $.classic.Stop({ stop_hook_active: false })
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  const leave = await ui.find({ type: 'Button', text: /Leave it/ })
  await $.ui.press({ plugin: 'ontology-observer', key: leave!.key!, requestId: 'ontology', surface: 'desktop' })
  await ui.unmount()

  file.text += JSON.stringify(check('2026-11-04T13:00:00-0500', 'failed', 2)) + '\n'
  await $.classic.Stop({ stop_hook_active: false })
  const again = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect(await again.find({ type: 'Text', text: /acceptance check fails/ })).toBeDefined()
  expect(await again.find({ type: 'Text', text: /AssertionError: no date/ })).toBeDefined()
  await again.unmount()
})

test('a check that passed only in the worktree never asks to change the index', async ($, on) => {
  const status: string[] = []
  const submitted: string[] = []
  const rec = { ts: '2026-11-04T12:00:00-0500', mode: 'changed', exit: 0, tier: 'none', files: [], domains: [],
    ontology_changed: false, skip: null, base: null, staged: true, message: '', review: 'not_required',
    verification: [{ domain: 'demo', rule: 'An Order has a date.', status: 'worktree_only', command: ['pytest', '-q'], exit: 0, output: '/repo/.claude/ontology-state.evidence/1.log' }] }
  const file = { text: '' }
  engine(on, status, file, ONTOLOGY, submitted)
  on('turn.complete', (_, e) => ({ text: e.answer }))
  await $.session.start({ cwd: '/repo', surface: 'desktop', isInteractive: true })
  file.text = JSON.stringify(rec) + '\n'
  await $.classic.Stop({ stop_hook_active: false })
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  const b = await ui.find({ type: 'Button', text: /Verify An Order has a date/ })
  await $.ui.press({ plugin: 'ontology-observer', key: b!.key!, requestId: 'ontology', surface: 'desktop' })
  const text = submitted.at(-1) ?? ''
  expect(text).toMatch(/Leave the index as it is/)
  expect(text).not.toMatch(/\bstage\b|git add/i)
  await ui.unmount()
})

test('a log too large to read whole is named, not read', async ($, on) => {
  const status: string[] = []
  const log = '/repo/.claude/ontology-state.evidence/1.log'
  const rec = { ts: '2026-11-04T12:00:00-0500', mode: 'changed', exit: 0, tier: 'none', files: [], domains: [],
    ontology_changed: false, skip: null, base: null, staged: false, message: '', review: 'not_required',
    verification: [{ domain: 'demo', rule: 'An Order has a date.', status: 'failed', command: ['pytest', '-q'], exit: 1, output: log }] }
  const file = { text: '' }
  engine(on, status, file, ONTOLOGY, [], { [log]: 'x'.repeat(300 * 1024) + 'LAST LINE' })
  await $.session.start({ cwd: '/repo', surface: 'desktop', isInteractive: true })
  file.text = JSON.stringify(rec) + '\n'
  await $.classic.Stop({ stop_hook_active: false })
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect(await ui.find({ type: 'Text', text: /too large to show here/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /LAST LINE/ })).toBeUndefined()
  await ui.unmount()
})

for (const folder of ['.claude', 'ontology-state.evidence']) {
  test(`a linked ${folder} folder shows no log, since it lists files from wherever it points`, async ($, on) => {
    const status: string[] = []
    const rec = { ts: '2026-11-04T12:00:00-0500', mode: 'changed', exit: 0, tier: 'none', files: [], domains: [],
      ontology_changed: false, skip: null, base: null, staged: false, message: '', review: 'not_required',
      verification: [{ domain: 'demo', rule: 'An Order has a date.', status: 'failed', command: ['pytest', '-q'], exit: 1, output: '/repo/.claude/ontology-state.evidence/1.log' }] }
    const file = { text: '' }
    engine(on, status, file, ONTOLOGY, [], { '/repo/.claude/ontology-state.evidence/1.log': 'PRIVATE KEY' }, INSTALLED, [folder])
    await $.session.start({ cwd: '/repo', surface: 'desktop', isInteractive: true })
    file.text = JSON.stringify(rec) + '\n'
    await $.classic.Stop({ stop_hook_active: false })
    const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
    expect(await ui.find({ type: 'Text', text: /acceptance check fails/ })).toBeDefined()
    expect(await ui.find({ type: 'Text', text: /PRIVATE KEY/ })).toBeUndefined()
    await ui.unmount()
  })
}

test('a rule in a file named apart from its domain is found in that file', async ($, on) => {
  const status: string[] = []
  const submitted: string[] = []
  const rec = { ts: '2026-11-04T12:00:00-0500', mode: 'changed', exit: 0, tier: 'none', files: [], domains: [],
    ontology_changed: false, skip: null, base: null, staged: false, message: '', review: 'not_required',
    verification: [{ domain: 'orders', rule: 'An Order is larger than any Item in it.', status: 'not_run' }] }
  const file = { text: JSON.stringify(rec) + '\n' }
  // demo.md declares domain: orders in its front matter
  engine(on, status, file, ONTOLOGY.replace('domain: demo', 'domain: orders'), submitted)
  on('turn.complete', (_, e) => ({ text: e.answer }))
  await $.session.start({ cwd: '/repo', surface: 'desktop', isInteractive: true })
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  const b = await ui.find({ type: 'Button', text: /Verify An Order is larger/ })
  await $.ui.press({ plugin: 'ontology-observer', key: b!.key!, requestId: 'ontology', surface: 'desktop' })
  const text = submitted.at(-1) ?? ''
  expect(text).toContain('ontology/demo.md')
  expect(text).not.toContain('ontology/orders.md')
  expect(text).toMatch(/Its gate is/)
  await ui.unmount()
})

test('a check in the same second as the one an edit followed still clears the stale mark', async ($, on) => {
  const status: string[] = []
  const passed = (run: string) => ({ ts: '2026-11-04T13:00:00-0500', run, mode: 'changed', exit: 0, tier: 'none', files: [], domains: [],
    ontology_changed: false, skip: null, base: null, staged: false, message: '', review: 'not_required',
    verification: [{ domain: 'demo', rule: 'Every Item has a price.', status: 'passed', command: ['pytest', '-q'], exit: 0, output: '/repo/.claude/ontology-state.evidence/2.log' }] })
  const file = { text: '' }
  engine(on, status, file, ONTOLOGY)
  await $.session.start({ cwd: '/repo', surface: 'desktop', isInteractive: true })
  file.text = JSON.stringify(passed('a1')) + '\n'
  await $.classic.Stop({ stop_hook_active: false })
  await $.classic.PostToolUse({ tool_name: 'Bash', tool_input: { command: 'make' }, tool_response: {}, tool_use_id: 't1' })
  // the next check lands within the same second, so only its run id is new
  file.text += JSON.stringify(passed('b2')) + '\n'
  await $.classic.Stop({ stop_hook_active: false })
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect(await ui.find({ type: 'Text', text: /^✓ Every Item has a price/ })).toBeDefined()
  await ui.unmount()
})

test('a pass recorded before this session is stale until this session\'s first check', async ($, on) => {
  const status: string[] = []
  const passed = (ts: string) => ({ ts, mode: 'changed', exit: 0, tier: 'none', files: [], domains: [],
    ontology_changed: false, skip: null, base: null, staged: false, message: '', review: 'not_required',
    verification: [{ domain: 'demo', rule: 'Every Item has a price.', status: 'passed', command: ['pytest', '-q'], exit: 0, output: '/repo/.claude/ontology-state.evidence/2.log' }] })
  // the repo may have changed outside Claude since the last session's check
  const file = { text: JSON.stringify(passed('2026-11-03T17:00:00-0500')) + '\n' }
  engine(on, status, file, ONTOLOGY)
  await $.session.start({ cwd: '/repo', surface: 'desktop', isInteractive: true })
  const before = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect((await before.find({ type: 'Text', text: /^▲ Every Item has a price/ }))?.text).toMatch(/stale/)
  expect(await before.find({ type: 'Button', text: /Verify Every Item has a price/ })).toBeDefined()
  await before.unmount()

  file.text += JSON.stringify(passed('2026-11-04T09:00:00-0500')) + '\n'
  await $.classic.Stop({ stop_hook_active: false })
  const after = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect(await after.find({ type: 'Text', text: /^✓ Every Item has a price/ })).toBeDefined()
  await after.unmount()
})

test('without the runner anywhere the prompt says so instead of naming a missing file', async ($, on) => {
  const status: string[] = []
  const submitted: string[] = []
  const rec = { ts: '2026-11-04T12:00:00-0500', mode: 'changed', exit: 0, tier: 'none', files: [], domains: [],
    ontology_changed: false, skip: null, base: null, staged: false, message: '', review: 'not_required',
    verification: [{ domain: 'demo', rule: 'An Order has a date.', status: 'not_run' }] }
  engine(on, status, { text: JSON.stringify(rec) + '\n' }, ONTOLOGY, submitted, {}, '/nowhere')
  on('turn.complete', (_, e) => ({ text: e.answer }))
  await $.session.start({ cwd: '/repo', surface: 'desktop', isInteractive: true })
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  const b = await ui.find({ type: 'Button', text: /Verify An Order has a date/ })
  await $.ui.press({ plugin: 'ontology-observer', key: b!.key!, requestId: 'ontology', surface: 'desktop' })
  const text = submitted.at(-1) ?? ''
  expect(text).toMatch(/ontology_verify\.py is not installed in this repo/)
  expect(text).toMatch(/install\.sh/)
  expect(text).not.toMatch(/python3 \S*ontology_verify\.py/)
  await ui.unmount()
})

test('an edit after the last end-of-turn check turns its passes stale until the next check', async ($, on) => {
  const status: string[] = []
  const file = { text: '' }
  const passed = { ts: '2026-11-04T13:00:00-0500', mode: 'changed', exit: 0, tier: 'none', files: [], domains: [],
    ontology_changed: false, skip: null, base: null, staged: false, message: '', review: 'not_required',
    verification: [{ domain: 'demo', rule: 'Every Item has a price.', status: 'passed', command: ['pytest', 'tests/test_price.py', '-q'], exit: 0, output: '/repo/.claude/ontology-state.evidence/2.log' }] }
  engine(on, status, file, ONTOLOGY)
  await $.session.start({ cwd: '/repo', surface: 'desktop', isInteractive: true })

  file.text = JSON.stringify(passed) + '\n'
  await $.classic.Stop({ stop_hook_active: false })
  const before = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect(await before.find({ type: 'Text', text: /^✓ Every Item has a price/ })).toBeDefined()
  expect(await before.find({ type: 'Button', text: /Verify Every Item has a price/ })).toBeUndefined()
  await before.unmount()

  // an edit outside every governed path: the per-edit check writes no record, but the
  // fingerprint changed all the same, so the pass is stale
  await $.classic.PostToolUse({ tool_name: 'Edit', tool_input: { file_path: 'README.md' }, tool_response: {}, tool_use_id: 't1' })
  const after = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect(await after.find({ type: 'Text', text: /^✓ Every Item has a price/ })).toBeUndefined()
  expect((await after.find({ type: 'Text', text: /^▲ Every Item has a price/ }))?.text).toMatch(/stale/)
  expect(await after.find({ type: 'Text', text: /0 of 1 passed: 1 stale/ })).toBeDefined()
  expect(await after.find({ type: 'Button', text: /Verify Every Item has a price/ })).toBeDefined()
  await after.unmount()

  // the next end-of-turn check is the word on it again
  file.text += JSON.stringify({ ...passed, ts: '2026-11-04T13:02:00-0500' }) + '\n'
  await $.classic.Stop({ stop_hook_active: false })
  const again = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect(await again.find({ type: 'Text', text: /^✓ Every Item has a price/ })).toBeDefined()
  await again.unmount()

  // a governed edit, which does leave a record, is stale the same way
  file.text += JSON.stringify({ ts: '2026-11-04T13:03:00-0500', mode: 'touched', exit: 0, tier: 'touched',
    files: [{ path: 'src/utils.ts', tier: 'touched', signals: [], domains: ['demo'] }], domains: ['demo'], message: '' }) + '\n'
  await $.classic.PostToolUse({ tool_name: 'Write', tool_input: { file_path: 'src/utils.ts' }, tool_response: {}, tool_use_id: 't2' })
  const governed = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect((await governed.find({ type: 'Text', text: /^▲ Every Item has a price/ }))?.text).toMatch(/stale/)
  await governed.unmount()

  // a tool that edits nothing changes nothing
  file.text += JSON.stringify({ ...passed, ts: '2026-11-04T13:04:00-0500' }) + '\n'
  await $.classic.Stop({ stop_hook_active: false })
  await $.classic.PostToolUse({ tool_name: 'Read', tool_input: { file_path: 'README.md' }, tool_response: {}, tool_use_id: 't3' })
  const read = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect(await read.find({ type: 'Text', text: /^✓ Every Item has a price/ })).toBeDefined()
  await read.unmount()
})

test('a shell command counts as an edit, and the mark survives history truncation', async ($, on) => {
  const status: string[] = []
  const file = { text: '' }
  const passed = (ts: string) => ({ ts, mode: 'changed', exit: 0, tier: 'none', files: [], domains: [],
    ontology_changed: false, skip: null, base: null, staged: false, message: '', review: 'not_required',
    verification: [{ domain: 'demo', rule: 'Every Item has a price.', status: 'passed', command: ['pytest', '-q'], exit: 0, output: '/repo/.claude/ontology-state.evidence/2.log' }] })
  engine(on, status, file, ONTOLOGY)
  await $.session.start({ cwd: '/repo', surface: 'desktop', isInteractive: true })

  // more checks than the pane keeps, so the window is full before the edit
  const many: string[] = []
  for (let i = 0; i < 501; i++) many.push(JSON.stringify(passed(`2026-11-04T10:${String(Math.floor(i / 60)).padStart(2, '0')}:${String(i % 60).padStart(2, '0')}-0500`)))
  file.text = many.join('\n') + '\n'
  await $.classic.Stop({ stop_hook_active: false })
  const before = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect(await before.find({ type: 'Text', text: /^✓ Every Item has a price/ })).toBeDefined()
  await before.unmount()

  // a shell command can change any file: the pass is stale until a check looks again
  await $.classic.PostToolUse({ tool_name: 'Bash', tool_input: { command: 'sed -i s/a/b/ src/x.ts' }, tool_response: {}, tool_use_id: 't1' })
  const after = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect((await after.find({ type: 'Text', text: /^▲ Every Item has a price/ }))?.text).toMatch(/stale/)
  await after.unmount()

  // the next check displaces an old record instead of growing the window; it still counts as new
  file.text += JSON.stringify(passed('2026-11-04T14:00:00-0500')) + '\n'
  await $.classic.Stop({ stop_hook_active: false })
  const again = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect(await again.find({ type: 'Text', text: /^✓ Every Item has a price/ })).toBeDefined()
  await again.unmount()
})
