import { mongooseAdapter } from '@payloadcms/db-mongodb'
import { MongoMemoryReplSet } from 'mongodb-memory-server'
import { REST_PATCH } from '@payloadcms/next/routes'
import { baseIDField, buildConfig, getPayload, type Access, type CollectionConfig, type Field, type Payload, type PayloadRequest, type SanitizedConfig } from 'payload'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { awaitingConfirmation, draftOrders, orderOutputs, restockPlugin } from '../src/index.js'
import { docToCheck, matchesDoc, trueOrWhere, type DocCheck, type DocField } from '../src/access.js'
import { docFields, queryWritesRefused, valuesMayChange } from '../src/collections.js'
import { allows, TRUSTED } from '../src/util.js'

// Made-up suppliers, items, sites and people throughout. No real account numbers or prices.
type Doc = Record<string, any> // eslint-disable-line @typescript-eslint/no-explicit-any

let payload: Payload
let built: SanitizedConfig
let hostNeeds: { supplierItem: unknown; packs: number; why?: string }[] = []
let mongo: MongoMemoryReplSet
const ids = (v: unknown) => ((v as unknown[]) ?? []).map((t) => (t && typeof t === 'object' ? String((t as Doc).id) : String(t)))
/** Staff manage their sites, buyers may also approve, viewers only read. */
const siteAccess =
  (roles: string[]): Access =>
  ({ req }) => {
    const u = req.user as Doc | null
    if (!u) return false
    if (u.role === 'admin') return true
    if (!roles.includes(u.role)) return false
    return { tenant: { in: ids(u.tenants) } }
  }
const tenantField: Field = { name: 'tenant', type: 'relationship', relationTo: 'tenants', required: true }
const withTenant = (c: CollectionConfig): CollectionConfig => ({ ...c, fields: [tenantField, ...c.fields] })

let siteA: Doc, siteB: Doc
let staffA: Doc, buyerA: Doc, viewerA: Doc, staffB: Doc
const as = (u: Doc) => ({ user: { ...u, collection: 'users' }, overrideAccess: false })
const create = (collection: string, data: Doc, extra: Doc = {}) => payload.create({ collection: collection as never, data: data as never, depth: 0, ...extra }) as Promise<Doc>
const update = (collection: string, id: unknown, data: Doc, extra: Doc = {}) => payload.update({ collection: collection as never, id: id as string, data: data as never, depth: 0, ...extra }) as Promise<Doc>
const get = (collection: string, id: unknown) => payload.findByID({ collection: collection as never, id: id as string, depth: 0 }) as Promise<Doc>

beforeAll(async () => {
  mongo = await MongoMemoryReplSet.create({ replSet: { count: 1, storageEngine: 'wiredTiger' } })
  payload = await getPayload({
    config: (built = await buildConfig({
      secret: 'test-secret-not-for-production',
      telemetry: false,
      typescript: { autoGenerate: false },
      db: mongooseAdapter({ url: mongo.getUri('restock'), ensureIndexes: true }),
      collections: [
        { slug: 'tenants', fields: [{ name: 'name', type: 'text' }] },
        { slug: 'users', auth: true, fields: [{ name: 'role', type: 'text' }, { name: 'tenants', type: 'relationship', relationTo: 'tenants', hasMany: true }] },
        // A second sign-in collection, for people who aren't Restock's users.
        { slug: 'members', auth: true, fields: [{ name: 'role', type: 'text' }, { name: 'tenants', type: 'relationship', relationTo: 'tenants', hasMany: true }] },
      ],
      admin: { user: 'users' },
      plugins: [
        restockPlugin({
          scopeField: 'tenant',
          access: { manage: siteAccess(['staff', 'buyer']), approve: siteAccess(['buyer']), read: siteAccess(['staff', 'buyer', 'viewer']) },
          overrides: { suppliers: withTenant, items: withTenant, orders: withTenant, settings: withTenant },
          needs: async ({ scope }) => (String(scope) === String(siteA?.id) ? (hostNeeds as never) : []),
        }),
      ],
    })),
  })
  siteA = await create('tenants', { name: 'Site A' })
  siteB = await create('tenants', { name: 'Site B' })
  const user = (email: string, role: string, tenants: Doc[]) => create('users', { email, password: 'a-long-test-password', role, tenants: tenants.map((t) => t.id) })
  staffA = await user('staff-a@example.com', 'staff', [siteA])
  buyerA = await user('buyer-a@example.com', 'buyer', [siteA])
  viewerA = await user('viewer-a@example.com', 'viewer', [siteA])
  staffB = await user('staff-b@example.com', 'staff', [siteB])
}, 180_000)

afterAll(async () => {
  await payload?.destroy()
  await mongo?.stop()
})

async function supplierWithItems(site: Doc) {
  const supplier = await create('suppliers', { tenant: site.id, name: 'Example Packaging Co', orderMethod: 'quick-order', orderUrl: 'https://supplies.example.com/quick-order' })
  const mailer = await create('supplier-items', { tenant: site.id, supplier: supplier.id, sku: 'S-0001', name: 'Poly mailer, made up', packName: 'pack of 100', packSize: 100, minimumPacks: 2, price: 12.5 })
  const label = await create('supplier-items', { tenant: site.id, supplier: supplier.id, sku: 'S-0002', name: 'Label roll, made up', packName: 'roll', packSize: 500 })
  return { supplier, mailer, label }
}

