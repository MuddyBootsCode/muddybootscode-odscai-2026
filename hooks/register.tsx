import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register } from 'claude-code'

import type { Domain, Invariant, Pressed, Relationship, Signal, StateFile, StateRecord, Verification, View } from '../types'

const PANE = 'ontology'
const STATE = '.claude/ontology-state.jsonl'
// The runner writes each check's log here; the pane reads no log from anywhere else.
const EVIDENCE = '.claude/ontology-state.evidence'
const ONTOLOGY_DIR = 'ontology'
const EDIT_TOOLS = new Set(['Edit', 'Write', 'MultiEdit'])
// A shell command can change any file too; the checker's hooks do not run for it.
const CHANGING_TOOLS = new Set([...EDIT_TOOLS, 'Bash'])
const records = atom({ plugin: 'ontology-observer', key: 'records' } as const, [])
const ontology = atom({ plugin: 'ontology-observer', key: 'ontology' } as const, [])
const left = atom({ plugin: 'ontology-observer', key: 'left' } as const, [])
const pressed = atom({ plugin: 'ontology-observer', key: 'pressed' } as const, {})
const view = atom({ plugin: 'ontology-observer', key: 'view' } as const, {})
const DEFAULT_VIEW: View = { rules: 'risk', relationships: false, diff: false }
const showLeft = atom({ plugin: 'ontology-observer', key: 'showLeft' } as const, false)
const openGroups = atom({ plugin: 'ontology-observer', key: 'openGroups' } as const, [])
// The tail of each failed check's log, by the log's path: read once per refresh.
const outputs = atom({ plugin: 'ontology-observer', key: 'outputs' } as const, {})
const OUTPUT_TAIL = 1500
// fs.read has no range: a log larger than this is named, not read.
const LOG_READ_LIMIT = 256 * 1024
// Where the checker's scripts are, relative to the root: a tracked copy first, else install.sh's
// destination, else null when neither holds the runner.
const scripts = atom({ plugin: 'ontology-observer', key: 'scripts' } as const, null)
const SCRIPT_DIRS = ['ontology/scripts', '.claude/skills/ontology-driven-dev/scripts']
const RUNNER = 'ontology_verify.py'
// The end-of-turn check that was newest when this session last changed a file, by its
// run id. While it is still the newest, the fingerprint has moved and no check has looked
// since: passes are stale. The per-edit check writes no record for an ungoverned or ontology
// file, and none at all for a shell command, so the pane keeps this mark itself.
const editMark = atom({ plugin: 'ontology-observer', key: 'editMark' } as const, null)
const LEFT_KEY = 'left'

// ---------- the state record ----------

// One lifecycle stage per way the checker is run; a record's mode and flags pick it.
type Stage = 'validate' | 'edit' | 'stop' | 'commit' | 'ci'
const STAGES: Stage[] = ['validate', 'edit', 'stop', 'commit', 'ci']

function stageOf(r: StateRecord): Stage | undefined {
  if (r.mode === 'validate') return 'validate'
  if (r.mode === 'touched') return 'edit'
  if (r.mode === 'changed') return r.base ? 'ci' : r.staged ? 'commit' : 'stop'
  return undefined
}

function parseState(text: string): StateRecord[] {
  const out: StateRecord[] = []
  for (const line of text.split('\n')) {
    if (!line.trim()) continue
    try {
      const r = JSON.parse(line)
      if (r && typeof r.mode === 'string') out.push(r)
    } catch {
      // a half-written line is skipped, never fatal
    }
  }
  return out
}

function clock(ts: string): string {
  const m = /T(\d\d:\d\d:\d\d)/.exec(ts)
  return m?.[1] ?? ts
}

function base(path: string): string {
  return path.slice(path.lastIndexOf('/') + 1)
}

function verdict(r: StateRecord): string {
  if (r.skip) return `skipped (${r.skip})`
  if (r.exit === 0) return 'passed'
  return 'blocked'
}

function detail(r: StateRecord): string {
  if (r.mode === 'validate') {
    const w = r.warnings ?? 0
    const e = r.errors ?? 0
    return e ? `${e} errors` : w ? `${w} warnings` : 'clean'
  }
  const files = r.files ?? []
  const affecting = files.filter(f => f.tier === 'affecting')
  if (affecting.length) return `affecting ${affecting.map(f => base(f.path)).join(', ')}`
  const [one] = files
  if (one) return `touched ${files.length === 1 ? base(one.path) : `${files.length} files`}`
  return r.mode === 'changed' && r.ontology_changed ? 'ontology updated' : 'nothing governed'
}

function signalText(s: Signal): string {
  if (s.kind === 'declaration') return `${s.name} ${s.change ?? 'changed'}, which describes ${s.entity}`
  if (s.kind === 'parity') return `its partner ${s.partner} was not changed with it`
  if (s.kind === 'gate-file') return `guards the rule: ${s.invariant}`
  if (s.kind === 'deleted') return 'deleted'
  return s.kind
}

// One plain sentence per file the turn edited: what changed in it that the ontology names.
function fileLine(f: StateFile): string {
  const what = f.signals.map(signalText)
  if (what.length) return `${base(f.path)}: ${what.join('; ')}`
  return `${base(f.path)}: governed by ${f.domains.join(', ')}, nothing the ontology names changed`
}

// One plain sentence per check: what it looked at, what it found, and when.
const CHECK_LABEL: Record<Stage, string> = {
  validate: 'Ontology file',
  edit: 'Last edit',
  stop: 'End of turn',
  commit: 'Last commit',
  ci: 'CI',
}

type Tone = 'good' | 'bad' | 'none'

function plural(n: number, word: string): string {
  return `${n} ${word}${n === 1 ? '' : 's'}`
}

function checkLine(stage: Stage, r: StateRecord | undefined, resolved?: string): { text: string; tone: Tone } {
  const label = CHECK_LABEL[stage]
  if (!r) return { text: `${label}: not run yet`, tone: 'none' }
  const when = `  ${clock(r.ts)}`
  if (stage === 'validate') {
    const e = r.errors ?? 0
    const w = r.warnings ?? 0
    if (e) return { text: `${label}: ${plural(e, 'error')}${when}`, tone: 'bad' }
    return { text: `${label}: well-formed, ${w ? plural(w, 'warning') : 'no warnings'}${when}`, tone: 'good' }
  }
  if (r.skip) return { text: `${label}: gate skipped, ${r.skip}${when}`, tone: 'good' }
  const files = r.files ?? []
  const affecting = files.filter(f => f.tier === 'affecting').map(f => base(f.path))
  const onto = r.domains?.length ? r.domains.map(d => `ontology/${d}.md`).join(', ') : 'the ontology'
  if (r.exit !== 0) {
    const named = affecting.length ? affecting.join(', ') : 'governed code'
    const entities = [...new Set(files.flatMap(f => f.signals.map(s => s.entity).filter(Boolean)))]
    const what = entities.length ? ` changed ${entities.join(', ')}` : ' changed'
    if (stage === 'edit' && resolved) return { text: `${label}: ${named}${what}, resolved at ${clock(resolved)}${when}`, tone: 'good' }
    return { text: `${label}: ${named}${what}, ${onto} not updated${when}`, tone: 'bad' }
  }
  if (stage === 'edit') {
    const [one] = files
    const named = one ? (files.length === 1 ? base(one.path) : `${files.length} files`) : 'nothing governed'
    return { text: `${label}: ${named}, ontology unaffected${when}`, tone: 'good' }
  }
  if (r.ontology_changed) return { text: `${label}: ontology updated with the code${when}`, tone: 'good' }
  if (!files.length) return { text: `${label}: no governed code changed${when}`, tone: 'good' }
  return { text: `${label}: code and ontology in step${when}`, tone: 'good' }
}

