import { kittingPlugin } from '@extantape/payload-plugin-kitting'
import { mongooseAdapter } from '@payloadcms/db-mongodb'
import { MongoMemoryServer } from 'mongodb-memory-server'
import { buildConfig, getPayload, type CollectionConfig, type Field, type Payload } from 'payload'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { receiveInFull, receiveOrder, restockPlugin } from '../src/index.js'

// Receiving and order bookkeeping on a standalone MongoDB (no transactions), with Kitting. Made-up sites, people and supplies.
type Doc = Record<string, any> // eslint-disable-line @typescript-eslint/no-explicit-any

let payload: Payload
let mongo: MongoMemoryServer
let site: Doc, buyer: Doc, other: Doc
const tenantField: Field = { name: 'tenant', type: 'relationship', relationTo: 'tenants', required: true }
const withTenant = (c: CollectionConfig): CollectionConfig => ({ ...c, fields: [tenantField, ...c.fields] })
// Stands in for Kitting refusing a movement (its own rules differ from Restock's): supplies listed here are refused.
const refused = new Set<string>()
const refusing = (c: CollectionConfig): CollectionConfig => ({
  ...withTenant(c),
  hooks: {
    ...c.hooks,
    beforeChange: [
      ({ data }) => {
        if (refused.has(String(data.item))) throw new Error('Refused by the stock system.')
        return data
      },
      ...(c.hooks?.beforeChange ?? []),
    ],
  },
})
const create = (collection: string, data: Doc, extra: Doc = {}) => payload.create({ collection: collection as never, data: data as never, depth: 0, ...extra }) as Promise<Doc>
const update = (collection: string, id: unknown, data: Doc, extra: Doc = {}) => payload.update({ collection: collection as never, id: id as string, data: data as never, depth: 0, ...extra }) as Promise<Doc>
const get = (collection: string, id: unknown) => payload.findByID({ collection: collection as never, id: id as string, depth: 0 }) as Promise<Doc>
const as = (u: Doc) => ({ user: { ...u, collection: 'users' }, overrideAccess: false })
const received = async (supply: unknown) => (await payload.count({ collection: 'supply-movements' as never, where: { and: [{ item: { equals: supply } }, { kind: { equals: 'received' } }] } })).totalDocs

beforeAll(async () => {
  mongo = await MongoMemoryServer.create()
  payload = await getPayload({
    config: await buildConfig({
      secret: 'test-secret-not-for-production',
      telemetry: false,
      typescript: { autoGenerate: false },
      db: mongooseAdapter({ url: mongo.getUri('restock-receive'), ensureIndexes: true }),
      collections: [{ slug: 'tenants', fields: [{ name: 'name', type: 'text' }] }, { slug: 'users', auth: true, fields: [] }],
      admin: { user: 'users' },
      plugins: [
        kittingPlugin({
          scopeField: 'tenant',
          overrides: { items: withTenant, suppliers: withTenant, movements: refusing, recipes: withTenant, lots: withTenant, units: withTenant, requests: withTenant, boxes: withTenant, postage: withTenant, settings: withTenant },
        }),
        restockPlugin({ overrides: { items: withTenant, orders: withTenant, settings: withTenant } }),
      ],
    }),
  })
  site = await create('tenants', { name: 'Site' })
  buyer = await create('users', { email: 'buyer@example.com', password: 'a-long-test-password' })
  other = await create('users', { email: 'someone-else@example.com', password: 'a-long-test-password' })
}, 180_000)

afterAll(async () => {
  await payload?.destroy()
  await mongo?.stop()
})

async function setup(label: string) {
  const lab = await create('suppliers', { tenant: site.id, name: `Supplier ${label}` })
  const box = await create('supply-items', { tenant: site.id, name: `Box ${label}`, unit: 'each', openingStock: 0 })
  const reagent = await create('supply-items', { tenant: site.id, name: `Reagent ${label}`, unit: 'ml', openingStock: 0, trackLots: true })
  const boxItem = await create('supplier-items', { tenant: site.id, supplier: lab.id, kittingItem: box.id, sku: `B-${label}`, name: 'Boxes, made up', packSize: 10 })
  const reagentItem = await create('supplier-items', { tenant: site.id, supplier: lab.id, kittingItem: reagent.id, sku: `R-${label}`, name: 'Reagent, made up', packSize: 50 })
  const place = async (lines: Doc[]) => {
    const po = await create('purchase-orders', { tenant: site.id, supplier: lab.id, lines })
    await update('purchase-orders', po.id, { status: 'approved' })
    return update('purchase-orders', po.id, { status: 'ordered' })
  }
  return { lab, box, reagent, boxItem, reagentItem, place }
}