describe('purchase orders', () => {
  it('numbers orders per site, snapshots prices and totals, and keeps a history', async () => {
    const { supplier, mailer, label } = await supplierWithItems(siteA)
    const po = await create('purchase-orders', { tenant: siteA.id, supplier: supplier.id, lines: [{ item: mailer.id, packs: 3 }, { item: label.id, packs: 1 }] }, as(staffA))
    expect(po).toMatchObject({ status: 'draft', estimatedTotal: 37.5, totalComplete: false })
    expect(po.number).toMatch(/^PO-\d{4}$/)
    expect(po.lines[0].unitPrice).toBe(12.5)
    expect(po.history.map((h: Doc) => [h.from, h.to, String(h.by)])).toEqual([['new', 'draft', String(staffA.id)]])
    const next = await create('purchase-orders', { tenant: siteA.id, supplier: supplier.id }, as(staffA))
    expect(Number(next.number.slice(3))).toBe(Number(po.number.slice(3)) + 1)
    // Another site starts its own numbering.
    const b = await supplierWithItems(siteB)
    expect((await create('purchase-orders', { tenant: siteB.id, supplier: b.supplier.id }, as(staffB))).number).toBe('PO-0001')
  })

  it('moves draft → approved → ordered by hand, refuses the rest, and freezes lines after the draft', async () => {
    const { supplier, mailer } = await supplierWithItems(siteA)
    const po = await create('purchase-orders', { tenant: siteA.id, supplier: supplier.id, lines: [{ item: mailer.id, packs: 2 }] }, as(staffA))
    await expect(create('purchase-orders', { tenant: siteA.id, supplier: supplier.id, status: 'ordered' }, as(staffA))).rejects.toThrow(/starts as a draft/)
    // Staff may draft but not approve; a buyer may approve.
    await expect(update('purchase-orders', po.id, { status: 'approved' }, as(staffA))).rejects.toThrow(/can’t approve/)
    await expect(update('purchase-orders', po.id, { status: 'received' }, as(buyerA))).rejects.toThrow(/by hand/)
    const approved = await update('purchase-orders', po.id, { status: 'approved', statusNote: 'checked' }, as(buyerA))
    expect(approved.status).toBe('approved')
    const frozen = await update('purchase-orders', po.id, { lines: [{ item: mailer.id, packs: 99 }] }, as(buyerA))
    expect(frozen.lines[0].packs).toBe(2)
    const ordered = await update('purchase-orders', po.id, { status: 'ordered', orderReference: 'EX-123' }, as(buyerA))
    expect(ordered).toMatchObject({ status: 'ordered', orderReference: 'EX-123' })
    expect(String(ordered.orderedBy)).toBe(String(buyerA.id))
    expect(ordered.history.map((h: Doc) => h.to)).toEqual(['draft', 'approved', 'ordered'])
    expect(ordered.history[1].note).toBe('checked')
    // Not deletable once it's more than a draft; cancelling keeps the history.
    await expect(payload.delete({ collection: 'purchase-orders' as never, id: po.id, ...as(buyerA) })).rejects.toThrow(/Only drafts/)
    expect((await update('purchase-orders', po.id, { status: 'cancelled', statusNote: 'supplier out of stock' }, as(staffA))).status).toBe('cancelled')
    await expect(update('purchase-orders', po.id, { status: 'draft' }, as(buyerA))).rejects.toThrow(/by hand/)
  })

  it('refuses lines from another supplier or site, and packs that aren’t whole', async () => {
    const { supplier, mailer } = await supplierWithItems(siteA)
    const other = await supplierWithItems(siteA)
    const b = await supplierWithItems(siteB)
    const make = (lines: Doc[]) => create('purchase-orders', { tenant: siteA.id, supplier: supplier.id, lines }, as(staffA))
    await expect(make([{ item: other.mailer.id, packs: 1 }])).rejects.toThrow(/isn’t available from this supplier here/)
    await expect(make([{ item: b.mailer.id, packs: 1 }])).rejects.toThrow(/isn’t available from this supplier here/)
    await expect(make([{ item: mailer.id, packs: 1.5 }])).rejects.toThrow(/whole number/)
    await expect(create('purchase-orders', { tenant: siteA.id, supplier: b.supplier.id }, as(staffA))).rejects.toThrow(/isn’t available here/)
    await expect(create('supplier-items', { tenant: siteA.id, supplier: b.supplier.id, sku: 'X', name: 'x' }, as(staffA))).rejects.toThrow(/isn’t available here/)
  })

  it('gives one answer for a line or link that is missing, on another site or from another supplier, naming nothing from it', async () => {
    const { supplier, label } = await supplierWithItems(siteA)
    const other = await supplierWithItems(siteA)
    const b = await supplierWithItems(siteB)
    const absent = 'f'.repeat(24)
    // An item of this very supplier that sits on another site, as older or imported data might.
    await payload.db.updateOne({ collection: 'supplier-items', id: label.id, data: { tenant: siteB.id } })
    const why = (p: Promise<unknown>) => p.then(
      () => 'allowed',
      (e: Error & { status?: number }) => `${e.status} ${e.message}`,
    )
    const make = (item: unknown) => why(create('purchase-orders', { tenant: siteA.id, supplier: supplier.id, lines: [{ item, packs: 1 }] }, as(staffA)))
    const lines = [await make(other.mailer.id), await make(b.mailer.id), await make(label.id), await make(absent)]
    const links = [
      await why(create('purchase-orders', { tenant: siteA.id, supplier: b.supplier.id }, as(staffA))),
      await why(create('purchase-orders', { tenant: siteA.id, supplier: absent }, as(staffA))),
    ]
    const itemLinks = [
      await why(create('supplier-items', { tenant: siteA.id, supplier: b.supplier.id, sku: 'X', name: 'x' }, as(staffA))),
      await why(create('supplier-items', { tenant: siteA.id, supplier: absent, sku: 'X', name: 'x' }, as(staffA))),
    ]
    for (const answers of [lines, links, itemLinks]) {
      expect(new Set(answers).size, answers.join(' | ')).toBe(1)
      expect(answers[0]).not.toBe('allowed')
      // The same SKUs and supplier name exist on both sites, so naming either would tell the sites apart.
      expect(answers[0]).not.toMatch(/S-000|Example Packaging|tenant/)
    }
    expect(lines[0]).toMatch(/^400 /)
    expect(links[0]).toBe(itemLinks[0])
  })

  it('keeps each site’s suppliers and orders to itself, and lets viewers only read', async () => {
    const { supplier } = await supplierWithItems(siteA)
    const po = await create('purchase-orders', { tenant: siteA.id, supplier: supplier.id }, as(staffA))
    for (const collection of ['suppliers', 'supplier-items', 'purchase-orders']) {
      const mine = (await payload.find({ collection: collection as never, ...as(staffA), pagination: false, depth: 0 })).docs as Doc[]
      expect(mine.every((d) => String(d.tenant) === String(siteA.id))).toBe(true)
      expect((await payload.find({ collection: collection as never, ...as(viewerA), pagination: false, depth: 0 })).docs.length).toBe(mine.length)
      expect(((await payload.find({ collection: collection as never, ...as(staffB), pagination: false, depth: 0 })).docs as Doc[]).every((d) => String(d.tenant) === String(siteB.id))).toBe(true)
      await expect(payload.find({ collection: collection as never, overrideAccess: false })).rejects.toThrow()
    }
    await expect(update('purchase-orders', po.id, { notes: 'x' }, as(viewerA))).rejects.toThrow()
    await expect(update('purchase-orders', po.id, { notes: 'x' }, as(staffB))).rejects.toThrow()
    await expect(create('suppliers', { tenant: siteA.id, name: 'Viewer’s supplier' }, as(viewerA))).rejects.toThrow()
  })
})

describe('drafting without Kitting', () => {
  it('drafts from the host’s own needs, at least the minimum, one draft per supplier', async () => {
    const { supplier, mailer, label } = await supplierWithItems(siteA)
    hostNeeds = [
      { supplierItem: mailer.id, packs: 1, why: 'shop says low' }, // minimum is 2
      { supplierItem: label.id, packs: 3 },
    ]
    const r = await draftOrders(payload, { scope: siteA.id })
    const mine = r.created.filter((c) => String(c.supplier) === String(supplier.id))
    expect(mine).toHaveLength(1)
    const po = await get('purchase-orders', mine[0]!.id)
    expect((po.lines as Doc[]).map((l) => [String(l.item), l.packs, l.why])).toEqual([
      [String(mailer.id), 2, 'shop says low'],
      [String(label.id), 3, 'from your app'],
    ])
    await expect(draftOrders(payload, {})).rejects.toThrow(/say which tenant/)
    hostNeeds = []
  })
})

describe('drafting over HTTP', () => {
  it('drafts only for people who manage that site', async () => {
    await supplierWithItems(siteA)
    const endpoint = payload.config.endpoints.find((e) => e.path === '/restock/draft')!
    const call = (user: Doc | null, scope: unknown) => endpoint.handler({ payload, user: user && { ...user, collection: 'users' }, json: async () => ({ scope }) } as never) as Promise<Response>
    expect((await call(null, siteA.id)).status).toBe(401)
    expect((await call(viewerA, siteA.id)).status).toBe(403)
    expect((await call(staffB, siteA.id)).status).toBe(403)
    expect((await call(staffA, undefined)).status).toBe(400)
    expect((await call(staffA, siteA.id)).status).toBe(200)
  })

  it('refuses another site unless manage answers exactly true or a query matching that site, and never 500s', async () => {
    await supplierWithItems(siteA)
    await supplierWithItems(siteB)
    const endpoint = payload.config.endpoints.find((e) => e.path === '/restock/draft')!
    const call = (scope: unknown) => endpoint.handler({ payload, user: { ...staffA, collection: 'users' }, json: async () => ({ scope }) } as never) as Promise<Response>
    const o = payload.config.custom!.restock as { manage: unknown }
    const manage = o.manage
    const NOT_TRUE: [string, () => unknown][] = [
      ['1', () => 1],
      ["'yes'", () => 'yes'],
      ['an empty object', () => ({})],
      ['a malformed query', () => ({ tenant: false })],
      ['an unrunnable query', () => ({ notAField: { equals: 1 } })],
      ['a thrown error', () => {
        throw new Error('roles store down')
      }],
      ['a rejected promise', async () => {
        throw new Error('roles store down')
      }],
    ]
    try {
      for (const [what, answer] of NOT_TRUE) {
        o.manage = answer
        expect((await call(siteB.id)).status, what).toBe(403)
      }
      o.manage = () => ({ tenant: { equals: siteA.id } })
      expect((await call(siteB.id)).status, 'a query for site A, drafting for B').toBe(403)
      expect((await call(siteA.id)).status, 'a query for site A, drafting for A').toBe(200)
      o.manage = () => true
      expect((await call(siteB.id)).status).toBe(200)
    } finally {
      o.manage = manage
    }
  })
})