// Latest edits: the edit checks of the most recent turn that had any. A stop check closes a
// turn, so the segment runs from the stop before the last edit check to the stop after it; a
// quiet turn (stop checks only) leaves it in view until a newer edit check starts a new one.
function latestEdits(list: StateRecord[]): { files: StateFile[]; at?: string } {
  let lastEdit = -1
  list.forEach((r, i) => {
    if (r.mode === 'touched') lastEdit = i
  })
  if (lastEdit === -1) return { files: [] }
  let from = 0
  let to = list.length
  list.forEach((r, i) => {
    if (stageOf(r) !== 'stop') return
    if (i < lastEdit) from = i + 1
    else if (i > lastEdit && to === list.length) to = i
  })
  const seen = new Map<string, StateFile>()
  for (const r of list.slice(from, to)) {
    if (r.mode !== 'touched') continue
    for (const f of r.files ?? []) seen.set(f.path, f)
  }
  return { files: [...seen.values()], at: list[lastEdit]?.ts }
}

// The affecting files in view: the latest edits, plus the last record's when it was affecting
// (a stop or commit check names files no edit check saw).
function inView(list: StateRecord[]): StateFile[] {
  const seen = new Map<string, StateFile>()
  for (const f of latestEdits(list).files) seen.set(f.path, f)
  const last = list.at(-1)
  if (last && last.tier === 'affecting') for (const f of last.files ?? []) seen.set(f.path, f)
  return [...seen.values()].filter(f => f.tier === 'affecting')
}

type Change = { name: string; change: string; path: string; diff?: string }
type Card = { entity: string; changes: Change[] }
type Rule = { text: string; gate: string | null; file: string }

function cards(files: StateFile[]): Card[] {
  const byEntity = new Map<string, Card>()
  for (const f of files) {
    for (const s of f.signals) {
      if (s.kind !== 'declaration' || !s.entity || !s.name) continue
      const card = byEntity.get(s.entity) ?? { entity: s.entity, changes: [] }
      card.changes.push({ name: s.name, change: s.change ?? 'changed', path: f.path, diff: s.diff })
      byEntity.set(s.entity, card)
    }
  }
  return [...byEntity.values()]
}

function statusLine(list: StateRecord[]): string {
  const last = list.at(-1)
  if (!last) return 'ontology: no checks yet'
  const entities = cards(inView(list)).map(c => c.entity)
  const tail = entities.length ? ` (${entities.join(', ')})` : ''
  return `ontology: ${verdict(last)}, ${detail(last)}${tail}`
}

// ---------- the ontology files (the same shapes ontology_lib.py reads) ----------

const ENTITY_RE = /^-\s+\*\*([^*]+)\*\*\s*[—-]\s*(.*)$/
const REL_RE = /\(\s*([A-Za-z0-9_]+)\s*\)\s*-\[\s*([A-Z0-9_]+)\s*\]->\s*\(\s*([A-Za-z0-9_]+)\s*\)/g
const GATE_RE = /\[gate:\s*([^\]]+)\]/
// Status bookkeeping beside a rule, as ontology_lib.py reads it: who confirmed it, or that it was inferred.
const STATUS_RE = /\[confirmed:\s*[^\]]+\]|\(inferred\)/g

function sections(body: string): Record<string, string[]> {
  const out: Record<string, string[]> = {}
  let current: string | undefined
  for (const line of body.split('\n')) {
    const m = /^##\s+(.+?)\s*$/.exec(line)
    if (m) current = m[1]
    else if (current) (out[current] ??= []).push(line)
  }
  return out
}

