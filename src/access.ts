import type { Where } from 'payload'
import { validOperatorSet } from 'payload/shared'
import { types } from 'node:util'

const plain = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v) && Object.keys(v).length > 0

/** An operand with nothing in it: undefined, null, an empty or blank string, NaN, `{}` or `[]`. */
const blank = (v: unknown): boolean =>
  v === undefined ||
  v === null ||
  (typeof v === 'string' && v.trim() === '') ||
  (typeof v === 'number' && Number.isNaN(v)) ||
  (Array.isArray(v) ? v.length === 0 : v !== null && typeof v === 'object' && Object.keys(v as object).length === 0)

/**
 * One operator's value: `exists` takes a boolean; `in` may take an empty list (it matches nothing); every other
 * operand must hold something, and a list may hold no blank values.
 */
const goodOperand = (op: string, v: unknown): boolean => {
  if (op === 'exists') return typeof v === 'boolean'
  if (Array.isArray(v)) return (op === 'in' || v.length > 0) && v.every((x) => !blank(x))
  return !blank(v)
}

/**
 * A well-formed, non-empty Payload query: every key is `and`/`or` (lowercase) with a non-empty list of queries, or a
 * non-empty field name with an object of known operators, each with a value that holds something. Anything else is
 * not a query and counts as no.
 */
export function isWhere(w: unknown): w is Where {
  if (!plain(w)) return false
  return Object.entries(w).every(([key, value]) => {
    if (key === 'and' || key === 'or') return Array.isArray(value) && value.length > 0 && value.every(isWhere)
    if (key.trim() === '' || key.toLowerCase() === 'and' || key.toLowerCase() === 'or') return false
    return plain(value) && Object.entries(value).every(([op, v]) => validOperatorSet.has(op as never) && goodOperand(op, v))
  })
}

/**
 * An access answer read strictly: exactly `true`, a well-formed query (the caller's reads must then apply it, with
 * `overrideAccess: false`), or `false` for everything else, a thrown error included.
 */
export async function trueOrWhere(check: () => unknown): Promise<true | Where | false> {
  try {
    const answer = await check()
    if (answer === true) return true
    if (isWhere(answer)) return answer
    return false
  } catch {
    return false
  }
}

/**
 * Collection access read strictly, for Payload itself: the host's answer goes through `trueOrWhere`, so a truthy
 * non-`true` value, a malformed query or a throw is a no. The host's function is looked up on each call.
 */
export const strict =
  (get: () => (args: never) => unknown) =>
  (args: unknown): Promise<true | Where | false> =>
    trueOrWhere(() => get()(args as never))

/** For an admin view whose reads all apply the person's access: `true` or a query lets them in, anything else doesn't. */
export const mayUse = async (check: () => unknown): Promise<boolean> => (await trueOrWhere(check)) !== false

/** The operators `matchesDoc` evaluates. A write-access query may use only these. */
export const DOC_OPERATORS = ['equals', 'not_equals', 'in', 'not_in', 'exists'] as const

/**
 * A field a write-access query may name, described by what the database stores in it:
 * - `string`, `number` or `boolean`: one value of exactly that type (text, textarea, email, select and radio; number;
 *   checkbox).
 * - `id`: an ID in the collection `to`, either a relationship or upload with one `relationTo` (`relation: true`,
 *   optionally `hasMany`), or the document's own `id`.
 */
export type DocField =
  | { kind: 'string' | 'number' | 'boolean'; hasMany?: false }
  | { kind: 'id'; to: string; relation: boolean; hasMany?: boolean }

/** What `matchesDoc` needs to know about the database it stands in for. */
export interface DocCheck {
  /** The fields a query may name. Any other name throws. */
  fields: ReadonlyMap<string, DocField>
  /** Whether a collection's IDs are text or numbers. */
  idType: (collection: string) => 'text' | 'number'
  /**
   * The ID, exactly as stored, of the document the database finds when asked for `id` equals this value, or
   * `undefined` when it finds none. It throws when it can't tell.
   */
  storedID: (collection: string, id: string | number) => Promise<string | number | undefined>
  /** False when the database may treat two different strings as equal (a MongoDB collation, say). */
  exactText: boolean
}

const missing = (v: unknown) => v === undefined || v === null
const fail = (why: string): never => {
  throw new Error(`restock: ${why}`)
}