describe('ways to place an order', () => {
  it('gives quick-order lines, an email draft and product links', async () => {
    const supplier = await create('suppliers', {
      tenant: siteA.id,
      name: 'Example Packaging Co',
      email: 'orders@example.com',
      orderMethod: 'quick-order',
      orderUrl: 'https://supplies.example.com/quick-order',
      quickOrderMaxLines: 1,
      orderNotes: 'Account EX-0000 (made up).',
    })
    const a = await create('supplier-items', { tenant: siteA.id, supplier: supplier.id, sku: 'H-101', name: 'Box, "small", made up', packName: 'bundle of 25', packSize: 25, price: 20, productUrl: 'https://supplies.example.com/H-101' })
    const b = await create('supplier-items', { tenant: siteA.id, supplier: supplier.id, sku: '=CMD()', name: 'Tape, made up', packSize: 1, productUrl: 'javascript:alert(1)' })
    const po = await create('purchase-orders', { tenant: siteA.id, supplier: supplier.id, lines: [{ item: a.id, packs: 3 }, { item: b.id, packs: 2 }] }, as(staffA))
    const out = await orderOutputs(payload, po.id)
    expect(out.quickOrder).toBe('H-101, 3\n=CMD(), 2')
    expect(out.quickOrderWarning).toMatch(/takes 1 lines at a time; this order has 2/)
    expect(out.email.to).toBe('orders@example.com')
    expect(out.email.body).toContain('- 3 × H-101 Box, "small", made up (bundle of 25) at $20.00')
    expect(out.email.body).toContain('Estimated total: $60.00 (some prices to confirm)')
    expect(out.email.body).toContain('Account EX-0000 (made up).')
    expect(out.email.mailto).toMatch(/^mailto:orders%40example\.com\?subject=Purchase%20order%20PO-/)
    expect(out.lines.map((l) => l.url)).toEqual(['https://supplies.example.com/H-101', null])
    // With a space separator and no limit.
    await update('suppliers', supplier.id, { quickOrderSeparator: 'space', quickOrderMaxLines: null })
    const spaced = await orderOutputs(payload, po.id)
    expect([spaced.quickOrder.split('\n')[0], spaced.quickOrderWarning]).toEqual(['H-101 3', null])
  })
})

describe('receiving without Kitting', () => {
  it('records what arrived, for people who manage that site only', async () => {
    const { supplier, mailer } = await supplierWithItems(siteA)
    const po = await create('purchase-orders', { tenant: siteA.id, supplier: supplier.id, lines: [{ item: mailer.id, packs: 2 }] }, as(staffA))
    await update('purchase-orders', po.id, { status: 'approved' }, as(buyerA))
    await update('purchase-orders', po.id, { status: 'ordered' }, as(buyerA))
    const endpoint = payload.config.endpoints.find((e) => e.path === '/restock/receive')!
    const call = (user: Doc | null, body: Doc) => endpoint.handler({ payload, user: user && { ...user, collection: 'users' }, json: async () => body } as never) as Promise<Response>
    expect((await call(null, { order: po.id, lines: [{ line: 0, packs: 1 }] })).status).toBe(401)
    expect((await call(viewerA, { order: po.id, lines: [{ line: 0, packs: 1 }] })).status).toBe(403)
    expect((await call(staffB, { order: po.id, lines: [{ line: 0, packs: 1 }] })).status).toBe(403)
    expect((await call(staffA, { order: po.id, lines: [{ line: 0, packs: 0.5 }] })).status).toBe(400)
    const ok = await call(staffA, { order: po.id, lines: [{ line: 0, packs: 2 }], note: 'all fine' })
    expect([ok.status, (await ok.json()).status]).toEqual([200, 'received'])
    const order = await get('purchase-orders', po.id)
    expect(order.history.at(-1)).toMatchObject({ to: 'received', note: 'Received 2 × S-0001. all fine' })
    expect(String(order.history.at(-1).by)).toBe(String(staffA.id))
  })
})

describe('the Console’s cart API', () => {
  it('lists approved orders and records the cart, for people who may place orders, and changes nothing else', async () => {
    const { supplier, mailer } = await supplierWithItems(siteA)
    const approved = await create('purchase-orders', { tenant: siteA.id, supplier: supplier.id, lines: [{ item: mailer.id, packs: 2 }] }, as(staffA))
    await update('purchase-orders', approved.id, { status: 'approved' }, as(buyerA))
    const draft = await create('purchase-orders', { tenant: siteA.id, supplier: supplier.id, lines: [{ item: mailer.id, packs: 5 }] }, as(staffA))
    const list = payload.config.endpoints.find((e) => e.path === '/restock/cart/orders')!
    const cart = payload.config.endpoints.find((e) => e.path === '/restock/cart')!
    const get_ = (user: Doc | null, scope: unknown) =>
      list.handler({ payload, user: user && { ...user, collection: 'users' }, searchParams: new URLSearchParams(scope ? { scope: String(scope) } : {}) } as never) as Promise<Response>
    const post = (user: Doc | null, body: Doc) => cart.handler({ payload, user: user && { ...user, collection: 'users' }, json: async () => body } as never) as Promise<Response>

    expect((await get_(null, siteA.id)).status).toBe(401)
    expect((await get_(staffA, siteA.id)).status).toBe(403) // may draft, may not place
    expect((await get_(staffB, siteA.id)).status).toBe(403)
    const ok = await get_(buyerA, siteA.id)
    const orders = (await ok.json()).orders as Doc[]
    expect(orders.map((x) => x.id)).toContain(approved.id)
    expect(orders.map((x) => x.id)).not.toContain(draft.id)
    expect(orders.find((x) => x.id === approved.id)).toMatchObject({ quickOrder: 'S-0001, 2', cartStatus: null })

    expect((await post(staffA, { order: approved.id, status: 'filled' })).status).toBe(403)
    expect((await post(buyerA, { order: approved.id, status: 'failed' })).status).toBe(400) // needs a reason
    expect((await post(buyerA, { order: approved.id, status: 'bought' })).status).toBe(400)
    expect((await post(buyerA, { order: draft.id, status: 'filled' })).status).toBe(400)
    expect((await post(buyerA, { order: approved.id, status: 'filled', note: 'all 2 lines in the cart' })).status).toBe(200)
    const after = await get('purchase-orders', approved.id)
    expect(after).toMatchObject({ status: 'approved', cartStatus: 'filled', cartNote: 'all 2 lines in the cart' })
    expect(after.lines.map((l: Doc) => l.packs)).toEqual([2])
    expect(after.history.at(-1).note).toBe('Cart filled: all 2 lines in the cart')
    // Nobody can set the cart status through an ordinary save.
    await update('purchase-orders', approved.id, { cartStatus: 'failed', cartNote: 'x' }, as(buyerA))
    expect((await get('purchase-orders', approved.id)).cartStatus).toBe('filled')
  })
})