function parseOntology(file: string, text: string): Domain {
  let domain = file.replace(/\.md$/, '')
  let body = text
  if (text.startsWith('---')) {
    const end = text.indexOf('\n---', 3)
    if (end !== -1) {
      const dm = /^domain:\s*(.+)$/m.exec(text.slice(3, end))
      if (dm?.[1]) domain = dm[1].trim().replace(/^["']|["']$/g, '')
      body = text.slice(end + 4)
    }
  }
  const sec = sections(body)
  const entities: Record<string, string> = {}
  for (const line of sec['Entities'] ?? []) {
    const m = ENTITY_RE.exec(line.trim())
    if (m?.[1] && m[2] !== undefined) entities[m[1].trim()] = m[2].trim()
  }
  const relationships: Relationship[] = []
  for (const line of sec['Relationships'] ?? []) {
    if (!line.trim().startsWith('- ')) continue
    for (const m of line.matchAll(REL_RE)) {
      const tail = line.slice((m.index ?? 0) + m[0].length).replace(/`/g, '').trim()
      relationships.push({ from: m[1] ?? '', verb: m[2] ?? '', to: m[3] ?? '', cardinality: tail })
    }
  }
  // A short bare line between bullets names the group the bullets after it belong to;
  // a sentence of prose or a heading does not.
  const invariants: Invariant[] = []
  let group = 'General'
  for (const line of sec['Invariants'] ?? []) {
    const s = line.trim()
    if (!s) continue
    if (s.startsWith('- ')) {
      const g = GATE_RE.exec(s)
      invariants.push({ text: s.slice(2).replace(GATE_RE, '').replace(STATUS_RE, '').replace(/\s{2,}/g, ' ').trim(), gate: g?.[1]?.trim() ?? null, group })
    } else if (!s.startsWith('#') && s.length <= 48 && !/[.:]$/.test(s)) {
      group = s
    }
  }
  const disagreements = (sec['Disagreements'] ?? [])
    .map(l => l.trim())
    .filter(l => l.startsWith('- '))
    .map(l => l.slice(2).replace(/`/g, '').trim())
  return { domain, file, entities, relationships, invariants, disagreements }
}

function mentions(text: string, entity: string): boolean {
  return new RegExp(`\\b${entity}\\b`, 'i').test(text)
}

function describeEntity(doms: Domain[], entity: string): string | undefined {
  for (const d of doms) if (d.entities[entity] !== undefined) return d.entities[entity]
  return undefined
}

function chain(doms: Domain[], entity: string): Relationship[] {
  return doms.flatMap(d => d.relationships.filter(r => r.from === entity || r.to === entity))
}

// ---------- what the diff changed, and which rules name it ----------

type Field = { name: string; change: 'added' | 'removed' | 'changed' }
const FIELD_RE = /^[+-]\s*(?:readonly\s+|public\s+|private\s+|protected\s+)?([A-Za-z_]\w*)\s*\??\s*[:=]/

function changedLines(diff: string): string[] {
  return diff.split('\n').filter(l => /^[+-]/.test(l) && !/^(\+\+\+|---)/.test(l))
}

// The fields the diff added, removed or changed: a name on a +/- line ahead of `:` or `=`.
function fieldsOf(card: Card): Field[] {
  const plus = new Set<string>()
  const minus = new Set<string>()
  for (const c of card.changes) {
    for (const line of changedLines(c.diff ?? '')) {
      const m = FIELD_RE.exec(line)
      if (m?.[1]) (line.startsWith('+') ? plus : minus).add(m[1])
    }
  }
  const out: Field[] = []
  for (const name of plus) out.push({ name, change: minus.has(name) ? 'changed' : 'added' })
  for (const name of minus) if (!plus.has(name)) out.push({ name, change: 'removed' })
  return out
}

function names(text: string, fields: Field[]): boolean {
  return fields.some(f => new RegExp(`\\b${f.name}\\b`).test(text))
}

// A declaration added or deleted outright, or one with no diff, puts everything about the entity at risk.
function wholeEntity(card: Card): boolean {
  return card.changes.some(c => c.change !== 'changed' || !c.diff)
}

function rulesAtRisk(about: Rule[], card: Card, fields: Field[]): Rule[] {
  return wholeEntity(card) ? about : about.filter(r => names(r.text, fields))
}

function linksAtRisk(links: Relationship[], card: Card, fields: Field[]): Relationship[] {
  if (wholeEntity(card)) return links
  const tokens = new Set<string>()
  for (const c of card.changes) for (const l of changedLines(c.diff ?? '')) for (const m of l.matchAll(/[A-Za-z_]\w*/g)) tokens.add(m[0])
  return links.filter(r => names(r.cardinality, fields) || tokens.has(r.from) || tokens.has(r.to))
}

// Added fields that nothing in the ontology names: no rule, relationship or entity line.
function unknownFields(doms: Domain[], fields: Field[]): Field[] {
  const texts = doms.flatMap(d => [
    ...d.invariants.map(i => i.text),
    ...d.relationships.map(r => r.cardinality),
    ...Object.values(d.entities),
  ])
  return fields.filter(f => f.change === 'added' && !texts.some(t => names(t, [f])))
}

function plain(text: string): string {
  return text.replace(/`/g, '')
}

function fieldNames(fields: Field[]): string {
  return fields.map(f => f.name).join(', ')
}

function describeFields(fields: Field[]): string {
  const verb = { added: 'adds', removed: 'removes', changed: 'changes' } as const
  const parts = (['added', 'removed', 'changed'] as const)
    .map(k => ({ k, list: fields.filter(f => f.change === k) }))
    .filter(x => x.list.length)
    .map(x => `${verb[x.k]} ${fieldNames(x.list)}`)
  return parts.length ? `It ${parts.join(', ')}.` : ''
}

function freshNote(where: string, fresh: Field[]): string | undefined {
  if (!fresh.length) return undefined
  const one = fresh.length === 1
  return `${fieldNames(fresh)} ${one ? 'is' : 'are'} new to the code: no rule in ${where} names ${one ? 'it' : 'them'}.`
}

// ---------- issues: what the person can act on ----------

type Issue = {
  id: string
  level: 'error' | 'warning'
  title: string
  entity?: string
  note?: string
  /** A failing test's output, shown as the evidence under the title. */
  output?: string
  /** A gate card: the full path of the changed file, the changed lines, and why the rule was flagged. */
  path?: string
  diff?: string
  why?: string
  rules: Rule[]
  fix: string
  explore: string
}

function hash(s: string): string {
  let h = 5381
  for (let i = 0; i < s.length; i++) h = ((h << 5) + h + s.charCodeAt(i)) | 0
  return (h >>> 0).toString(36)
}

function domainFile(doms: Domain[], entity: string): string | undefined {
  for (const d of doms) if (d.entities[entity] !== undefined) return d.file
  return undefined
}

function rulesFor(doms: Domain[], entity: string): Rule[] {
  return doms.flatMap(d => d.invariants.filter(i => mentions(i.text, entity)).map(i => ({ ...i, file: d.file })))
}

function quoted(rules: Rule[]): string {
  return rules.length ? rules.map(r => `"${r.text}"`).join('; ') : 'no rule names it yet'
}

function disagreementsFor(doms: Domain[], entity: string): string[] {
  return doms.flatMap(d => d.disagreements.filter(line => mentions(line, entity)))
}

// The seed of an "Explore issue" chat: the rules as the ontology states them, what enforces
// each (its gate), and where the code already disagrees with itself about the entity.
function explorePrompt(subject: string, rules: Rule[], disagreements: string[]): string {
  const ruleLines = rules.length
    ? rules.map(r => `- ${r.text} (${r.gate ? `gate: ${r.gate}` : 'no gate'})`).join('\n')
    : '- (no rule in the ontology names it yet)'
  const disagreementLines = disagreements.length
    ? `\nWhere the code already disagrees with itself:\n${disagreements.map(d => `- ${d}`).join('\n')}`
    : ''
  return `Let's brainstorm this ontology issue without editing any file. ${subject}\n\nThe rules involved, as the ontology states them, with what enforces each:\n${ruleLines}${disagreementLines}\n\nWalk through it with me: what the rule means in the field, whether the code as it stands can break it, what a gate would have to check, and what is still unclear. Ask me one question at a time where my judgment is needed.`
}

// An affecting edit is an open issue until a later stop or commit check passed: the
// ontology was updated, or the change left the worktree.
function editStillOpen(list: StateRecord[]): StateRecord | undefined {
  let lastEdit = -1
  list.forEach((r, i) => {
    if (r.mode === 'touched') lastEdit = i
  })
  if (lastEdit === -1) return undefined
  for (const r of list.slice(lastEdit + 1)) if (r.mode === 'changed' && r.exit === 0 && !r.skip) return undefined
  return list[lastEdit]
}

// When the last edit's issue closed: the first later check that passed.
function resolvedAt(list: StateRecord[]): string | undefined {
  let lastEdit = -1
  list.forEach((r, i) => {
    if (r.mode === 'touched') lastEdit = i
  })
  if (lastEdit === -1) return undefined
  return list.slice(lastEdit + 1).find(r => r.mode === 'changed' && r.exit === 0 && !r.skip)?.ts
}

// An edit to the file that enforces a rule (its gate) puts that rule at risk even when no entity's
// type changed: the card names the rule and offers the two honest answers, update it or mark the
// change rule-neutral.
// Where in a gate file a change is: "fit.ts › alpha, line 75" (function and lines when known).
function gatePlace(file: string, s: Signal): string {
  const fns = (s.functions ?? []).filter(f => f !== '<module>')
  const lines = s.lines ?? []
  let place = base(file) + (fns.length ? ` › ${fns.join(', ')}` : '')
  const first = lines[0]?.[0]
  const last = lines[lines.length - 1]?.[1]
  if (first !== undefined && last !== undefined) place += first === last ? `, line ${first}` : `, lines ${first}–${last}`
  return place
}

const WHY: Record<string, (fns: string, gate: string) => string> = {
  function: fns => `${fns} changed, and this rule's gate names it.`,
  'same-file': (fns, gate) => `${fns} changed, not ${gate}, which this rule's gate names. Check whether ${gate} calls it.`,
  module: () => 'The change is outside any function, so every rule this file enforces is at risk.',
  file: () => "This rule's gate names the whole file, so any change to it counts.",
  unmapped: () => 'The change could not be traced to a function, so every rule this file enforces is flagged.',
}

function gateIssues(files: StateFile[], doms: Domain[], blocked: boolean): Issue[] {
  return files.flatMap(f =>
    f.signals.filter(s => s.kind === 'gate-file' && s.invariant).map(s => {
      const text = plain(s.invariant!)
      const domain = f.domains[0]
      const where = domain ? `ontology/${fileOf(doms, domain)}` : 'the ontology'
      const stored = doms.flatMap(d => d.invariants.map(i => ({ ...i, file: d.file }))).find(i => plain(i.text) === text)
      const rule: Rule = stored ?? { text, gate: s.gate ?? base(f.path), file: domain ? fileOf(doms, domain) : '' }
      const named = doms.flatMap(d => Object.keys(d.entities).filter(e => mentions(text, e)))
      const place = gatePlace(f.path, s)
      const fullPlace = f.path + place.slice(base(f.path).length)
      const fns = (s.functions ?? []).filter(fn => fn !== '<module>').join(', ')
      const why = s.match ? WHY[s.match]?.(fns, (s.gate_functions ?? []).join(', ')) : undefined
      const title = blocked
        ? `${place} changed. It enforces the rule "${text}", and ${where} was not updated.`
        : `${place} changed. It enforces the rule "${text}"; check the rule still holds.`
      const change = s.diff ? ` The change:\n${changedLines(s.diff).join('\n')}\n` : ''
      const fix = `${fullPlace} changed, and it enforces the rule "${text}" (${where}).${change} If the change alters what the rule allows, update the rule in ${where} with a Changelog line. If it does not (a log line, a rename, a refactor), say so and commit with ontology-skip: <reason> in the message. Run the rule's test${rule.gate ? ` (${rule.gate})` : ''} and confirm it passes.`
      const explore = explorePrompt(
        `${fullPlace} changed, and it is the gate for the rule "${text}" (${where}).${change}`,
        [rule],
        named.flatMap(e => disagreementsFor(doms, e))
      )
      return { id: `gate:${hash(f.path + text)}`, level: blocked ? 'error' : 'warning', title, rules: [rule], fix, explore, path: f.path, diff: s.diff, why } as Issue
    })
  )
}

function issues(list: StateRecord[], doms: Domain[], logs: Record<string, string> = {}, dir: string | null = null, mark: string | null = null): Issue[] {
  const out: Issue[] = []
  const edit = editStillOpen(list)
  if (edit) {
    const blocked = edit.exit !== 0 && !edit.skip
    for (const card of cards(inView(list))) {
      const file = domainFile(doms, card.entity)
      const where = file ? `ontology/${file}` : 'the ontology'
      const about = rulesFor(doms, card.entity)
      const fields = fieldsOf(card)
      const risk = rulesAtRisk(about, card, fields)
      const note = freshNote(where, unknownFields(doms, fields))
      const changes = card.changes.map(c => `${c.name} ${c.change} in ${c.path}`).join(', ')
      const names = card.changes.map(c => c.name).join(', ')
      const paths = [...new Set(card.changes.map(c => c.path))].join(', ')
      const what = describeFields(fields)
      const title = blocked
        ? `${changes}, and ${where} was not updated for ${card.entity}.`
        : `${changes}; the rules about ${card.entity} need a second look.`
      const fix = blocked
        ? `The change to ${names} in ${paths} affects the ontology entity ${card.entity}, and ${where} was not updated. ${what} Update ${where} so it describes this change: a line under Entities, Relationships or Invariants, plus a Changelog line. Then run ${checker(dir)} --changed and confirm it passes.`
        : `The change to ${names} in ${paths} affects the ontology entity ${card.entity}. ${what} Check that each of these rules from ${where} still holds in the code, and add a gate where one is missing: ${quoted(risk.length ? risk : about)}.`
      const explore = explorePrompt(
        `The change to ${names} in ${paths} touches the entity ${card.entity} (${where}). ${what}${note ? ` ${note}` : ''}`,
        [...risk, ...about.filter(r => !risk.includes(r))],
        disagreementsFor(doms, card.entity)
      )
      out.push({ id: `edit:${hash(card.entity + changes)}`, level: blocked ? 'error' : 'warning', title, entity: card.entity, note, rules: risk, fix, explore })
    }
    out.push(...gateIssues(inView(list), doms, blocked))
  }
  const v = [...list].reverse().find(r => r.mode === 'validate')
  for (const line of v?.problems ?? []) {
    const m = /^(warn|error): ([^:]+): (.*)$/.exec(line)
    const level = m?.[1] === 'error' ? 'error' : 'warning'
    const file = m?.[2] ?? 'the ontology'
    const rest = m?.[3] ?? line
    const g = /^invariant without a gate: (.*)$/.exec(rest)
    const title = g?.[1] ? `No gate: ${g[1]}` : rest
    const fix = g?.[1]
      ? `Write an executable gate for this invariant from ontology/${file}: "${g[1]}". Add the test or constraint that enforces it, run it, then record it on the invariant line as [gate: <name>] and add a Changelog line.`
      : `Fix this problem in ontology/${file}: ${rest}. Then run ${checker(dir)} --validate.`
    const ruleText = g?.[1]
    const named = ruleText ? Object.keys(doms.find(d => d.file === file)?.entities ?? {}).filter(e => mentions(ruleText, e)) : []
    const explore = explorePrompt(
      ruleText ? `The rule "${ruleText}" (ontology/${file}) has no gate: nothing in the code enforces it.` : `The ontology file ontology/${file} reports: ${rest}`,
      ruleText ? [{ text: ruleText, gate: null, file }] : [],
      named.flatMap(e => disagreementsFor(doms, e))
    )
    out.push({ id: `validate:${hash(line)}`, level, title, rules: [], fix, explore })
  }
  out.push(...evidenceIssues(list, doms, logs, dir, mark))
  return out.sort((a, b) => (a.level === b.level ? 0 : a.level === 'error' ? -1 : 1))
}

// Each rule's recorded acceptance check, as the newest end-of-turn or commit check saw it. An
// edit since then changed the fingerprint, so a pass it reported is stale until the next check.
// The newest end-of-turn check's run id (its timestamp in older records), or '' before any:
// an identity the pane keeps across the window it retains, where a count would not.
function lastCheck(list: StateRecord[]): string {
  const r = [...list].reverse().find(r => r.mode === 'changed')
  return r ? r.run ?? r.ts : ''
}

function evidence(list: StateRecord[], mark: string | null = null): Verification[] {
  let at = -1
  list.forEach((r, i) => {
    if (r.mode === 'changed') at = i
  })
  if (at === -1) return []
  const checks = list[at]?.verification ?? []
  const editedSince = list.slice(at + 1).some(r => r.mode === 'touched') || mark === lastCheck(list)
  if (!editedSince) return checks
  return checks.map(v => (v.status === 'passed' || v.status === 'worktree_only' ? { ...v, status: 'stale' } : v))
}

const EVIDENCE_LABEL: Record<string, string> = {
  passed: 'passed',
  failed: 'failed',
  stale: 'stale',
  not_run: 'not run',
  unavailable: 'could not run',
  interrupted: 'could not run',
  worktree_only: 'passed in the worktree, not what is staged',
}

function evidenceLabel(v: Verification): string {
  return EVIDENCE_LABEL[v.status] ?? v.status
}

function couldNotRun(v: Verification): boolean {
  return v.status === 'unavailable' || v.status === 'interrupted'
}

// The file a domain lives in: front matter can name a domain other than its file, so look it up.
function fileOf(doms: Domain[], domain: string): string {
  return doms.find(d => d.domain === domain)?.file ?? `${domain}.md`
}

// The rule as the ontology file states it, or just its text when the file is not readable.
function ruleOf(doms: Domain[], v: Verification): Rule {
  const file = fileOf(doms, v.domain)
  const stored = doms.find(d => d.file === file)?.invariants.find(i => plain(i.text) === plain(v.rule))
  return stored ? { ...stored, file } : { text: v.rule, gate: null, file }
}

// One argument as a POSIX shell reads it back unchanged: bare when it is plain, else in single
// quotes, with each apostrophe spliced in as '\''. Backticks and $ are inert inside single quotes.
function shellQuote(arg: string): string {
  return /^[A-Za-z0-9_\-./=:@%+,]+$/.test(arg) ? arg : `'${arg.replace(/'/g, "'\\''")}'`
}

function argv(command: string[] | undefined): string {
  return command ? command.map(shellQuote).join(' ') : '<command>'
}

function checker(dir: string | null): string {
  return `python3 ${dir ?? SCRIPT_DIRS[0]}/ontology_check.py`
}

// The exact runner call, every argument quoted for the shell.
function verifyCommand(v: Verification, dir: string | null): string {
  return `${dir ? `python3 ${dir}/${RUNNER}` : RUNNER} --rule ${shellQuote(v.rule)} --domain ${shellQuote(v.domain)} -- ${argv(v.command)}`
}

// "Run <command> from the repo root…", or how to get the runner when the repo has none.
function runLine(v: Verification, dir: string | null): string {
  if (dir) return `Run ${verifyCommand(v, dir)} from the repo root and report whether it records passed.`
  return `${RUNNER} is not installed in this repo. Install the ontology-driven-dev skill with its install.sh, or copy its scripts/ folder to ontology/scripts/, then record the check with ${verifyCommand(v, null)} and report whether it records passed.`
}

function verifyPrompt(doms: Domain[], v: Verification, dir: string | null): string {
  const rule = ruleOf(doms, v)
  const text = plain(v.rule)
  const where = `ontology/${rule.file}`
  const run = runLine(v, dir)
  if (v.status === 'stale') return `The evidence for the rule "${text}" (${where}) is stale: the repo changed after ${argv(v.command)} last ran. ${run}`
  if (v.status === 'worktree_only') return `The rule "${text}" (${where}) passed in the worktree, but what is staged was never checked: acceptance commands run the worktree, never the index. Leave the index as it is. If the staged files differ from the worktree, say which ones and whether the rule could depend on them; otherwise the worktree pass is the evidence there is.`
  return `The rule "${text}" (${where}) has no recorded acceptance check.${rule.gate ? ` Its gate is ${plain(rule.gate)}.` : ' It has no gate: nothing in the code enforces it.'} Choose the test command that checks this rule (write it first if there is none), then ${run.charAt(0).toLowerCase()}${run.slice(1)}`
}

// A failed check is an error; one that could not run is a warning. The rest are rows, not issues.
function evidenceIssues(list: StateRecord[], doms: Domain[], logs: Record<string, string>, dir: string | null, mark: string | null): Issue[] {
  return evidence(list, mark).filter(v => v.status === 'failed' || couldNotRun(v)).map(v => {
    const rule = ruleOf(doms, v)
    const text = plain(v.rule)
    const where = `ontology/${rule.file}`
    const cmd = argv(v.command)
    const output = v.output ? logs[v.output]?.trim() : undefined
    const named = Object.keys(doms.find(d => d.file === rule.file)?.entities ?? {}).filter(e => mentions(text, e))
    const failed = v.status === 'failed'
    const title = failed ? `A rule's acceptance check fails: ${text}` : `${text}: its acceptance check could not run.`
    const fix = failed
      ? `The acceptance check recorded for the rule "${text}" (${where}) failed${v.exit != null ? ` with exit ${v.exit}` : ''}: ${cmd}.${output ? ` Output:\n${output}\n` : ''} Make the code satisfy the rule again, or if the rule itself is wrong, change it in ${where} with a Changelog line. Then ${dir ? 'rerun' : 'record it again:'} ${dir ? verifyCommand(v, dir) : runLine(v, null)}${dir ? ' and confirm it records passed.' : ''}`
      : `The acceptance check for the rule "${text}" (${where}) could not run: ${cmd}. The command was missing, timed out, was interrupted, or its log was lost. Find out why, then ${dir ? 'rerun' : 'record it again:'} ${dir ? verifyCommand(v, dir) : runLine(v, null)}${dir ? ' and confirm it records passed.' : ''}`
    const explore = explorePrompt(
      `The acceptance check ${cmd} for the rule "${text}" (${where}) ${failed ? 'fails' : 'could not run'}.${output ? ` Its output:\n${output}` : ''}`,
      [rule],
      named.flatMap(e => disagreementsFor(doms, e))
    )
    // The log path names the run, so leaving one run's card does not hide a later run's.
    return { id: `check:${hash(v.domain + v.rule + (v.output ?? ''))}`, level: failed ? 'error' : 'warning', title, note: `ran: ${cmd}`, output: failed ? output : undefined, rules: [rule], fix, explore } as Issue
  })
}

async function leftIds($: EngineInterface): Promise<string[]> {
  try {
    const v = await $.store.get(LEFT_KEY)
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []
  } catch {
    return []
  }
}

// ---------- loading ----------

// The project root, not the working directory: a shell `cd` in the session moves the
// latter, and the state file and ontology/ live at the root.
async function projectRoot($: EngineInterface): Promise<string> {
  try {
    return await $.session.root()
  } catch {
    return '.'
  }
}

async function loadOntology($: EngineInterface): Promise<Domain[]> {
  try {
    const dir = `${await projectRoot($)}/${ONTOLOGY_DIR}`
    const entries = await $.fs.list(dir)
    const out: Domain[] = []
    for (const e of entries) {
      if (e.kind !== 'file' || !e.name.endsWith('.md') || e.name.toLowerCase() === 'readme.md') continue
      try {
        out.push(parseOntology(e.name, await $.fs.read(`${dir}/${e.name}`)))
      } catch {
        // an unreadable domain file is left out
      }
    }
    return out
  } catch {
    return []
  }
}

async function refresh($: EngineInterface): Promise<void> {
  let list: StateRecord[] = []
  try {
    const state = `${await projectRoot($)}/${STATE}`
    if (await $.fs.exists(state)) list = parseState(await $.fs.read(state))
  } catch {
    list = []
  }
  const doms = await loadOntology($)
  const ids = await leftIds($)
  const root = await projectRoot($)
  let dir: string | null = null
  for (const candidate of SCRIPT_DIRS) {
    try {
      if (await $.fs.exists(`${root}/${candidate}/${RUNNER}`)) {
        dir = candidate
        break
      }
    } catch {
      // unreadable counts as absent
    }
  }
  const logs: Record<string, string> = {}
  // A state record names its log by path, and the state file can come from anyone: read only a
  // regular file the evidence folder itself lists, never a link or a path elsewhere.
  const evidenceDir = `${root}/${EVIDENCE}`
  const kept = new Map<string, number>()
  try {
    // A linked .claude or evidence folder would list files from wherever it points.
    const realDir = async (parent: string, name: string) =>
      (await $.fs.list(parent)).some(e => e.name === name && e.kind === 'dir' && !e.isLink)
    if (await realDir(root, '.claude') && await realDir(`${root}/.claude`, 'ontology-state.evidence')) {
      for (const entry of await $.fs.list(evidenceDir)) {
        if (entry.kind === 'file' && !entry.isLink) kept.set(`${evidenceDir}/${entry.name}`, entry.size)
      }
    }
  } catch {
    // no evidence folder: no log to show
  }
  for (const v of evidence(list)) {
    if (!v.output || !(v.status === 'failed' || couldNotRun(v)) || !kept.has(v.output)) continue
    if ((kept.get(v.output) ?? 0) > LOG_READ_LIMIT) {
      logs[v.output] = `[The log is ${Math.ceil(kept.get(v.output)! / 1024)} KiB, too large to show here. Read the end of ${v.output}.]`
      continue
    }
    try {
      const text = await $.fs.read(v.output)
      logs[v.output] = text.length > OUTPUT_TAIL ? '…' + text.slice(-OUTPUT_TAIL) : text
    } catch {
      // a missing log is what unavailable means; the row says so
    }
  }
  await update($, records, () => list.slice(-500))
  await update($, ontology, () => doms)
  await update($, left, () => ids)
  await update($, outputs, () => logs)
  await update($, scripts, () => dir)
  $.ui.status(statusLine(list))
}

// ---------- the mod ----------

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    await $.command.register({ name: 'ontology', description: 'Open the ontology gates pane' })
    void $.ui.open({ id: PANE, title: 'Ontology' })
    await refresh($)
    // Anything may have changed between sessions, outside Claude: a pass recorded before this
    // session is stale until this session's first end-of-turn check looks again.
    const list = await read($, records)
    await update($, editMark, () => lastCheck(list))
    return next(e)
  })

  on('command.run', { command: 'ontology' }, async $ => {
    await $.ui.open({ id: PANE, title: 'Ontology', focus: true })
    await refresh($)
    return { text: 'Ontology pane opened.' }
  })

  // The settings hooks run beneath: once next(e) settles the checker has written its record.
  on('classic.PostToolUse', async ($, e, next) => {
    const ran = await next(e)
    if (CHANGING_TOOLS.has(e.tool_name)) {
      await refresh($)
      const list = await read($, records)
      await update($, editMark, () => lastCheck(list))
    }
    return ran
  }).catch(($, e, next) => next(e))

  // A pressed action is "in chat" until the turn its prompt started has ended.
  on('turn.complete', async ($, e, next) => {
    const ran = await next(e)
    await update($, pressed, () => ({}))
    return ran
  }).catch(($, e, next) => next(e))

  on('classic.Stop', async ($, e, next) => {
    const ran = await next(e)
    await refresh($)
    return ran
  }).catch(($, e, next) => next(e))

  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => {
    const { Box, Text, Code, Button } = $.ui.resolve(e)
    const list = await read($, records)
    const doms = await read($, ontology)
    const dismissed = await read($, left)
    const inChat = await read($, pressed)
    const views = await read($, view)
    const leftShown = await read($, showLeft)
    const unfolded = await read($, openGroups)
    const logs = await read($, outputs)
    const dir = await read($, scripts)
    const edited = await read($, editMark)
    const last = list.at(-1)
    const latest = new Map<Stage, StateRecord>()
    for (const r of list) {
      const s = stageOf(r)
      if (s) latest.set(s, r)
    }
    const all = issues(list, doms, logs, dir, edited)
    const open = all.filter(i => !dismissed.includes(i.id))
    const leftCount = all.length - open.length
    const edits = latestEdits(list)
    const affected = cards(inView(list))

    // A rule as one block: a mark, the sentence with a hanging indent, its gate on a dim line.
    const ruleBlock = (r: Rule, hot: boolean, tag: boolean) => (
      <Box flexDirection="row" marginTop={1}>
        <Box width={3} flexShrink={0}>
          <Text color={!r.gate ? 'red' : hot ? 'yellow' : 'green'}>{!r.gate ? '✗' : hot ? '▲' : '✓'}</Text>
        </Box>
        <Box flexDirection="column" flexGrow={1} flexShrink={1}>
          <Text wrap="wrap" color={hot ? 'yellow' : undefined}>{plain(r.text)}{tag && hot ? '  (at risk)' : ''}</Text>
          {r.gate ? <Text dimColor wrap="wrap">gate  {plain(r.gate)}</Text> : <Text color="red">no gate</Text>}
        </Box>
      </Box>
    )
    const legend = <Text dimColor>✓ gated   ▲ at risk   ✗ no gate</Text>

    const act = async (id: string, what: Pressed, text: string) => {
      await update($, pressed, p => ({ ...p, [id]: what }))
      void $.prompt.submit({ text })
    }

    const leaveIt = async (id: string) => {
      const ids = [...new Set([...dismissed, id])]
      try {
        await $.store.set(LEFT_KEY, ids)
      } catch {
        // the dismissal still holds for this session
      }
      await update($, left, () => ids)
    }

    const takeBack = async (id: string) => {
      const ids = dismissed.filter(x => x !== id)
      try {
        await $.store.set(LEFT_KEY, ids)
      } catch {
        // the change still holds for this session
      }
      await update($, left, () => ids)
    }

    // One entity card: what changed, what it touches, the rules it puts at risk. Open or
    // closed decides the colours; the buttons are the issue box's, not the card's.
    const cardBody = (card: Card, isOpen: boolean) => {
      const desc = describeEntity(doms, card.entity)
      const file = domainFile(doms, card.entity)
      const where = file ? `ontology/${file}` : 'the ontology'
      const fields = fieldsOf(card)
      const about = rulesFor(doms, card.entity)
      const risk = rulesAtRisk(about, card, fields)
      const every = doms.flatMap(d => d.invariants.map(i => ({ ...i, file: d.file })))
      const links = chain(doms, card.entity)
      const riskLinks = linksAtRisk(links, card, fields)
      const note = freshNote(where, unknownFields(doms, fields))
      const v = views[card.entity] ?? DEFAULT_VIEW
      const shown = v.rules === 'risk' ? risk : v.rules === 'entity' ? about : every
      const shownLinks = v.relationships ? links : riskLinks
      const hot = isOpen ? 'yellow' : undefined
      const setView = (patch: Partial<View>) =>
        void update($, view, all => ({ ...all, [card.entity]: { ...(all[card.entity] ?? DEFAULT_VIEW), ...patch } }))
      const pick = (which: View['rules'], label: string, n: number) => (
        <Button
          key={`rules:${card.entity}:${which}`}
          label={`${v.rules === which ? '●' : '○'} ${label} (${n})`}
          variant={v.rules === which ? 'primary' : 'secondary'}
          onPress={() => setView({ rules: which })}
        />
      )
      return (
        <Box flexDirection="column">
          <Text bold>{card.entity}</Text>
          {desc && <Text dimColor wrap="wrap">{desc}</Text>}
          {!desc && doms.length > 0 && <Text dimColor>not an entity in ontology/</Text>}
          {card.changes.map(c => (
            <Box flexDirection="column" marginTop={1}>
              <Text color={hot} dimColor={!isOpen} wrap="wrap">{c.name} {c.change} in {c.path}</Text>
              {c.diff && !v.diff && changedLines(c.diff).map(l => (
                <Text color={isOpen ? (l.startsWith('+') ? 'green' : 'red') : undefined} dimColor={!isOpen} mono wrap="wrap">{'  '}{l}</Text>
              ))}
              {c.diff && v.diff && <Code source={c.diff} language="diff" format="diff" />}
            </Box>
          ))}
          {note && <Text color={hot} dimColor={!isOpen} wrap="wrap">{note}</Text>}
          <Box flexDirection="row" gap={1} marginTop={1}>
            <Text dimColor>rules</Text>
            {pick('risk', 'at risk', risk.length)}
            {pick('entity', `about ${card.entity}`, about.length)}
            {pick('all', 'all', every.length)}
          </Box>
          {shown.length === 0 && !(v.rules === 'risk' && note) && (
            <Text dimColor>{v.rules === 'risk' ? `  none: no rule about ${card.entity} names ${fields.length ? fieldNames(fields) : 'what changed'}` : '  none'}</Text>
          )}
          {shown.length > 0 && legend}
          {shown.map(r => ruleBlock(r, isOpen && risk.includes(r), v.rules !== 'risk'))}
          <Box flexDirection="row" gap={1} marginTop={1}>
            <Text dimColor>relationships</Text>
            <Button
              key={`links:${card.entity}`}
              label={`${v.relationships ? '☑' : '☐'} all (${links.length})`}
              onPress={() => setView({ relationships: !v.relationships })}
            />
            <Button
              key={`diff:${card.entity}`}
              label={`${v.diff ? '☑' : '☐'} full diff`}
              onPress={() => setView({ diff: !v.diff })}
            />
          </Box>
          {shownLinks.length === 0 && <Text dimColor>  none at risk</Text>}
          {shownLinks.map(r => (
            <Text mono wrap="wrap">
              {'  '}({r.from})-[{r.verb}]-&gt;({r.to}){r.cardinality ? `  ${r.cardinality}` : ''}
            </Text>
          ))}
        </Box>
      )
    }

    const actions = (issue: Issue) =>
      inChat[issue.id] ? (
        <Text dimColor italic>{inChat[issue.id] === 'fixing' ? 'Fixing in chat…' : 'Exploring in chat…'}</Text>
      ) : (
        <Box flexDirection="row" gap={1} marginTop={1}>
          <Button key={`fix:${issue.id}`} label="Fix it" variant="primary" onPress={() => void act(issue.id, 'fixing', issue.fix)} />
          <Button key={`look:${issue.id}`} label="Explore issue" onPress={() => void act(issue.id, 'exploring', issue.explore)} />
          <Button key={`leave:${issue.id}`} label="Leave it" onPress={() => void leaveIt(issue.id)} />
        </Box>
      )

    // Every rule, by the group the file puts it in; a group unfolds on request.
    const groups = doms.flatMap(d => {
      const names = [...new Set(d.invariants.map(i => i.group))]
      return names.map(name => ({ key: `${d.file}:${name}`, name, file: d.file, rules: d.invariants.filter(i => i.group === name).map(i => ({ ...i, file: d.file })) }))
    })
    const ruleCount = groups.reduce((n, g) => n + g.rules.length, 0)
    const ungated = groups.reduce((n, g) => n + g.rules.filter(r => !r.gate).length, 0)
    const toggleGroup = (key: string) =>
      void update($, openGroups, keys => (keys.includes(key) ? keys.filter(k => k !== key) : [...keys, key]))

    // Every rule's recorded acceptance check: the failures are issues above, the rest are rows here.
    const checks = evidence(list, edited)
    const count = (f: (v: Verification) => boolean) => checks.filter(f).length
    const passedCount = count(v => v.status === 'passed')
    const tally = [
      [count(v => v.status === 'failed'), 'failed'],
      [count(v => v.status === 'stale'), 'stale'],
      [count(v => v.status === 'not_run'), 'not run'],
      [count(couldNotRun), 'could not run'],
      [count(v => v.status === 'worktree_only'), 'passed in the worktree only'],
    ].filter(([n]) => n).map(([n, word]) => `${n} ${word}`)
    const checkSummary = `${passedCount} of ${checks.length} passed${tally.length ? `: ${tally.join(', ')}` : ''}`
    const mark = (v: Verification) => (v.status === 'passed' ? '✓' : v.status === 'failed' || couldNotRun(v) ? '✗' : v.status === 'not_run' ? '·' : '▲')
    const tone = (v: Verification) => (v.status === 'passed' ? 'green' : v.status === 'failed' || couldNotRun(v) ? 'red' : v.status === 'not_run' ? undefined : 'yellow')
    const verifyId = (v: Verification) => `verify:${hash(v.domain + v.rule)}`

    // Issues the person left alone: listed on request, each with a way back.
    const leftIssues = all.filter(i => dismissed.includes(i.id))
    const closedAt = resolvedAt(list)

    return (
      <Box flexDirection="column">
        <Text bold>Ontology gates</Text>
        {!last && <Text dimColor>no checks yet: edit a governed file or run the checker</Text>}
        {last && open.length === 0 && <Text color="green" bold>CLEAN  no open issues</Text>}
        {open.map(issue => {
          const card = issue.entity ? affected.find(c => c.entity === issue.entity) : undefined
          return (
            <Box flexDirection="column" borderStyle="round" borderColor={issue.level === 'error' ? 'red' : 'yellow'} paddingX={1} marginTop={1}>
              <Box flexDirection="row" gap={1}>
                <Text bold color={issue.level === 'error' ? 'red' : 'yellow'}>{issue.level === 'error' ? 'ERROR' : 'WARNING'}</Text>
                <Text wrap="wrap">{issue.title}</Text>
              </Box>
              {card ? (
                <Box marginTop={1}>{cardBody(card, true)}</Box>
              ) : (
                <Box flexDirection="column">
                  {issue.path && <Text dimColor wrap="wrap">in {issue.path}</Text>}
                  {issue.diff && changedLines(issue.diff).map(l => (
                    <Text color={l.startsWith('+') ? 'green' : 'red'} mono wrap="wrap">{'  '}{l}</Text>
                  ))}
                  {issue.why && <Text dimColor wrap="wrap">{issue.why}</Text>}
                  {issue.note && <Text color="yellow" wrap="wrap">{issue.note}</Text>}
                  {issue.output && <Text color="red" wrap="wrap">{issue.output}</Text>}
                  {issue.rules.length > 0 && issue.id.startsWith('gate:') && <Text dimColor>the rule this code enforces</Text>}
                  {issue.rules.length > 0 && issue.id.startsWith('check:') && <Text dimColor>the rule this check covers</Text>}
                  {issue.rules.length > 0 && issue.id.startsWith('edit:') && <Text dimColor>rules at risk: they name what changed</Text>}
                  {issue.rules.map(r => ruleBlock(r, true, false))}
                </Box>
              )}
              {actions(issue)}
            </Box>
          )
        })}
        {leftCount > 0 && (
          <Box flexDirection="row" gap={1} marginTop={1}>
            <Text dimColor>{leftCount} left alone</Text>
            <Button key="left:toggle" label={leftShown ? 'Hide' : 'Show'} onPress={() => void update($, showLeft, v => !v)} />
          </Box>
        )}
        {leftShown && leftIssues.map(issue => {
          const card = issue.entity ? affected.find(c => c.entity === issue.entity) : undefined
          return (
            <Box flexDirection="column" borderStyle="round" borderDimColor paddingX={1} marginTop={1}>
              <Box flexDirection="row" gap={1}>
                <Text bold dimColor>LEFT ALONE</Text>
                <Text dimColor wrap="wrap">{issue.title}</Text>
              </Box>
              {card && <Box marginTop={1}>{cardBody(card, false)}</Box>}
              <Box marginTop={1}>
                <Button key={`back:${issue.id}`} label="Take it back" onPress={() => void takeBack(issue.id)} />
              </Box>
            </Box>
          )
        })}
        {checks.length > 0 && (
          <Box flexDirection="column" borderStyle="round" borderDimColor paddingX={1} marginTop={1}>
            <Box flexDirection="row" gap={1}>
              <Text bold dimColor>VERIFIED</Text>
              <Text dimColor>{checkSummary}</Text>
            </Box>
            {checks.map(v => (
              <Box flexDirection="row" gap={1}>
                <Text color={tone(v)} dimColor={v.status === 'not_run'} wrap="wrap">{mark(v)} {plain(v.rule)}{v.status === 'passed' ? '' : `  ${evidenceLabel(v)}`}</Text>
                {v.status !== 'passed' && v.status !== 'failed' && !couldNotRun(v) && (
                  inChat[verifyId(v)] ? (
                    <Text dimColor italic>Verifying in chat…</Text>
                  ) : (
                    <Button key={verifyId(v)} label={`Verify ${plain(v.rule)}`} onPress={() => void act(verifyId(v), 'fixing', verifyPrompt(doms, v, dir))} />
                  )
                )}
              </Box>
            ))}
          </Box>
        )}
        {groups.length > 0 && (
          <Box flexDirection="column" borderStyle="round" borderDimColor paddingX={1} marginTop={1}>
            <Box flexDirection="row" gap={1}>
              <Text bold dimColor>RULES</Text>
              <Text dimColor>{ruleCount} in {[...new Set(groups.map(g => `ontology/${g.file}`))].join(', ')}, {ungated ? `${ungated} without a gate` : 'every one gated'}</Text>
            </Box>
            {groups.map(g => {
              const isOpen = unfolded.includes(g.key)
              const missing = g.rules.filter(r => !r.gate).length
              return (
                <Box flexDirection="column" marginTop={1}>
                  <Box flexDirection="row" gap={1}>
                    <Button key={`group:${g.key}`} label={`${isOpen ? '▾' : '▸'} ${g.name} (${g.rules.length})`} onPress={() => toggleGroup(g.key)} />
                    {missing > 0 && <Text color="red">{missing} without a gate</Text>}
                  </Box>
                  {isOpen && g.rules.map(r => ruleBlock(r, false, false))}
                </Box>
              )
            })}
          </Box>
        )}
        <Box flexDirection="column" borderStyle="round" borderDimColor paddingX={1} marginTop={1}>
          <Box flexDirection="row" gap={1}>
            <Text bold dimColor>EVIDENCE</Text>
            <Text dimColor>what each check saw, newest result per check</Text>
          </Box>
          {STAGES.map(stage => {
            const line = checkLine(stage, latest.get(stage), stage === 'edit' ? closedAt : undefined)
            if (line.tone === 'none') return <Text dimColor wrap="wrap">{line.text}</Text>
            return <Text color={line.tone === 'bad' ? 'red' : 'green'} wrap="wrap">{line.text}</Text>
          })}
          <Box marginTop={1}>
            <Text bold dimColor>EDITED{edits.at ? `  ${clock(edits.at)}` : ''}</Text>
          </Box>
          {edits.files.length === 0 && <Text dimColor>no governed file edited yet</Text>}
          {edits.files.map(f => (
            <Text color={f.tier === 'affecting' && open.length ? 'yellow' : undefined} dimColor={!open.length} wrap="wrap">{fileLine(f)}</Text>
          ))}
        </Box>
      </Box>
    )
  })
}