/** A value of exactly the type the field stores, or a throw. */
function exactType(field: DocField, v: unknown, check: DocCheck): string | number | boolean {
  if (field.kind === 'id') {
    const want = check.idType(field.to) === 'number' ? 'number' : 'string'
    if (typeof v !== want || (typeof v === 'number' && !Number.isFinite(v)) || v === '') return fail('an ID here isn’t in the form the database stores')
    return v as string | number
  }
  if (typeof v !== field.kind || (typeof v === 'number' && !Number.isFinite(v))) return fail('a value here isn’t in the form the database stores')
  return v as string | number | boolean
}

/**
 * An ID the document holds must be one the database already has, spelled exactly as it's stored, or the database
 * might store or compare a different spelling of it.
 */
async function storedValue(field: DocField & { kind: 'id' }, v: string | number, check: DocCheck) {
  if ((await check.storedID(field.to, v)) !== v) fail('an ID here isn’t one the database has, in the form it stores')
}

/**
 * An operand a negative operator compares with must be a stored ID, spelled exactly as stored, and text must be
 * compared exactly. Otherwise the database might read it as something else than a strict comparison here does.
 */
async function negativeOperand(field: DocField, x: string | number | boolean, check: DocCheck) {
  if (typeof x === 'string' && !check.exactText) fail('the database may compare text loosely here')
  if (field.kind !== 'id') return
  // Only an ID that is stored, exactly as given, is sure to reach the database unchanged: an adapter may convert,
  // drop or reject any other value, and then a negative comparison no longer means what it says.
  if ((await check.storedID(field.to, x as string | number)) !== x) fail('an ID in this query isn’t one the database stores, in that form')
}

async function matchesField(field: DocField, value: unknown, op: string, operand: unknown, check: DocCheck): Promise<boolean> {
  if (!(DOC_OPERATORS as readonly string[]).includes(op)) return fail(`the operator ${op} isn’t supported in a write-access query`)
  const many = field.kind === 'id' && field.hasMany === true
  if (field.kind === 'id' && !field.relation && missing(value)) return fail('an ID that isn’t known yet can’t be checked')
  if (many && !missing(value) && !Array.isArray(value)) return fail('a list field doesn’t hold a list')
  const elements = missing(value) ? [] : many ? (value as unknown[]) : [value]
  const values = elements.map((v) => exactType(field, v, check))
  if (field.kind === 'id') for (const v of values) await storedValue(field, v as string | number, check)
  if (op === 'exists') {
    if (typeof operand !== 'boolean') return fail('exists takes true or false')
    // Databases disagree about empty strings and empty lists, so neither counts either way.
    if (many) return fail('exists isn’t supported on a list field')
    if (operand) return values.length > 0 && values[0] !== ''
    return missing(value)
  }
  const list = op === 'in' || op === 'not_in'
  if (list !== Array.isArray(operand)) return fail(`${op} takes ${list ? 'a list' : 'one value'}`)
  const operands = (list ? (operand as unknown[]) : [operand]).map((x) => exactType(field, x, check))
  const hit = values.some((v) => operands.includes(v))
  if (op === 'equals' || op === 'in') return hit
  for (const x of operands) await negativeOperand(field, x, check)
  if (hit) return false
  // Nothing stored: every database matches `not_equals`. `not_in` matches an empty relationship everywhere, but
  // SQL's NOT IN never matches an empty plain column, so it doesn't count there.
  if (values.length === 0 && op === 'not_in' && !(field.kind === 'id' && field.relation)) return false
  return true
}

/** A value the write check can't read safely. Reading it in a query fails the check. */
const UNREADABLE = Symbol('restock.unreadable')

/** Keys that change how JavaScript or a database driver reads an object. Data holding one, at any depth, isn't checked. */
const SPECIAL_KEYS = new Set(['__proto__', 'constructor', 'prototype', 'toJSON', 'toBSON'])

const plainProto = (v: object, proto: object) => {
  const p = Object.getPrototypeOf(v)
  return p === proto || p === null
}

/**
 * Submitted data the write check will read: a plain object or array (or a Date), never a Proxy, with only own data
 * properties and none of the special keys, all the way down. Anything else throws.
 */