describe('exports: CSV, JSON and PDF', () => {
  it('builds every export from one document, with the site’s own buyer details, for people who may read the order', async () => {
    const supplier = await create('suppliers', { tenant: siteA.id, name: 'Example Packaging Co', email: 'orders@example.com' })
    const item = await create('supplier-items', { tenant: siteA.id, supplier: supplier.id, sku: 'S-0100', name: 'Mailer, “padded”, made up', packName: 'bundle of 25', packSize: 25, price: 18.4 })
    const free = await create('supplier-items', { tenant: siteA.id, supplier: supplier.id, sku: 'S-0101', name: 'Sample, made up', packSize: 1 })
    await create('restock-settings', {
      tenant: siteA.id,
      organizationName: 'Example Organization',
      shipTo: { name: 'Attn: Receiving', line1: '1 Example Way', city: 'Exampleton', region: 'EX', postalCode: '00000', country: 'USA' },
      contactName: 'Pat Example',
      terms: 'Net 30. Deliveries weekdays 9 to 4.',
      paperSize: 'A4',
    }, as(staffA))
    await expect(create('restock-settings', { tenant: siteA.id, organizationName: 'Again' }, as(staffA))).rejects.toThrow(/already exist/)
    const po = await create('purchase-orders', { tenant: siteA.id, supplier: supplier.id, notes: 'Please label boxes with the order number.', lines: [{ item: item.id, packs: 4 }, { item: free.id, packs: 1 }] }, as(staffA))
    await update('purchase-orders', po.id, { status: 'approved' }, as(buyerA))

    const endpoint = payload.config.endpoints.find((e) => e.path === '/restock/order/:id/:format')!
    const call = (user: Doc | null, format: string) => endpoint.handler({ payload, user: user && { ...user, collection: 'users' }, routeParams: { id: po.id, format } } as never) as Promise<Response>
    expect((await call(null, 'pdf')).status).toBe(401)
    expect((await call(staffB, 'pdf')).status).toBe(403)
    expect((await call(staffA, 'xls')).status).toBe(400)

    const json = await (await call(viewerA, 'json')).json()
    expect(json).toMatchObject({
      schema: 'restock.purchase-order',
      version: 1,
      number: po.number,
      status: 'approved',
      buyer: { organization: 'Example Organization', shipTo: ['Attn: Receiving', '1 Example Way', 'Exampleton, EX 00000', 'USA'], billTo: ['Attn: Receiving', '1 Example Way', 'Exampleton, EX 00000', 'USA'] },
      supplier: { name: 'Example Packaging Co', email: 'orders@example.com' },
      totals: { subtotal: 73.6, complete: false },
      approvedBy: 'buyer-a@example.com',
      paperSize: 'A4',
    })
    expect(json.lines[0]).toEqual({ sku: 'S-0100', description: 'Mailer, “padded”, made up', quantity: 4, soldAs: 'bundle of 25', packSize: 25, unitPrice: 18.4, lineTotal: 73.6, receivedQuantity: 0, productUrl: null })

    const csvRes = await call(viewerA, 'csv')
    expect(csvRes.headers.get('content-disposition')).toMatch(/filename="PO-\d{4}-Example-Packaging-Co\.csv"/)
    const csvBytes = new Uint8Array(await csvRes.arrayBuffer())
    expect([...csvBytes.slice(0, 3)]).toEqual([0xef, 0xbb, 0xbf]) // a byte-order mark, so Excel reads it as UTF-8
    const csv = new TextDecoder().decode(csvBytes)
    expect(csv.split('\r\n').slice(0, 3)).toEqual([
      'Supplier item number,Description,Quantity,Sold as,Pack size,Unit price (USD),Line total (USD)',
      'S-0100,"Mailer, “padded”, made up",4,bundle of 25,25,18.4,73.6',
      'S-0101,"Sample, made up",1,each,1,,',
    ])

    const pdfRes = await call(viewerA, 'pdf')
    expect(pdfRes.headers.get('content-type')).toBe('application/pdf')
    const bytes = new Uint8Array(await pdfRes.arrayBuffer())
    const raw = Buffer.from(bytes).toString('latin1')
    expect(raw.startsWith('%PDF-1.7')).toBe(true)
    // Tagged for screen readers: a structure tree, marked content, a language and a title shown in the window.
    for (const marker of ['/StructTreeRoot', '/Marked true', '/Lang (en-US)', '/DisplayDocTitle true', '/Table', '/TH', '/H1']) expect(raw).toContain(marker)
    const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs')
    const pdf = await pdfjs.getDocument({ data: bytes, useSystemFonts: false }).promise
    const page = await pdf.getPage(1)
    expect(Math.round(page.view[2]!)).toBe(595) // A4 width in points
    const text = (await page.getTextContent()).items.map((i) => ('str' in i ? i.str : '')).join(' ')
    for (const expected of ['Example Organization', `Purchase order ${po.number}`, 'Example Packaging Co', 'Attn: Receiving', 'S-0100', '$73.60', 'some prices to be confirmed', 'Approved by buyer-a@example.com', 'Net 30.', 'page 1 of 1'])
      expect(text).toContain(expected)
  })
})

describe('arrivals: access', () => {
  it('shows arrivals and the confirm actions only to people who may receive', async () => {
    const { supplier, mailer } = await supplierWithItems(siteA)
    const po = await create('purchase-orders', { tenant: siteA.id, supplier: supplier.id, lines: [{ item: mailer.id, packs: 2 }] }, as(staffA))
    await update('purchase-orders', po.id, { status: 'approved' }, as(buyerA))
    await update('purchase-orders', po.id, { status: 'ordered' }, as(buyerA))
    await update('purchase-orders', po.id, { shipments: [{ carrier: 'UPS', trackingNumber: 'EX123' }] }, as(staffA))
    const delivered = payload.config.endpoints.find((e) => e.path === '/restock/delivered')!
    const receive = payload.config.endpoints.find((e) => e.path === '/restock/receive')!
    const call = (e: typeof delivered, user: Doc | null, body: Doc) => e.handler({ payload, user: user && { ...user, collection: 'users' }, json: async () => body } as never) as Promise<Response>
    expect((await call(delivered, viewerA, { order: po.id, trackingNumber: 'EX123' })).status).toBe(403)
    expect((await call(delivered, staffB, { order: po.id, trackingNumber: 'EX123' })).status).toBe(403)
    expect(await (await call(delivered, staffA, { order: po.id, trackingNumber: 'EX123' })).json()).toMatchObject({ status: 'delivered' })
    expect((await get('purchase-orders', po.id)).status).toBe('ordered') // still needs a person's yes
    const listFor = async (u: Doc) => (await awaitingConfirmation(payload, { user: { ...u, collection: 'users' } })).map((a) => a.number)
    expect(await listFor(staffA)).toContain(po.number)
    expect(await listFor(viewerA)).not.toContain(po.number)
    expect(await listFor(staffB)).not.toContain(po.number)
    expect((await call(receive, viewerA, { order: po.id, all: true })).status).toBe(403)
    const ok = await call(receive, staffA, { order: po.id, all: true })
    expect([ok.status, (await ok.json()).status]).toEqual([200, 'received'])
    const after = await get('purchase-orders', po.id)
    expect(after.history.at(-1)).toMatchObject({ to: 'received', note: 'Received 2 × S-0001. Received in full' })
    expect(String(after.history.at(-1).by)).toBe(String(staffA.id))
  })

  it('marks by hand only a shipment on the order named, and answers the same for a number found nowhere on it', async () => {
    const placed = async (site: Doc, trackingNumber: string) => {
      const { supplier, mailer } = await supplierWithItems(site)
      const po = await create('purchase-orders', { tenant: site.id, supplier: supplier.id, lines: [{ item: mailer.id, packs: 1 }] })
      await update('purchase-orders', po.id, { status: 'approved' })
      await update('purchase-orders', po.id, { status: 'ordered' })
      return update('purchase-orders', po.id, { shipments: [{ carrier: 'UPS', trackingNumber }] })
    }
    const theirs = await placed(siteA, 'EX-ON-A')
    const sameSite = await placed(siteA, 'EX-ALSO-A')
    const mine = await placed(siteB, 'EX-ON-B')
    const delivered = payload.config.endpoints.find((e) => e.path === '/restock/delivered')!
    const call = async (user: Doc, body: Doc) => {
      const res = (await delivered.handler({ payload, user: { ...user, collection: 'users' }, json: async () => body } as never)) as Response
      return [res.status, await res.json()]
    }
    const unknown = await call(staffB, { order: mine.id, trackingNumber: 'EX-NOWHERE' })
    expect(unknown).toEqual([200, { status: 'not-found' }])
    // A number on another site's order, or on another order of the same site, is treated as unknown and left alone.
    expect(await call(staffB, { order: mine.id, trackingNumber: 'EX-ON-A' })).toEqual(unknown)
    expect(await call(staffA, { order: theirs.id, trackingNumber: 'EX-ALSO-A' })).toEqual(unknown)
    for (const po of [theirs, sameSite]) expect((await get('purchase-orders', po.id)).shipments[0].status).toBe('in-transit')
    expect((await call(staffB, { order: mine.id, trackingNumber: 'EX-ON-B' }))[1]).toMatchObject({ status: 'delivered' })
  })
})

