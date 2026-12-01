import { mongooseAdapter } from '@payloadcms/db-mongodb'
import { MongoMemoryReplSet } from 'mongodb-memory-server'
import { buildConfig, getPayload, type Block, type CollectionConfig, type Config, type Payload } from 'payload'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

import { valuesMayChange } from '../src/collections.js'
import { restockPlugin } from '../src/index.js'

/*
 * Blocks that hold themselves: in their own fields, in a block only the config lists, or through a block reference.
 * Startup must finish, and the write check must still find a hook anywhere inside them. Made-up names throughout.
 */
type Doc = Record<string, any> // eslint-disable-line @typescript-eslint/no-explicit-any

const hooked = { hooks: { beforeChange: [({ value }: { value?: unknown }) => value] } }

/** A block whose own blocks field lists the block itself. */
const inlineLoop = (slug: string, hook = false): Block => {
  const block: Block = { slug, fields: [{ name: 'note', type: 'text', ...(hook ? hooked : {}) }] }
  block.fields.push({ name: 'children', type: 'blocks', blocks: [block] })
  return block
}
/** A config block that names itself through a block reference. */
const refLoop = (slug: string, hook = false): Block => ({
  slug,
  fields: [
    { name: 'note', type: 'text', ...(hook ? hooked : {}) },
    { name: 'children', type: 'blocks', blocks: [], blockReferences: [slug] },
  ],
})

describe('blocks that hold themselves, read directly', () => {
  it('finish for a block that lists itself in its own fields, and still find a hook inside it', () => {
    expect(valuesMayChange([{ name: 'body', type: 'blocks', blocks: [inlineLoop('a')] }], [])).toBe(false)
    expect(valuesMayChange([{ name: 'body', type: 'blocks', blocks: [inlineLoop('a', true)] }], [])).toBe(true)
  })

  it('finish for a block only the config lists, reached because any blocks field exists, and still find a hook inside it', () => {
    const plain = [{ name: 'body', type: 'blocks', blocks: [{ slug: 'plain', fields: [{ name: 'x', type: 'text' }] }] }]
    expect(valuesMayChange(plain, [inlineLoop('loose')])).toBe(false)
    expect(valuesMayChange(plain, [inlineLoop('loose', true)])).toBe(true)
    expect(valuesMayChange(plain, [refLoop('loose')])).toBe(false)
    expect(valuesMayChange(plain, [refLoop('loose', true)])).toBe(true)
  })

  it('finish for a block reference that names itself, directly or through another block, and still find a hook inside it', () => {
    const field = [{ name: 'body', type: 'blocks', blocks: [], blockReferences: ['tree'] }]
    expect(valuesMayChange(field, [refLoop('tree')])).toBe(false)
    expect(valuesMayChange(field, [refLoop('tree', true)])).toBe(true)
    const pair = (hook: boolean): Block[] => [
      { slug: 'tree', fields: [{ name: 'kids', type: 'blocks', blocks: [], blockReferences: ['leaf'] }] },
      { slug: 'leaf', fields: [{ name: 'n', type: 'text', ...(hook ? hooked : {}) }, { name: 'back', type: 'blocks', blocks: [], blockReferences: ['tree'] }] },
    ]
    expect(valuesMayChange(field, pair(false))).toBe(false)
    expect(valuesMayChange(field, pair(true))).toBe(true)
  })

  it('walks two different blocks that share a slug, so a hook in the second is still found', () => {
    const first: Block = { slug: 'twin', fields: [{ name: 'a', type: 'text' }] }
    const second: Block = { slug: 'twin', fields: [{ name: 'b', type: 'text', ...hooked }] }
    expect(valuesMayChange([{ name: 'body', type: 'blocks', blocks: [first, second] }], [])).toBe(true)
  })
})

describe('the startup warning', () => {
  it('never stops Payload starting: when the check throws, it logs one plain warning and carries on', async () => {
    let hostRan = false
    const config = restockPlugin()({ collections: [{ slug: 'users', auth: true, fields: [] }], onInit: async () => void (hostRan = true) } as unknown as Config) as Config
    const warn = vi.fn()
    const broken = {
      logger: { warn },
      config: { blocks: [] },
      get collections(): never {
        throw new RangeError('made-up failure')
      },
    } as unknown as Payload
    await expect(config.onInit!(broken)).resolves.toBeUndefined()
    expect(hostRan).toBe(true)
    expect(warn).toHaveBeenCalledTimes(1)
    expect(String(warn.mock.calls[0]?.[0])).toMatch(/^restock: couldn’t check at startup/)
    expect(String(warn.mock.calls[0]?.[0])).not.toMatch(/made-up failure/)
  })
})

