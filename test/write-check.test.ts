import { mongooseAdapter } from '@payloadcms/db-mongodb'
import { REST_POST } from '@payloadcms/next/routes'
import { MongoMemoryReplSet } from 'mongodb-memory-server'
import { buildConfig, getPayload, type CollectionConfig, type Field, type Payload, type PayloadRequest, type SanitizedConfig, type Where } from 'payload'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

import { restockPlugin } from '../src/index.js'
import { asInternal, INTERNAL } from '../src/util.js'

/*
 * The write check stands in for the database: whatever it allows, the database must match once the document is
 * stored. These tests write through the real Payload and MongoDB, then ask the database with the same query.
 * Made-up sites, codes and names throughout.
 */
type Doc = Record<string, any> // eslint-disable-line @typescript-eslint/no-explicit-any

let payload: Payload
let built: SanitizedConfig
let token: string
let mongo: MongoMemoryReplSet
let person: Doc
let manage: unknown = false
let hostInits = 0
const UNSET = Symbol('unset')

const extraFields: Field[] = [
  { name: 'site', type: 'relationship', relationTo: 'sites' },
  { name: 'code', type: 'relationship', relationTo: 'codes' },
  { name: 'num', type: 'relationship', relationTo: 'nums' },
  { name: 'sites', type: 'relationship', relationTo: 'sites', hasMany: true },
  { name: 'label', type: 'text' },
  { name: 'rank', type: 'number' },
  { name: 'flag', type: 'checkbox' },
  { name: 'kind', type: 'select', options: ['one', 'two'] },
]

const as = (u: Doc) => ({ user: { ...u, collection: 'users' }, overrideAccess: false })
const create = (collection: string, data: Doc, extra: Doc = {}) => payload.create({ collection: collection as never, data: data as never, depth: 0, ...extra }) as Promise<Doc>
const update = (collection: string, id: unknown, data: Doc, extra: Doc = {}) => payload.update({ collection: collection as never, id: id as string, data: data as never, depth: 0, ...extra }) as Promise<Doc>
/** Does the database match this stored document with this query? */
const dbMatches = async (id: unknown, where: Where) => {
  try {
    return (await payload.count({ collection: 'suppliers' as never, where: { and: [{ id: { equals: id } }, where] }, overrideAccess: true })).totalDocs === 1
  } catch {
    return false
  }
}

/** A request through Payload's own REST route, with the raw body exactly as given. */
const rest = async (slug: string, body: string) => {
  const req = new Request(`http://localhost/api/${slug}`, { method: 'POST', headers: { Authorization: `JWT ${token}`, 'Content-Type': 'application/json' }, body })
  const res = await REST_POST(Promise.resolve(built))(req, { params: Promise.resolve({ slug: [slug] }) })
  return res.status
}

beforeAll(async () => {
  mongo = await MongoMemoryReplSet.create({ replSet: { count: 1, storageEngine: 'wiredTiger', ip: '127.0.0.1' }, instanceOpts: [{ args: ['--nounixsocket'] }] })
  built = await buildConfig({
      secret: 'test-secret-not-for-production',
      telemetry: false,
      typescript: { autoGenerate: false },
      db: mongooseAdapter({ url: mongo.getUri('restock-write-check'), ensureIndexes: true }),
      // A config-level block with a hooked field, used by orders through a block reference.
      blocks: [{ slug: 'hooked', fields: [{ name: 'note', type: 'text', hooks: { beforeChange: [({ value }) => value] } }] }],
      collections: [
        { slug: 'sites', fields: [{ name: 'name', type: 'text' }] },
        { slug: 'codes', fields: [{ name: 'id', type: 'text' }] },
        { slug: 'nums', fields: [{ name: 'id', type: 'number' }] },
        { slug: 'users', auth: true, fields: [] },
      ],
      admin: { user: 'users' },
      // The host's own start-up work, which Restock's must not replace.
      onInit: async () => {
        hostInits += 1
      },
      plugins: [
        restockPlugin({
          access: { manage: () => manage as never, read: () => true },
          overrides: {
            suppliers: (c: CollectionConfig) => ({ ...c, fields: [...c.fields, ...extraFields] }),
            // A host hook after Restock's, and a field in a list with its own hook: both can change values after the check.
            settings: (c: CollectionConfig) => ({ ...c, hooks: { ...c.hooks, beforeChange: [...(c.hooks?.beforeChange ?? []), ({ data }) => data] } }),
            items: (c: CollectionConfig) => ({ ...c, fields: [...c.fields, { name: 'bins', type: 'array', fields: [{ name: 'shelf', type: 'text', hooks: { beforeChange: [({ value }) => value] } }] }] }),
            orders: (c: CollectionConfig) => ({ ...c, fields: [...c.fields, { name: 'extras', type: 'blocks', blocks: [], blockReferences: ['hooked'] }] }),
          },
        }),
      ],
    })
  payload = await getPayload({ config: built })
  person = await create('users', { email: 'person@example.com', password: 'a-long-test-password' })
  token = (await payload.login({ collection: 'users' as never, data: { email: 'person@example.com', password: 'a-long-test-password' } })).token!
}, 180_000)

