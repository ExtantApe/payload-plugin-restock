import { mongooseAdapter } from '@payloadcms/db-mongodb'
import { MongoMemoryServer } from 'mongodb-memory-server'
import { buildConfig, getPayload, type Access, type CollectionConfig, type Field, type Payload } from 'payload'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { restockPlugin } from '../src/index.js'

// A standalone MongoDB, so there are no transactions: a write that is refused must never reach the database.
// Made-up sites, people and suppliers only.
type Doc = Record<string, any> // eslint-disable-line @typescript-eslint/no-explicit-any

let payload: Payload
let mongo: MongoMemoryServer
let siteA: Doc, siteB: Doc, staffA: Doc
const ids = (v: unknown) => ((v as unknown[]) ?? []).map((t) => (t && typeof t === 'object' ? String((t as Doc).id) : String(t)))
const ownSites: Access = ({ req }) => {
  const u = req.user as Doc | null
  if (!u) return false
  return { tenant: { in: ids(u.tenants) } }
}
const tenantField: Field = { name: 'tenant', type: 'relationship', relationTo: 'tenants', required: true }
const withTenant = (c: CollectionConfig): CollectionConfig => ({ ...c, fields: [tenantField, ...c.fields] })
const as = (u: Doc) => ({ user: { ...u, collection: 'users' }, overrideAccess: false })
const create = (collection: string, data: Doc, extra: Doc = {}) => payload.create({ collection: collection as never, data: data as never, depth: 0, ...extra }) as Promise<Doc>
const get = (collection: string, id: unknown) => payload.findByID({ collection: collection as never, id: id as string, depth: 0 }) as Promise<Doc>
const count = async (collection: string, where: Doc) => (await payload.count({ collection: collection as never, where })).totalDocs

beforeAll(async () => {
  mongo = await MongoMemoryServer.create()
  payload = await getPayload({
    config: await buildConfig({
      secret: 'test-secret-not-for-production',
      telemetry: false,
      typescript: { autoGenerate: false },
      db: mongooseAdapter({ url: mongo.getUri('restock-standalone'), ensureIndexes: true }),
      collections: [
        { slug: 'tenants', fields: [{ name: 'name', type: 'text' }] },
        { slug: 'users', auth: true, fields: [{ name: 'tenants', type: 'relationship', relationTo: 'tenants', hasMany: true }] },
      ],
      admin: { user: 'users' },
      plugins: [
        restockPlugin({
          scopeField: 'tenant',
          access: { manage: ownSites, approve: ownSites, read: ownSites },
          overrides: { suppliers: withTenant, items: withTenant, orders: withTenant, settings: withTenant },
        }),
      ],
    }),
  })
  siteA = await create('tenants', { name: 'Site A' })
  siteB = await create('tenants', { name: 'Site B' })
  staffA = await create('users', { email: 'staff-a@example.com', password: 'a-long-test-password', tenants: [siteA.id] })
}, 180_000)

afterAll(async () => {
  await payload?.destroy()
  await mongo?.stop()
})

describe('writes outside a person’s sites, with no transactions (standalone MongoDB)', () => {
  it('runs without transactions here', async () => {
    expect(await payload.db.beginTransaction()).toBeNull()
  })

  it('refuses a create on another site with a 403 and writes nothing, for suppliers, settings and supplier items', async () => {
    const supplierB = await create('suppliers', { tenant: siteB.id, name: 'Site B supplier' })
    const forbidden = { status: 403 }
    await expect(create('suppliers', { tenant: siteB.id, name: 'Out-of-site supplier' }, as(staffA))).rejects.toMatchObject(forbidden)
    expect(await count('suppliers', { name: { equals: 'Out-of-site supplier' } })).toBe(0)
    await expect(create('restock-settings', { tenant: siteB.id, organizationName: 'Out-of-site settings' }, as(staffA))).rejects.toMatchObject(forbidden)
    expect(await count('restock-settings', { organizationName: { equals: 'Out-of-site settings' } })).toBe(0)
    await expect(create('supplier-items', { tenant: siteB.id, supplier: supplierB.id, sku: 'OUT-1', name: 'Out-of-site item' }, as(staffA))).rejects.toMatchObject(forbidden)
    expect(await count('supplier-items', { sku: { equals: 'OUT-1' } })).toBe(0)
    // Their own site still works.
    expect(String((await create('suppliers', { tenant: siteA.id, name: 'Own supplier' }, as(staffA))).tenant)).toBe(String(siteA.id))
  })

  it('refuses an update that moves a record to another site and leaves every stored field as it was', async () => {
    const own = await create('suppliers', { tenant: siteA.id, name: 'Kept supplier' })
    const before = await get('suppliers', own.id)
    await expect(
      payload.update({ collection: 'suppliers' as never, id: own.id, data: { tenant: siteB.id, name: 'Renamed', notes: 'Added by the refused write', leadTimeDays: 99 } as never, depth: 0, ...as(staffA) }),
    ).rejects.toMatchObject({ status: 403 })
    expect(await get('suppliers', own.id)).toEqual(before)
  })

  it('refuses each document of a bulk update to another site, and they all stay where they were', async () => {
    const one = await create('suppliers', { tenant: siteA.id, name: 'Standalone bulk 1' })
    const two = await create('suppliers', { tenant: siteA.id, name: 'Standalone bulk 2' })
    const result = await payload.update({ collection: 'suppliers' as never, where: { name: { like: 'Standalone bulk' } }, data: { tenant: siteB.id } as never, depth: 0, ...as(staffA) })
    expect(result.errors).toHaveLength(2)
    expect(result.docs).toHaveLength(0)
    for (const s of [one, two]) expect(String((await get('suppliers', s.id)).tenant)).toBe(String(siteA.id))
  })
})