describe('only an exact true, or a query that matches (test audit 2026-11-11)', () => {
  it('refuses a truthy non-true answer, a malformed or unrunnable query, and a throw; applies a query; never 500s', async () => {
    const { supplier, mailer } = await supplierWithItems(siteA)
    const po = await create('purchase-orders', { tenant: siteA.id, supplier: supplier.id, lines: [{ item: mailer.id, packs: 1 }] }, as(staffA))
    const req = { payload, user: { ...staffA, collection: 'users' } } as never
    const NOT_TRUE: [string, () => unknown][] = [
      ['1', () => 1],
      ["'yes'", () => 'yes'],
      ['an empty object', () => ({})],
      ['a malformed query', () => ({ tenant: false })],
      ['an unrunnable query', () => ({ notAField: { equals: 1 } })],
      ['a thrown error', () => {
        throw new Error('roles store down')
      }],
      ['a rejected promise', async () => {
        throw new Error('roles store down')
      }],
    ]
    for (const [what, answer] of NOT_TRUE) expect(await allows(req, answer as never, 'purchase-orders', po.id), what).toBe(false)
    expect(await allows(req, (() => ({ tenant: { equals: siteB.id } })) as never, 'purchase-orders', po.id)).toBe(false)
    expect(await allows(req, (() => ({ tenant: { equals: siteA.id } })) as never, 'purchase-orders', po.id)).toBe(true)
    expect(await allows(req, (() => true) as never, 'purchase-orders', po.id)).toBe(true)

    // Through an endpoint: each refusal is a 403, never a 500.
    const o = payload.config.custom!.restock as { read: unknown }
    const read = o.read
    const exportEndpoint = payload.config.endpoints.find((e) => e.path === '/restock/order/:id/:format')!
    const exportAs = async () => (await exportEndpoint.handler({ payload, user: { ...staffA, collection: 'users' }, routeParams: { id: po.id, format: 'json' } } as never)) as Response
    try {
      for (const [what, answer] of NOT_TRUE) {
        o.read = answer
        expect((await exportAs()).status, what).toBe(403)
      }
      o.read = () => true
      expect((await exportAs()).status).toBe(200)
    } finally {
      o.read = read
    }
  })
})