afterAll(async () => {
  await payload?.destroy()
  await mongo?.stop()
})

describe('the write check never allows what the database would not match', () => {
  it('holds for every operator, field type and spelling in the table, on create and update', async () => {
    const [a, b] = [await create('sites', { name: 'Site A' }), await create('sites', { name: 'Site B' })]
    await create('codes', { id: 'abc' })
    await create('codes', { id: 'xyz' })
    await create('nums', { id: 5 })
    await create('nums', { id: 6 })
    const A = String(a.id)
    const B = String(b.id)
    const upper = (s: string) => (s.toUpperCase() !== s ? s.toUpperCase() : s.replace(/^./, (c) => (c === '0' ? 'a' : '0')))
    expect(upper(A)).not.toBe(A)
    const absent = 'f'.repeat(24)
    type V = { v: unknown; canon: boolean }
    const c = (v: unknown): V => ({ v, canon: true })
    const n = (v: unknown): V => ({ v, canon: false })
    // Submitted values, and the operands a host's query might hold. `canon` marks a value in the exact form it is
    // stored in; for an ID that also means a document with that ID exists.
    const table: Record<string, { data: V[]; operands: V[]; many?: boolean; plain?: boolean }> = {
      site: { data: [c(A), n(upper(A)), c(UNSET), n(absent)], operands: [c(A), n(upper(A)), c(B), n(absent), n('not-an-id')] },
      code: { data: [c('abc'), n('ABC'), c(UNSET)], operands: [c('abc'), n('ABC'), c('xyz'), n('nope')] },
      num: { data: [c(5), n('5'), c(UNSET), n(7)], operands: [c(5), n('5'), c(6), n(7)] },
      sites: { data: [c([A]), n([upper(A)]), c([A, B]), c([])], operands: [c(A), n(upper(A)), c(B)], many: true },
      label: { data: [c('Blue'), n('blue'), c(''), c(UNSET)], operands: [c('Blue'), c('blue'), c('Red')], plain: true },
      rank: { data: [c(5), n('5'), c(0), c(UNSET)], operands: [c(5), n('5'), c(0), c(4)], plain: true },
      flag: { data: [c(true), n('true'), c(false), c(UNSET)], operands: [c(true), n('true'), c(false)], plain: true },
      kind: { data: [c('one'), c(UNSET)], operands: [c('one'), c('two'), n('One')], plain: true },
    }
    const base = { site: A, code: 'abc', num: 5, sites: [A], label: 'Blue', rank: 5, flag: true, kind: 'one' }
    let allowed = 0
    let refused = 0
    let checked = 0
    const overStrict: string[] = []
    for (const [field, spec] of Object.entries(table)) {
      const queries: { where: Where; canon: boolean }[] = [{ where: { [field]: { exists: true } }, canon: true }, { where: { [field]: { exists: false } }, canon: true }]
      for (const x of spec.operands)
        for (const op of ['equals', 'not_equals', 'in', 'not_in']) queries.push({ where: { [field]: { [op]: op.endsWith('in') ? [x.v] : x.v } } as Where, canon: x.canon })
      for (const d of spec.data)
        for (const q of queries)
          for (const operation of ['create', 'update'] as const) {
            const label = `${operation} ${field}=${String(d.v === UNSET ? 'unset' : JSON.stringify(d.v))} ${JSON.stringify(q.where)}`
            const value = d.v === UNSET ? (operation === 'create' ? undefined : null) : d.v
            const data: Doc = { name: 'Write check', ...(value === undefined ? {} : { [field]: value }) }
            // Payload itself only lets a person update a document the query already matches.
            const fresh = async () => (operation === 'create' ? { id: undefined, matches: true } : await create('suppliers', { name: 'Write check base', ...base }).then(async (d) => ({ id: d.id, matches: await dbMatches(d.id, q.where) })))
            const before = await fresh()
            manage = q.where
            let written: Doc | null = null
            try {
              if (operation === 'create') written = await create('suppliers', data, as(person))
              else written = await update('suppliers', before.id, data, as(person))
            } catch (error) {
              expect([400, 403], label).toContain((error as { status?: number }).status)
            } finally {
              manage = false
            }
            if (written) {
              allowed++
              expect(await dbMatches(written.id, q.where), label).toBe(true)
            } else refused++
            // For values and operands already in their stored form, the check should also allow what matches.
            if (!d.canon || !q.canon || !before.matches) continue
            checked++
            const plainWrite = operation === 'create' ? await create('suppliers', data) : await update('suppliers', (await fresh()).id, data)
            if ((await dbMatches(plainWrite.id, q.where)) && !written) overStrict.push(label)
          }
    }
    // Refused on purpose though MongoDB would match: exists on a list field, not_in on an empty plain field (SQL
    // doesn't match it), and exists: false on an empty string (SQL doesn't match it).
    const onPurpose = (l: string) => /"exists":/.test(l) && /sites/.test(l) || /"not_in"/.test(l) && /=(unset|null)/.test(l) || /=""/.test(l) && /"exists":false/.test(l)
    expect(overStrict.filter((l) => !onPurpose(l))).toEqual([])
    expect(allowed).toBeGreaterThan(100)
    expect(refused).toBeGreaterThan(100)
    expect(checked).toBeGreaterThan(200)
  }, 240_000)

  it('allows a correct host query with not_equals on a field the document leaves empty', async () => {
    const site = await create('sites', { name: 'Site C' })
    manage = { and: [{ site: { equals: String(site.id) } }, { label: { not_equals: 'OUT' } }] }
    try {
      const made = await create('suppliers', { name: 'No label', site: site.id }, as(person))
      expect(made.label ?? null).toBeNull()
      expect((await update('suppliers', made.id, { name: 'Still no label' }, as(person))).name).toBe('Still no label')
      await expect(create('suppliers', { name: 'Marked out', site: site.id, label: 'OUT' }, as(person))).rejects.toMatchObject({ status: 403 })
    } finally {
      manage = false
    }
  })

  it('refuses a query answer when a hook could change values after the check, and still allows a true answer', async () => {
    manage = { organizationName: { not_equals: 'Elsewhere' } }
    try {
      await expect(create('restock-settings', { organizationName: 'Here' }, as(person))).rejects.toMatchObject({ status: 403 })
      const supplier = await create('suppliers', { name: 'Hooked items supplier' })
      manage = { sku: { not_equals: 'NOPE' } }
      await expect(create('supplier-items', { supplier: supplier.id, sku: 'H-1', name: 'Hooked item' }, as(person))).rejects.toMatchObject({ status: 403 })
      manage = true
      expect((await create('restock-settings', { organizationName: 'Here' }, as(person))).organizationName).toBe('Here')
      expect((await create('supplier-items', { supplier: supplier.id, sku: 'H-1', name: 'Hooked item' }, as(person))).sku).toBe('H-1')
    } finally {
      manage = false
    }
  })

  it('refuses a negative text comparison when the database compares text with a collation', async () => {
    const db = payload.db as unknown as { collation?: unknown }
    const before = db.collation
    manage = { label: { not_equals: 'Blue' } }
    try {
      expect((await create('suppliers', { name: 'No collation', label: 'Green' }, as(person))).label).toBe('Green')
      db.collation = { locale: 'en', strength: 2 }
      await expect(create('suppliers', { name: 'With collation', label: 'BLUE' }, as(person))).rejects.toMatchObject({ status: 403 })
    } finally {
      db.collation = before
      manage = false
    }
  })

  it('checks only the submitted data’s own values: a __proto__ key, sent raw over REST or through the Local API, is refused and nothing is stored', async () => {
    const site = await create('sites', { name: 'Site F' })
    const A = String(site.id)
    const stored = async (name: string) => (await payload.count({ collection: 'suppliers' as never, where: { name: { equals: name } }, overrideAccess: true })).totalDocs
    manage = { site: { equals: A } }
    try {
      expect(await rest('suppliers', JSON.stringify({ name: 'Plain over REST', site: A }))).toBe(201)
      expect(await rest('suppliers', `{"__proto__":{"site":"${A}"},"name":"Proto over REST"}`)).toBe(403)
      // Refused even when the data's own value would match.
      expect(await rest('suppliers', `{"name":"Proto beside a match","site":"${A}","__proto__":{"site":"${A}"}}`)).toBe(403)
      expect(await rest('suppliers', `{"name":"Proto deep inside","site":"${A}","orderNotes":"x","extra":{"__proto__":{"site":"${A}"}}}`)).toBe(403)
      await expect(create('suppliers', JSON.parse(`{"__proto__":{"site":"${A}"},"name":"Proto in the Local API"}`), as(person))).rejects.toMatchObject({ status: 403 })
      const mine = await create('suppliers', { name: 'Proto update', site: A }, as(person))
      await expect(update('suppliers', mine.id, JSON.parse(`{"__proto__":{"site":"${A}"},"label":"x"}`), as(person))).rejects.toMatchObject({ status: 403 })
      expect((await payload.findByID({ collection: 'suppliers' as never, id: mine.id, depth: 0 })).label ?? null).toBeNull()
      for (const name of ['Proto over REST', 'Proto beside a match', 'Proto deep inside', 'Proto in the Local API']) expect(await stored(name), name).toBe(0)
      expect(await stored('Plain over REST')).toBe(1)
    } finally {
      manage = false
    }
  })

  it('refuses a query answer on a collection whose block reference has a hooked field, and still allows a true answer', async () => {
    const supplier = await create('suppliers', { name: 'Block reference supplier' })
    manage = { notes: { not_equals: 'NOPE' } }
    try {
      await expect(create('purchase-orders', { supplier: supplier.id }, as(person))).rejects.toMatchObject({ status: 403 })
      manage = true
      expect((await create('purchase-orders', { supplier: supplier.id }, as(person))).status).toBe('draft')
    } finally {
      manage = false
    }
  })

  it('refuses an update when the stored row read back isn’t the document being updated', async () => {
    const site = await create('sites', { name: 'Site G' })
    manage = { site: { equals: String(site.id) } }
    const db = payload.db as unknown as { findOne: (args: Doc) => Promise<Doc | null> }
    const real = db.findOne
    try {
      const mine = await create('suppliers', { name: 'Read back', site: site.id }, as(person))
      // The write check reads the row by `id` alone; Payload's own read adds the access query with `and`.
      db.findOne = async function (this: unknown, args: Doc) {
        const found = await real.call(this, args)
        return args.collection === 'suppliers' && args.where?.id && found && String(found.id) === String(mine.id) ? { ...found, id: 'f'.repeat(24) } : found
      }
      await expect(update('suppliers', mine.id, { name: 'Renamed' }, as(person))).rejects.toMatchObject({ status: 403 })
      db.findOne = real
      expect((await update('suppliers', mine.id, { name: 'Renamed' }, as(person))).name).toBe('Renamed')
    } finally {
      db.findOne = real
      manage = false
    }
  })

  it('names once at startup each collection where a query answer will refuse every write', async () => {
    const warn = vi.spyOn(payload.logger, 'warn').mockImplementation(() => undefined)
    try {
      // Payload ran it once at start-up; the host's own onInit ran then too.
      expect(hostInits).toBe(1)
      await payload.config.onInit?.(payload)
      expect(hostInits).toBe(2)
      const lines = warn.mock.calls.map((c) => String(c[0]))
      expect(lines.map((l) => l.match(/^restock: on ([\w-]+),/)?.[1]).sort()).toEqual(['purchase-orders', 'restock-settings', 'supplier-items'])
    } finally {
      warn.mockRestore()
    }
  })
})

describe('Restock’s own writes', () => {
  it('mark only their own request copy, so other work on the same request is still checked', async () => {
    const site = await create('sites', { name: 'Site D' })
    const other = await create('sites', { name: 'Site E' })
    manage = { site: { equals: String(site.id) } }
    const req = { user: { ...person, collection: 'users' }, context: { kept: 1 } } as unknown as PayloadRequest
    let open!: () => void
    const gate = new Promise<void>((resolve) => (open = resolve))
    let seen: Doc | undefined
    try {
      const internal = asInternal(req, async (own) => {
        seen = { ...own.context }
        await gate
      })
      expect(req.context[INTERNAL]).toBeUndefined()
      await expect(create('suppliers', { name: 'Sibling write', site: other.id }, { req, overrideAccess: false })).rejects.toMatchObject({ status: 403 })
      open()
      await internal
    } finally {
      manage = false
    }
    expect(seen).toEqual({ kept: 1, [INTERNAL]: true })
    expect(req.context).toEqual({ kept: 1 })
  })
})