describe('Restock’s startup work on blocks that hold themselves', () => {
  /*
   * Payload 3.92 with the MongoDB adapter stops on these configs by itself before Restock's startup work runs, so
   * this hands Restock's onInit the collections a database adapter that accepts them would give it.
   */
  it('finishes for all three shapes and names each collection that reaches a hook', async () => {
    const plain = { slug: 'plain', fields: [{ name: 'x', type: 'text' }] }
    const configs: Record<string, { fields: unknown[]; blocks: Block[]; named: string[] }> = {
      inline: { fields: [{ name: 'body', type: 'blocks', blocks: [inlineLoop('a', true)] }], blocks: [], named: ['supplier-items'] },
      configOnly: { fields: [{ name: 'body', type: 'blocks', blocks: [plain] }], blocks: [inlineLoop('loose', true)], named: ['supplier-items'] },
      reference: { fields: [{ name: 'body', type: 'blocks', blocks: [], blockReferences: ['tree'] }], blocks: [refLoop('tree', true)], named: ['supplier-items'] },
      unhooked: { fields: [{ name: 'body', type: 'blocks', blocks: [], blockReferences: ['tree'] }], blocks: [refLoop('tree'), inlineLoop('loose')], named: [] },
    }
    for (const [shape, c] of Object.entries(configs)) {
      const config = restockPlugin({ overrides: { items: (x) => ({ ...x, fields: [...x.fields, ...(c.fields as never[])] }) } })({ collections: [{ slug: 'users', auth: true, fields: [] }] } as unknown as Config) as Config
      const collections = Object.fromEntries(config.collections!.map((x) => [x.slug, { config: x }]))
      const warn = vi.fn()
      await config.onInit!({ logger: { warn }, config: { blocks: c.blocks }, collections } as unknown as Payload)
      const lines = warn.mock.calls.map((x) => String(x[0]))
      expect(lines.filter((l) => /couldn’t check at startup/.test(l)), shape).toEqual([])
      // Restock's own hooks are its last on every collection, so only the blocks decide.
      expect(lines.map((l) => l.match(/^restock: on ([\w-]+),/)?.[1]).sort(), shape).toEqual(c.named)
    }
  })
})

describe('a collection with drafts on', () => {
  let payload: Payload
  let mongo: MongoMemoryReplSet
  let manage: unknown = false
  const as = { user: { id: 'f'.repeat(24), collection: 'users' }, overrideAccess: false, depth: 0 }

  beforeAll(async () => {
    mongo = await MongoMemoryReplSet.create({ replSet: { count: 1, storageEngine: 'wiredTiger', ip: '127.0.0.1' }, instanceOpts: [{ args: ['--nounixsocket'] }] })
    const config = await buildConfig({
      secret: 'test-secret-not-for-production',
      telemetry: false,
      typescript: { autoGenerate: false },
      db: mongooseAdapter({ url: mongo.getUri('restock-drafts'), ensureIndexes: true }),
      collections: [{ slug: 'users', auth: true, fields: [] }],
      admin: { user: 'users' },
      plugins: [
        restockPlugin({
          access: { manage: () => manage as never, read: () => true },
          overrides: { suppliers: (c: CollectionConfig) => ({ ...c, versions: { drafts: true } }) },
        }),
      ],
    })
    payload = await getPayload({ config })
  }, 180_000)

  afterAll(async () => {
    await payload?.destroy()
    await mongo?.stop()
  })

  it('checks a draft and a publish against the query answer, and stores only what matches', async () => {
    const count = async (name: string) => (await payload.count({ collection: 'suppliers' as never, where: { name: { equals: name } }, overrideAccess: true })).totalDocs
    try {
      manage = { notes: { not_equals: 'OUT' } }
      const draft = (await payload.create({ collection: 'suppliers' as never, data: { name: 'Draft one' } as never, draft: true, ...as })) as Doc
      expect(draft._status).toBe('draft')
      await expect(payload.create({ collection: 'suppliers' as never, data: { name: 'Draft out', notes: 'OUT' } as never, draft: true, ...as })).rejects.toMatchObject({ status: 403 })
      await expect(payload.update({ collection: 'suppliers' as never, id: draft.id, data: { notes: 'OUT' } as never, draft: true, ...as })).rejects.toMatchObject({ status: 403 })
      const published = (await payload.update({ collection: 'suppliers' as never, id: draft.id, data: { _status: 'published', notes: 'fine' } as never, ...as })) as Doc
      expect(published._status).toBe('published')
      expect(await count('Draft out')).toBe(0)
      const stored = (await payload.findByID({ collection: 'suppliers' as never, id: draft.id, draft: true, overrideAccess: true, depth: 0 })) as Doc
      expect(stored.notes).toBe('fine')
    } finally {
      manage = false
    }
  })
})