describe('collection access read strictly, and writes checked against the person’s manage answer', () => {
  const opts = () => payload.config.custom!.restock as { read: unknown; manage: unknown }

  it('refuses reads and writes on a truthy non-true or malformed answer', async () => {
    const { supplier } = await supplierWithItems(siteB)
    const o = opts()
    const { read, manage } = o
    try {
      for (const loose of [() => 1, () => 'yes', () => ({ tenant: false }), () => ({})]) {
        o.read = loose
        o.manage = loose
        await expect(payload.find({ collection: 'purchase-orders' as never, ...as(staffA) }), String(loose)).rejects.toThrow()
        await expect(payload.findByID({ collection: 'suppliers' as never, id: supplier.id, ...as(staffA) })).rejects.toThrow()
        await expect(create('suppliers', { tenant: siteB.id, name: 'Loose answer supplier' }, as(staffA))).rejects.toThrow()
        await expect(update('suppliers', supplier.id, { name: 'Renamed by a loose answer' }, as(staffA))).rejects.toThrow()
      }
    } finally {
      o.read = read
      o.manage = manage
    }
    expect((await get('suppliers', supplier.id)).name).toBe('Example Packaging Co')
    expect((await payload.find({ collection: 'suppliers' as never, where: { name: { equals: 'Loose answer supplier' } }, depth: 0 })).totalDocs).toBe(0)
  })

  it('keeps a query answer’s writes on the person’s own site, on create and update, and saves nothing else', async () => {
    const own = await supplierWithItems(siteA)
    const other = await supplierWithItems(siteB)
    const count = async (collection: string, where: Doc) => (await payload.count({ collection: collection as never, where })).totalDocs

    await expect(create('suppliers', { tenant: siteB.id, name: 'Planted supplier' }, as(staffA))).rejects.toThrow()
    expect(await count('suppliers', { name: { equals: 'Planted supplier' } })).toBe(0)
    await expect(create('supplier-items', { tenant: siteB.id, supplier: other.supplier.id, sku: 'P-1', name: 'Planted item' }, as(staffA))).rejects.toThrow()
    expect(await count('supplier-items', { sku: { equals: 'P-1' } })).toBe(0)
    await expect(create('restock-settings', { tenant: siteB.id, organizationName: 'Planted settings' }, as(staffA))).rejects.toThrow()
    expect(await count('restock-settings', { organizationName: { equals: 'Planted settings' } })).toBe(0)

    // Moving one of their own records to another site is refused and leaves it where it was.
    await expect(update('suppliers', own.supplier.id, { tenant: siteB.id }, as(staffA))).rejects.toThrow()
    expect(String((await get('suppliers', own.supplier.id)).tenant)).toBe(String(siteA.id))

    // Their own site still works.
    const mine = await create('suppliers', { tenant: siteA.id, name: 'Own site supplier' }, as(staffA))
    expect(String(mine.tenant)).toBe(String(siteA.id))
    expect((await update('suppliers', mine.id, { name: 'Own site supplier, renamed' }, as(staffA))).name).toBe('Own site supplier, renamed')
  })

  it('treats a query with a blank, missing or wrongly typed value, or a blank key, as no query', async () => {
    const refused: unknown[] = [
      { tenant: { not_equals: undefined } },
      { tenant: { not_equals: null } },
      { tenant: { equals: '' } },
      { name: { like: ' ' } },
      { name: { contains: '' } },
      { tenant: { equals: Number.NaN } },
      { tenant: { equals: {} } },
      { tenant: { not_in: [] } },
      { tenant: { not_in: [null] } },
      { tenant: { in: [''] } },
      { tenant: { in: [{}] } },
      { tenant: { exists: 'true' } },
      { '': { equals: 'x' } },
      { ' ': { equals: 'x' } },
      { AND: [{ tenant: { equals: 'x' } }] },
      { Or: [{ tenant: { equals: 'x' } }] },
      { AND: { equals: 'x' } },
      { Or: { exists: true } },
      { or: [] },
      { or: [{ tenant: { not_in: [] } }] },
    ]
    for (const where of refused) expect(await trueOrWhere(() => where), JSON.stringify(where) ?? String(where)).toBe(false)
    for (const kept of [{ tenant: { in: [] } }, { tenant: { equals: 'site-a' } }, { tenant: { exists: false } }, { and: [{ tenant: { in: ['site-a', 'site-b'] } }] }])
      expect(await trueOrWhere(() => kept)).toEqual(kept)
  })

  it('matches a query against a document in memory, for the write check', async () => {
    // A stand-in database: IDs a, b, c and x1 are stored; it reads 'A' as a, as a database that normalizes IDs would.
    const stored = new Map<string, string>([['a', 'a'], ['A', 'a'], ['b', 'b'], ['c', 'c'], ['x1', 'x1']])
    const check = (over: Partial<DocCheck> = {}): DocCheck => ({
      fields: new Map<string, DocField>([
        ['id', { kind: 'id', to: 'things', relation: false }],
        ['tenant', { kind: 'id', to: 'tenants', relation: true }],
        ['tenants', { kind: 'id', to: 'tenants', relation: true, hasMany: true }],
        ['name', { kind: 'string' }],
        ['count', { kind: 'number' }],
        ['done', { kind: 'boolean' }],
      ]),
      idType: () => 'text',
      storedID: async (_collection, id) => stored.get(String(id)),
      exactText: true,
      ...over,
    })
    const cases: [string, Doc, Doc, boolean][] = [
      ['equals an ID', { tenant: { equals: 'a' } }, { tenant: 'a' }, true],
      ['equals another ID', { tenant: { equals: 'a' } }, { tenant: 'b' }, false],
      ['the document ID', { id: { equals: 'x1' } }, { id: 'x1' }, true],
      ['in, on a single value', { tenant: { in: ['a', 'b'] } }, { tenant: 'b' }, true],
      ['not_in, on a single value', { tenant: { not_in: ['a'] } }, { tenant: 'b' }, true],
      ['equals an ID the database doesn’t have', { tenant: { equals: 'zz' } }, { tenant: 'b' }, false],
      ['an empty in matches nothing', { tenant: { in: [] } }, { tenant: 'a' }, false],
      ['hasMany: in matches when any element does', { tenants: { in: ['a'] } }, { tenants: ['b', 'a'] }, true],
      ['hasMany: equals matches when any element does', { tenants: { equals: 'a' } }, { tenants: ['b', 'a'] }, true],
      ['hasMany: not_in fails when any element is listed', { tenants: { not_in: ['a'] } }, { tenants: ['b', 'a'] }, false],
      ['hasMany: not_equals fails when any element equals', { tenants: { not_equals: 'a' } }, { tenants: ['b', 'a'] }, false],
      ['hasMany: not_equals passes when none does', { tenants: { not_equals: 'c' } }, { tenants: ['b', 'a'] }, true],
      ['hasMany: an empty list passes not_in', { tenants: { not_in: ['a'] } }, { tenants: [] }, true],
      ['an empty field fails equals', { tenant: { equals: 'a' } }, {}, false],
      ['an empty field fails in', { name: { in: ['n'] } }, { name: null }, false],
      ['an empty field passes not_equals', { tenant: { not_equals: 'a' } }, {}, true],
      ['an empty text field passes not_equals', { name: { not_equals: 'n' } }, { name: null }, true],
      ['an empty relationship passes not_in', { tenant: { not_in: ['a'] } }, { tenant: null }, true],
      ['an empty plain field fails not_in', { name: { not_in: ['n'] } }, {}, false],
      ['an empty field passes exists: false', { tenant: { exists: false } }, {}, true],
      ['a present field fails exists: false', { tenant: { exists: false } }, { tenant: 'a' }, false],
      ['an empty string is neither there nor missing (exists: true)', { name: { exists: true } }, { name: '' }, false],
      ['an empty string is neither there nor missing (exists: false)', { name: { exists: false } }, { name: '' }, false],
      ['zero and false are there', { and: [{ count: { exists: true } }, { done: { exists: true } }] }, { count: 0, done: false }, true],
      ['numbers compare as numbers', { count: { in: [3, 4] } }, { count: 4 }, true],
      ['checkboxes compare as booleans', { done: { not_equals: true } }, { done: false }, true],
      ['text compares exactly', { name: { equals: 'n' } }, { name: 'N' }, false],
      ['and needs every part', { and: [{ tenant: { equals: 'a' } }, { name: { equals: 'n' } }] }, { tenant: 'a', name: 'm' }, false],
      ['or needs one part', { or: [{ tenant: { equals: 'b' } }, { name: { equals: 'n' } }] }, { tenant: 'a', name: 'n' }, true],
      ['several operators on one field all apply', { tenant: { in: ['a', 'b'], not_equals: 'a' } }, { tenant: 'a' }, false],
    ]
    // Each document stands for a stored row with nothing submitted over it.
    const asDoc = (d: Doc) => docToCheck({}, d, check().fields.keys())
    for (const [what, where, doc, expected] of cases) expect(await matchesDoc(where, asDoc(doc), check()), what).toBe(expected)
    const throws: [string, Doc, Doc, Partial<DocCheck>?][] = [
      ['an operator it doesn’t evaluate', { tenant: { like: 'a' } }, { tenant: 'a' }],
      ['a comparison operator', { tenant: { greater_than: 1 } }, { tenant: 'a' }],
      ['a dotted path', { 'tenant.id': { equals: 'a' } }, { tenant: 'a' }],
      ['a field the query can’t use', { site: { equals: 'a' } }, { tenant: 'a' }],
      ['in without a list', { tenant: { in: 'a' } }, { tenant: 'a' }],
      ['equals with a list', { tenant: { equals: ['a'] } }, { tenant: 'a' }],
      ['an operand of another type', { tenant: { equals: { name: 'A' } } }, { tenant: 'a' }],
      ['a number for a text ID', { tenant: { in: [7] } }, { tenant: 'a' }],
      ['a string for a number', { count: { not_equals: '4' } }, { count: 3 }],
      ['a string for a checkbox', { done: { not_equals: 'true' } }, { done: false }],
      ['a stored number held as a string', { count: { not_equals: 4 } }, { count: '3' }],
      ['a populated relationship', { tenant: { equals: 'a' } }, { tenant: { id: 'a', name: 'A' } }],
      ['an ID the database doesn’t have', { tenant: { not_equals: 'b' } }, { tenant: 'zz' }],
      ['an ID spelled other than it’s stored', { tenant: { not_equals: 'b' } }, { tenant: 'A' }],
      ['a negative operand spelled other than it’s stored', { tenant: { not_equals: 'A' } }, { tenant: 'b' }],
      ['the same, in a list', { tenant: { not_in: ['c', 'A'] } }, { tenant: 'b' }],
      ['a negative operand the database doesn’t have', { tenant: { not_equals: 'zz' } }, { tenant: 'b' }],
      ['the same, inside an or that matches anyway', { or: [{ name: { equals: 'n' } }, { tenant: { not_in: ['A'] } }] }, { tenant: 'b', name: 'n' }],
      ['an ID that isn’t known yet', { id: { not_equals: 'x1' } }, {}],
      ['exists on a list', { tenants: { exists: false } }, {}],
      ['a negative text comparison where text may compare loosely', { name: { not_equals: 'n' } }, { name: 'm' }, { exactText: false }],
      ['a database that can’t tell', { tenant: { not_equals: 'b' } }, { tenant: 'a' }, { storedID: async () => Promise.reject(new Error('down')) }],
    ]
    for (const [what, where, doc, over] of throws) await expect(matchesDoc(where, asDoc(doc), check(over)), what).rejects.toThrow()
  })

  it('finds every way a value can change after the write check, and refuses what it doesn’t recognize', () => {
    const hook = () => undefined
    const hooked = { name: 'note', type: 'text', hooks: { beforeChange: [hook] } }
    const plainText = { name: 'note', type: 'text' }
    const configBlocks = [
      { slug: 'clean', fields: [plainText] },
      { slug: 'dirty', fields: [hooked] },
    ]
    const changes: [string, unknown[], unknown[]?][] = [
      ['a top-level field hook', [hooked]],
      ['inside a group', [{ name: 'g', type: 'group', fields: [hooked] }]],
      ['inside a row', [{ type: 'row', fields: [hooked] }]],
      ['inside a collapsible', [{ type: 'collapsible', label: 'c', fields: [hooked] }]],
      ['inside an array', [{ name: 'a', type: 'array', fields: [hooked] }]],
      ['inside an unnamed tab', [{ type: 'tabs', tabs: [{ label: 't', fields: [hooked] }] }]],
      ['on a named tab', [{ type: 'tabs', tabs: [{ name: 't', hooks: { beforeChange: [hook] }, fields: [plainText] }] }]],
      ['inside an inline block', [{ name: 'b', type: 'blocks', blocks: [{ slug: 'inline', fields: [hooked] }] }]],
      ['in a referenced block', [{ name: 'b', type: 'blocks', blocks: [], blockReferences: ['dirty'] }], configBlocks],
      ['in a referenced block given as an object', [{ name: 'b', type: 'blocks', blocks: [], blockReferences: [{ slug: 'x', fields: [hooked] }] }]],
      ['in any config block, once a blocks field exists', [{ name: 'b', type: 'blocks', blocks: [{ slug: 'clean', fields: [plainText] }] }], configBlocks],
      ['a block reference that can’t be found', [{ name: 'b', type: 'blocks', blocks: [], blockReferences: ['missing'] }]],
      ['a rich text editor with beforeChange hooks', [{ name: 'r', type: 'richText', editor: { hooks: { beforeChange: [hook] } } }]],
      ['a rich text editor not yet set up', [{ name: 'r', type: 'richText', editor: async () => ({}) }]],
      ['an unknown field type', [{ name: 'x', type: 'custom' }]],
      ['a field with no type', [{ name: 'x' }]],
      ['hooks that aren’t a list', [{ name: 'x', type: 'text', hooks: { beforeChange: hook } }]],
      ['fields that aren’t a list', [{ name: 'g', type: 'group', fields: {} }]],
      ['config blocks that aren’t a list', [plainText], {} as never],
    ]
    for (const [what, fields, blocks] of changes) expect(valuesMayChange(fields, blocks ?? []), what).toBe(true)
    const steady: [string, unknown[], unknown[]?][] = [
      ['plain fields', [plainText, { name: 'n', type: 'number' }, { type: 'row', fields: [{ name: 'e', type: 'email' }] }]],
      ['Payload’s own row ID hook', [{ name: 'a', type: 'array', fields: [{ name: 'id', type: 'text', hooks: { beforeChange: [baseIDField.hooks!.beforeChange![0]] } }] }]],
      ['a hooked config block nothing can reach', [plainText], configBlocks],
      ['clean blocks', [{ name: 'b', type: 'blocks', blocks: [], blockReferences: ['clean'] }], [configBlocks[0]!]],
      ['a rich text editor with no beforeChange hooks', [{ name: 'r', type: 'richText', editor: { hooks: { beforeChange: [] } } }]],
    ]
    for (const [what, fields, blocks] of steady) expect(valuesMayChange(fields, blocks ?? []), what).toBe(false)
    // Restock's own collections, as configured here, can use query answers.
    for (const slug of ['suppliers', 'supplier-items', 'purchase-orders', 'restock-settings'])
      expect(queryWritesRefused(payload.collections[slug as never]!.config, payload.config.blocks), slug).toBeNull()
  })

  it('checks only the submitted data’s own plain values, and refuses data it can’t read plainly', async () => {
    const names = ['id', 'tenant', 'name', 'constructor', 'toString']
    // Only own data properties count; `undefined` keeps the stored value; `id` comes only from the stored row.
    const doc = docToCheck({ tenant: 'b', name: undefined, id: 'other' }, { id: 'x1', tenant: 'a', name: 'n' }, names)
    expect([...doc]).toEqual([
      ['id', 'x1'],
      ['tenant', 'b'],
      ['name', 'n'],
      ['constructor', undefined],
      ['toString', undefined],
    ])
    expect(docToCheck({}, null, ['id']).get('id')).toBeUndefined()
    class Thing {
      tenant = 'a'
    }
    const getter = Object.defineProperty({}, 'tenant', { get: () => 'a', enumerable: true })
    const refused: [string, unknown][] = [
      ['a __proto__ key, as JSON.parse makes it', JSON.parse('{"__proto__":{"tenant":"a"},"name":"x"}')],
      ['a __proto__ key deep inside', JSON.parse('{"name":"x","shipTo":{"lines":[{"__proto__":{"tenant":"a"}}]}}')],
      ['a constructor key', { name: 'x', group: { constructor: { prototype: { tenant: 'a' } } } }],
      ['a toJSON key', { name: 'x', toJSON: 'a' }],
      ['a toBSON key', { name: 'x', nested: { toBSON: 'a' } }],
      ['values inherited from another object', Object.create({ tenant: 'a' })],
      ['an instance of a class', new Thing()],
      ['a value computed when read', getter],
      ['a Proxy', new Proxy({ tenant: 'a' }, {})],
      ['a Proxy inside', { name: 'x', lines: [new Proxy({}, {})] }],
      ['a function value', { name: 'x', fn: () => 'a' }],
      ['a symbol key', { name: 'x', [Symbol('k')]: 'a' }],
      ['a list', [{ tenant: 'a' }]],
      ['a loop', (() => { const x: Doc = { name: 'x' }; x.self = x; return x })()],
    ]
    for (const [what, data] of refused) expect(() => docToCheck(data, null, names), what).toThrow()
    // Plain values, lists, Dates and objects with no prototype are fine.
    expect(docToCheck(Object.assign(Object.create(null), { tenant: 'a', when: new Date(0), lines: [{ note: 'x' }] }), null, names).get('tenant')).toBe('a')
    // A stored value that isn't plain can't be matched.
    const check: DocCheck = { fields: new Map<string, DocField>([['tenant', { kind: 'id', to: 'tenants', relation: true }]]), idType: () => 'text', storedID: async (_c, id) => id, exactText: true }
    for (const stored of [Object.defineProperty({}, 'tenant', { get: () => 'a' }), { tenant: ['a'] }, { tenant: { id: 'a' } }])
      await expect(matchesDoc({ tenant: { equals: 'a' } }, docToCheck({}, stored, ['tenant']), check)).rejects.toThrow()
    // Even by operators that would match any value that is there.
    const text: DocCheck = { ...check, fields: new Map<string, DocField>([['name', { kind: 'string' }]]) }
    for (const where of [{ name: { exists: true } }, { name: { not_equals: 'z' } }, { name: { not_in: ['z'] } }])
      await expect(matchesDoc(where, docToCheck({}, { name: { text: 'a' } }, ['name']), text), JSON.stringify(where)).rejects.toThrow()
    // A field the document wasn't built with can't be matched either.
    await expect(matchesDoc({ tenant: { equals: 'a' } }, new Map(), check)).rejects.toThrow()
    // A field named like something every JavaScript object carries is never one a query may name.
    const flattenedFields = ['constructor', 'toString', 'hasOwnProperty', '__proto__', 'valueOf', 'note'].map((name) => ({ name, type: 'text' }))
    expect([...docFields({ slug: 'things', flattenedFields } as never).keys()]).toEqual(['id', 'note'])
  })

  it('refuses access-checked writes with no signed-in person, or one from another sign-in collection, and saves nothing', async () => {
    const o = opts()
    const { manage } = o
    const member = await create('members', { email: 'member-a@example.com', password: 'a-long-test-password', role: 'staff', tenants: [siteA.id] })
    const count = async (where: Doc) => (await payload.count({ collection: 'suppliers' as never, where })).totalDocs
    try {
      // An answer that doesn't depend on who is asking.
      o.manage = () => ({ tenant: { in: [String(siteA.id)] } })
      for (const site of [siteA, siteB])
        await expect(create('suppliers', { tenant: site.id, name: 'Nobody’s supplier' }, { overrideAccess: false })).rejects.toMatchObject({ status: 403 })
      for (const site of [siteA, siteB])
        await expect(create('suppliers', { tenant: site.id, name: 'Member’s supplier' }, { user: { ...member, collection: 'members' }, overrideAccess: false })).rejects.toMatchObject({ status: 403 })
    } finally {
      o.manage = manage
    }
    expect(await count({ name: { in: ['Nobody’s supplier', 'Member’s supplier'] } })).toBe(0)
  })

  it('refuses each document of a bulk move to another site, through the Local API and REST, and leaves them where they were', async () => {
    const make = (name: string) => create('suppliers', { tenant: siteA.id, name })
    const local = [await make('Bulk local 1'), await make('Bulk local 2')]
    const result = await payload.update({ collection: 'suppliers' as never, where: { name: { like: 'Bulk local' } }, data: { tenant: siteB.id } as never, depth: 0, ...as(staffA) })
    expect(result.errors).toHaveLength(2)
    expect(result.docs).toHaveLength(0)

    const rest = [await make('Bulk rest 1'), await make('Bulk rest 2')]
    const { token } = await payload.login({ collection: 'users' as never, data: { email: 'staff-a@example.com', password: 'a-long-test-password' } })
    const url = `http://localhost:3000/api/suppliers?${new URLSearchParams({ 'where[name][like]': 'Bulk rest', depth: '0' })}`
    const response = await REST_PATCH(Promise.resolve(built))(
      new Request(url, { method: 'PATCH', headers: { Authorization: `JWT ${token}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ tenant: siteB.id }) }),
      { params: Promise.resolve({ slug: ['suppliers'] }) },
    )
    const body = (await response.json()) as Doc
    expect(body.errors).toHaveLength(2)
    expect(body.docs ?? []).toHaveLength(0)
    for (const s of [...local, ...rest]) expect(String((await get('suppliers', s.id)).tenant), s.name).toBe(String(siteA.id))
  })

  it('lets server code that overrides access, with restockTrusted set, write on the same request after an access-checked write', async () => {
    const other = await create('suppliers', { tenant: siteB.id, name: 'Site B, changed by server code' })
    const req = { user: { ...staffA, collection: 'users' }, context: {} } as unknown as PayloadRequest
    const mine = await create('suppliers', { tenant: siteA.id, name: 'Same request, own site' }, { req, overrideAccess: false })
    expect(String(mine.tenant)).toBe(String(siteA.id))
    // Without the flag, a person's write is checked even with access overridden.
    await expect(update('suppliers', other.id, { notes: 'unflagged' }, { req, overrideAccess: true })).rejects.toMatchObject({ status: 403 })
    req.context[TRUSTED] = true
    expect((await update('suppliers', other.id, { notes: 'flagged' }, { req, overrideAccess: true })).notes).toBe('flagged')
    expect((await get('suppliers', other.id)).notes).toBe('flagged')
  })

  it('allows an access-checked write with restockTrusted set only on a true answer', async () => {
    const req = { user: { ...staffA, collection: 'users' }, context: { [TRUSTED]: true } } as unknown as PayloadRequest
    for (const site of [siteA, siteB])
      await expect(create('suppliers', { tenant: site.id, name: 'Flagged and checked' }, { req, overrideAccess: false })).rejects.toMatchObject({ status: 403 })
    expect((await payload.count({ collection: 'suppliers' as never, where: { name: { equals: 'Flagged and checked' } } })).totalDocs).toBe(0)
    const o = opts()
    const { manage } = o
    try {
      o.manage = () => true
      expect(String((await create('suppliers', { tenant: siteB.id, name: 'Flagged, manage true' }, { req, overrideAccess: false })).tenant)).toBe(String(siteB.id))
    } finally {
      o.manage = manage
    }
  })

  it('records a cart for a person who may approve the order, whatever their manage access says', async () => {
    const { supplier, mailer } = await supplierWithItems(siteA)
    const po = await create('purchase-orders', { tenant: siteA.id, supplier: supplier.id, lines: [{ item: mailer.id, packs: 2 }] }, as(staffA))
    await update('purchase-orders', po.id, { status: 'approved' }, as(buyerA))
    const cart = payload.config.endpoints.find((e) => e.path === '/restock/cart' && e.method === 'post')!
    const o = opts()
    const { manage } = o
    try {
      o.manage = () => false
      const response = (await cart.handler({ payload, user: { ...buyerA, collection: 'users' }, json: async () => ({ order: po.id, status: 'filled' }) } as never)) as Response
      expect(response.status).toBe(200)
    } finally {
      o.manage = manage
    }
    expect((await get('purchase-orders', po.id)).cartStatus).toBe('filled')
  })

  it('lists cart orders by the approve answer: a query shows the orders it allows, the same empty list wherever it allows none, and no is a 403', async () => {
    const siteC = await create('tenants', { name: 'Site C, nothing in it' })
    const { supplier, mailer } = await supplierWithItems(siteA)
    const po = await create('purchase-orders', { tenant: siteA.id, supplier: supplier.id, lines: [{ item: mailer.id, packs: 2 }] }, as(staffA))
    await update('purchase-orders', po.id, { status: 'approved' }, as(buyerA))
    const list = payload.config.endpoints.find((e) => e.path === '/restock/cart/orders')!
    const get_ = (user: Doc, scope: unknown) => list.handler({ payload, user: { ...user, collection: 'users' }, searchParams: new URLSearchParams({ scope: String(scope) }) } as never) as Promise<Response>
    const o = payload.config.custom!.restock as { approve: unknown }
    const { approve } = o
    try {
      // A query on order fields, with no supplier fields in it.
      o.approve = ({ req }: { req: PayloadRequest }) => ({ and: [{ tenant: { in: ids((req.user as Doc).tenants) } }, { status: { equals: 'approved' } }, { estimatedTotal: { less_than: 1000 } }] })
      const mine = await get_(buyerA, siteA.id)
      expect(mine.status).toBe(200)
      expect(((await mine.json()) as Doc).orders.map((x: Doc) => String(x.id))).toContain(String(po.id))
      const empty = [await get_(buyerA, siteC.id), await get_(staffB, siteA.id), await get_(staffB, siteC.id)]
      for (const r of empty) {
        expect(r.status).toBe(200)
        expect(await r.text()).toBe('{"orders":[]}')
      }
      o.approve = () => false
      expect((await get_(buyerA, siteA.id)).status).toBe(403)
    } finally {
      o.approve = approve
    }
  })

  it('asks for a draft’s site by its ID', async () => {
    const draft = payload.config.endpoints.find((e) => e.path === '/restock/draft')!
    for (const scope of [{ id: siteA.id }, [siteA.id], '  ', null, true]) {
      const response = (await draft.handler({ payload, user: { ...staffA, collection: 'users' }, json: async () => ({ scope }) } as never)) as Response
      expect(response.status, JSON.stringify(scope)).toBe(400)
    }
  })
})