function plainData(v: unknown, seen: Set<object>, depth: number): void {
  if (v === null || typeof v !== 'object') {
    if (typeof v === 'function' || typeof v === 'symbol') fail('submitted data holds a value the check can’t read')
    return
  }
  if (depth > 64 || seen.has(v)) fail('submitted data is nested too deeply to check')
  if (types.isProxy(v)) fail('submitted data holds a value the check can’t read')
  if (v instanceof Date && Object.getPrototypeOf(v) === Date.prototype && Reflect.ownKeys(v).length === 0) return
  if (Array.isArray(v) ? Object.getPrototypeOf(v) !== Array.prototype : !plainProto(v, Object.prototype)) fail('submitted data holds an object the check can’t read')
  seen.add(v)
  for (const key of Reflect.ownKeys(v)) {
    if (typeof key === 'symbol' || SPECIAL_KEYS.has(key)) fail('submitted data holds a key the check doesn’t accept')
    const d = Object.getOwnPropertyDescriptor(v, key)!
    if (!('value' in d)) fail('submitted data holds a value that is computed when read')
    plainData(d.value, seen, depth + 1)
  }
  seen.delete(v)
}

/** An own data property, never an inherited or computed one. */
function ownValue(obj: object, key: string): unknown {
  const d = Object.getOwnPropertyDescriptor(obj, key)
  if (!d) return undefined
  return 'value' in d ? d.value : UNREADABLE
}

/** One stored value, kept only when it's a plain value or a plain list of plain values. */
function storedForm(v: unknown): unknown {
  if (v === undefined || v === null || typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') return v
  if (!Array.isArray(v) || types.isProxy(v) || Object.getPrototypeOf(v) !== Array.prototype) return UNREADABLE
  const out: unknown[] = []
  for (let i = 0; i < v.length; i++) {
    const x = ownValue(v, String(i))
    if (x === null || !['string', 'number', 'boolean'].includes(typeof x)) return UNREADABLE
    out.push(x)
  }
  return out
}

/**
 * The document as it will be stored, for the fields a query may name, built only from own data properties. An
 * update stores each submitted value over the stored one; `undefined` keeps the stored value. The `id` comes only
 * from the stored row, so a query on `id` refuses a create. Submitted data that isn't plain throws.
 */
export function docToCheck(data: unknown, stored: object | null, fields: Iterable<string>): ReadonlyMap<string, unknown> {
  if (data === null || typeof data !== 'object' || Array.isArray(data) || types.isProxy(data) || !plainProto(data, Object.prototype)) return fail('submitted data isn’t a plain object')
  plainData(data, new Set(), 0)
  if (stored !== null && (typeof stored !== 'object' || types.isProxy(stored))) return fail('the stored document can’t be read')
  const doc = new Map<string, unknown>()
  for (const name of fields) {
    const submitted = name === 'id' ? undefined : ownValue(data, name)
    const value = submitted !== undefined ? submitted : stored ? ownValue(stored, name) : undefined
    doc.set(name, storedForm(value))
  }
  return doc
}

/**
 * Does this document, as it will be stored, match this query? Evaluated before a create or update is written, as a
 * stand-in for the database, so it answers yes only when the database certainly would:
 * - `and`/`or`, and `equals`, `not_equals`, `in`, `not_in` and `exists`, on the top-level fields in `check.fields`.
 * - Values and operands must already be of the exact type the field stores. Nothing is converted.
 * - An ID the document holds must exist and be spelled exactly as stored; so must an ID compared with
 *   `not_equals` or `not_in`.
 * - On a list field, `equals` and `in` match when any element does, and `not_equals` and `not_in` when none does.
 * - An empty field matches `not_equals`, `not_in` on a relationship, and `exists: false`.
 * Anything else throws, and callers treat a throw as no match.
 */
export async function matchesDoc(where: Where, doc: ReadonlyMap<string, unknown>, check: DocCheck): Promise<boolean> {
  if (!plain(where)) return fail('not a query')
  // Every part is evaluated, so a part that can't be checked refuses the whole query.
  let all = true
  for (const [name, constraint] of Object.entries(where)) {
    let result: boolean
    if (name === 'and' || name === 'or') {
      if (!Array.isArray(constraint) || constraint.length === 0) return fail(`${name} takes a list of queries`)
      const results: boolean[] = []
      for (const w of constraint) results.push(await matchesDoc(w as Where, doc, check))
      result = name === 'and' ? results.every(Boolean) : results.some(Boolean)
    } else {
      const field = check.fields.get(name)
      if (!field || name.includes('.') || !doc.has(name)) return fail(`${name} isn’t a field a write-access query can use`)
      if (!plain(constraint)) return fail(`${name} has no operators`)
      const value = doc.get(name)
      if (value === UNREADABLE) return fail(`${name} holds a value the check can’t read`)
      result = true
      for (const [op, operand] of Object.entries(constraint)) if (!(await matchesField(field, value, op, operand, check))) result = false
    }
    all &&= result
  }
  return all
}