describe('receiving without transactions', () => {
  it('runs without transactions here', async () => {
    expect(await payload.db.beginTransaction()).toBeNull()
  })

  it('writes no stock when any line of a receipt is refused, whatever its place in the list', async () => {
    const { box, reagent, boxItem, reagentItem, place } = await setup('refused')
    const po = await place([{ item: boxItem.id, packs: 2 }, { item: reagentItem.id, packs: 1 }])
    await expect(receiveOrder(payload, po.id, [{ line: 0, packs: 1 }, { line: 1, packs: 1 }])).rejects.toMatchObject({ code: 'lotRequired' })
    await expect(receiveOrder(payload, po.id, [{ line: 0, packs: 1 }, { line: 0, packs: 5 }])).rejects.toMatchObject({ code: 'tooMany' })
    await expect(receiveOrder(payload, po.id, [{ line: 0, packs: 1 }, { line: 7, packs: 1 }])).rejects.toMatchObject({ code: 'line' })
    expect([await received(box.id), await received(reagent.id)]).toEqual([0, 0])
    expect((await get('supply-items', box.id)).onHand).toBe(0)
    expect((await get('purchase-orders', po.id)).lines.map((l: Doc) => l.receivedPacks)).toEqual([0, 0])
    // The same receipt, done right, still goes through.
    const ok = await receiveOrder(payload, po.id, [{ line: 0, packs: 2 }, { line: 1, packs: 1, lotNumber: 'LOT-1', expiresOn: '2099-01-01T00:00:00.000Z' }])
    expect(ok.status).toBe('received')
    expect((await get('supply-items', box.id)).onHand).toBe(20)
  })

  it('adds stock once when the same order is received twice at the same moment', async () => {
    const { box, boxItem, place } = await setup('twice')
    const po = await place([{ item: boxItem.id, packs: 3 }])
    const results = await Promise.allSettled([receiveInFull(payload, po.id), receiveInFull(payload, po.id), receiveOrder(payload, po.id, [{ line: 0, packs: 3 }])])
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1)
    for (const r of results) if (r.status === 'rejected') expect(['busy', 'tooMany', 'status', 'nothingLeft']).toContain((r.reason as { code?: string }).code)
    expect(await received(box.id)).toBe(1)
    expect((await get('supply-items', box.id)).onHand).toBe(30)
    expect((await get('purchase-orders', po.id)).lines.map((l: Doc) => l.receivedPacks)).toEqual([3])
  })

  it('still takes a second receipt of the rest once the first is saved', async () => {
    const { box, boxItem, place } = await setup('later')
    const po = await place([{ item: boxItem.id, packs: 3 }])
    expect((await receiveOrder(payload, po.id, [{ line: 0, packs: 1 }])).status).toBe('partly-received')
    expect((await receiveInFull(payload, po.id)).status).toBe('received')
    expect((await get('supply-items', box.id)).onHand).toBe(30)
    expect(await received(box.id)).toBe(2)
  })
})

