import { kittingPlugin } from '@extantape/payload-plugin-kitting'
import { mongooseAdapter } from '@payloadcms/db-mongodb'
import { MongoMemoryServer } from 'mongodb-memory-server'
import { buildConfig, getPayload, type CollectionConfig, type Field, type Payload } from 'payload'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { receiveInFull, receiveOrder, restockPlugin } from '../src/index.js'

// A host that localizes a field on order lines. Made-up sites and supplies only.
type Doc = Record<string, any> // eslint-disable-line @typescript-eslint/no-explicit-any

let payload: Payload
let mongo: MongoMemoryServer
const tenantField: Field = { name: 'tenant', type: 'relationship', relationTo: 'tenants', required: true }
const withTenant = (c: CollectionConfig): CollectionConfig => ({ ...c, fields: [tenantField, ...c.fields] })
const localizeNote = (f: Field): Field =>
  'name' in f && f.name === 'lines' && f.type === 'array' ? { ...f, fields: f.fields.map((x) => ('name' in x && x.name === 'note' ? ({ ...x, localized: true } as Field) : x)) } : f
const orders = (c: CollectionConfig): CollectionConfig => ({ ...withTenant(c), fields: withTenant(c).fields.map(localizeNote) })
const create = (collection: string, data: Doc, extra: Doc = {}) => payload.create({ collection: collection as never, data: data as never, depth: 0, ...extra }) as Promise<Doc>
const update = (collection: string, id: unknown, data: Doc) => payload.update({ collection: collection as never, id: id as string, data: data as never, depth: 0 }) as Promise<Doc>
const get = (collection: string, id: unknown, extra: Doc = {}) => payload.findByID({ collection: collection as never, id: id as string, depth: 0, ...extra }) as Promise<Doc>

beforeAll(async () => {
  mongo = await MongoMemoryServer.create()
  payload = await getPayload({
    config: await buildConfig({
      secret: 'test-secret-not-for-production',
      telemetry: false,
      typescript: { autoGenerate: false },
      localization: { locales: ['en', 'es'], defaultLocale: 'en' },
      db: mongooseAdapter({ url: mongo.getUri('restock-localized'), ensureIndexes: true }),
      collections: [{ slug: 'tenants', fields: [{ name: 'name', type: 'text' }] }, { slug: 'users', auth: true, fields: [] }],
      admin: { user: 'users' },
      plugins: [
        kittingPlugin({
          scopeField: 'tenant',
          overrides: { items: withTenant, suppliers: withTenant, movements: withTenant, recipes: withTenant, lots: withTenant, units: withTenant, requests: withTenant, boxes: withTenant, postage: withTenant, settings: withTenant },
        }),
        restockPlugin({ overrides: { items: withTenant, orders, settings: withTenant } }),
      ],
    }),
  })
}, 180_000)

afterAll(async () => {
  await payload?.destroy()
  await mongo?.stop()
})

describe('receiving with a localized line field', () => {
  it('receives, and keeps each locale’s line note', async () => {
    const site = await create('tenants', { name: 'Site' })
    const lab = await create('suppliers', { tenant: site.id, name: 'Localized supplier' })
    const box = await create('supply-items', { tenant: site.id, name: 'Box', unit: 'each', openingStock: 0 })
    const boxItem = await create('supplier-items', { tenant: site.id, supplier: lab.id, kittingItem: box.id, sku: 'B-L', name: 'Boxes, made up', packSize: 10 })
    const po = await create('purchase-orders', { tenant: site.id, supplier: lab.id, lines: [{ item: boxItem.id, packs: 3, note: 'Leave at the door' }] })
    await payload.update({ collection: 'purchase-orders' as never, id: po.id, locale: 'es', data: { lines: [{ id: po.lines[0].id, item: boxItem.id, packs: 3, note: 'Dejar en la puerta' }] } as never })
    await update('purchase-orders', po.id, { status: 'approved' })
    await update('purchase-orders', po.id, { status: 'ordered' })
    expect((await receiveOrder(payload, po.id, [{ line: 0, packs: 1 }])).status).toBe('partly-received')
    expect((await receiveInFull(payload, po.id)).status).toBe('received')
    expect((await get('supply-items', box.id)).onHand).toBe(30)
    expect((await get('purchase-orders', po.id, { locale: 'en' })).lines[0].note).toBe('Leave at the door')
    expect((await get('purchase-orders', po.id, { locale: 'es' })).lines[0].note).toBe('Dejar en la puerta')
  })
})