describe('when the stock system refuses a line, without transactions', () => {
  it('leaves the order counting only what was added, so the rest can be received again', async () => {
    const { box, reagent, boxItem, reagentItem, place } = await setup('stock-refuses')
    const po = await place([{ item: boxItem.id, packs: 2 }, { item: reagentItem.id, packs: 1 }])
    const lot = { lotNumber: 'LOT-2', expiresOn: '2099-01-01T00:00:00.000Z' }
    const stamp = async () => (await get('purchase-orders', po.id)).updatedAt
    const placedAt = await stamp()
    refused.add(String(box.id))
    try {
      // Refused on the first line: nothing is counted and no stock is added.
      await expect(receiveOrder(payload, po.id, [{ line: 0, packs: 2 }, { line: 1, packs: 1, ...lot }])).rejects.toThrow(/Refused/)
      expect((await get('purchase-orders', po.id)).lines.map((l: Doc) => l.receivedPacks)).toEqual([0, 0])
      expect([await received(box.id), await received(reagent.id)]).toEqual([0, 0])
      expect(await stamp()).toBe(placedAt)
      // Refused on the second line: the first line's stock stays, and the order counts just that.
      await expect(receiveOrder(payload, po.id, [{ line: 1, packs: 1, ...lot }, { line: 0, packs: 2 }])).rejects.toThrow(/Refused/)
      expect((await get('purchase-orders', po.id)).lines.map((l: Doc) => l.receivedPacks)).toEqual([0, 1])
      expect([await received(box.id), await received(reagent.id)]).toEqual([0, 1])
    } finally {
      refused.delete(String(box.id))
    }
    // Once allowed, the rest goes through, and stock matches the order.
    expect((await receiveOrder(payload, po.id, [{ line: 0, packs: 2 }])).status).toBe('received')
    expect((await get('supply-items', box.id)).onHand).toBe(20)
    expect((await get('supply-items', reagent.id)).onHand).toBe(50)
  })

  it('leaves a refused receipt’s order untouched, updatedAt included', async () => {
    const { boxItem, place } = await setup('untouched')
    const po = await place([{ item: boxItem.id, packs: 1 }])
    await expect(receiveOrder(payload, po.id, [{ line: 0, packs: 2 }])).rejects.toMatchObject({ code: 'tooMany' })
    expect((await get('purchase-orders', po.id)).updatedAt).toBe(po.updatedAt)
  })
})

describe('fields only Restock sets', () => {
  it('ignores a received count sent with a draft, on create and on update', async () => {
    const { box, boxItem, lab } = await setup('counts')
    const po = await create('purchase-orders', { tenant: site.id, supplier: lab.id, lines: [{ item: boxItem.id, packs: 2, receivedPacks: -5 }] }, as(buyer))
    expect(po.lines.map((l: Doc) => l.receivedPacks)).toEqual([0])
    const lines = po.lines.map((l: Doc) => ({ ...l, receivedPacks: -50 }))
    const edited = await update('purchase-orders', po.id, { lines: [...lines, { item: boxItem.id, packs: 1, receivedPacks: 4 }] }, as(buyer))
    expect(edited.lines.map((l: Doc) => l.receivedPacks)).toEqual([0, 0])
    // Server code without a user is held to the same rule.
    const again = await update('purchase-orders', po.id, { lines: edited.lines.map((l: Doc) => ({ ...l, receivedPacks: 9 })) })
    expect(again.lines.map((l: Doc) => l.receivedPacks)).toEqual([0, 0])
    await update('purchase-orders', po.id, { status: 'approved' }, as(buyer))
    await update('purchase-orders', po.id, { status: 'ordered' }, as(buyer))
    await expect(receiveOrder(payload, po.id, [{ line: 0, packs: 3 }])).rejects.toMatchObject({ code: 'tooMany' })
    expect(await received(box.id)).toBe(0)
  })

  it('keeps who placed an order and when, as recorded when it was placed', async () => {
    const { boxItem, lab } = await setup('placed')
    const forged = { orderedBy: other.id, orderedAt: '2001-01-01T00:00:00.000Z' }
    const po = await create('purchase-orders', { tenant: site.id, supplier: lab.id, lines: [{ item: boxItem.id, packs: 1 }], ...forged }, as(buyer))
    expect([po.orderedBy ?? null, po.orderedAt ?? null]).toEqual([null, null])
    await update('purchase-orders', po.id, { ...forged }, as(buyer))
    expect((await get('purchase-orders', po.id)).orderedAt ?? null).toBeNull()
    await update('purchase-orders', po.id, { status: 'approved', ...forged }, as(buyer))
    const ordered = await update('purchase-orders', po.id, { status: 'ordered', ...forged }, as(buyer))
    expect(String(ordered.orderedBy)).toBe(String(buyer.id))
    expect(ordered.orderedAt).not.toBe(forged.orderedAt)
    const after = await update('purchase-orders', po.id, { orderReference: 'EX-1', ...forged }, as(buyer))
    expect([String(after.orderedBy), after.orderedAt]).toEqual([String(buyer.id), ordered.orderedAt])
    expect(after.orderReference).toBe('EX-1')
  })
})
