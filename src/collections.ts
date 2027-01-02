import { baseIDField } from 'payload'
import type { CollectionAfterChangeHook, CollectionBeforeChangeHook, CollectionBeforeDeleteHook, CollectionConfig, CollectionSlug, Field, PayloadRequest, SanitizedCollectionConfig } from 'payload'

import { docToCheck, matchesDoc, strict, type DocCheck, type DocField } from './access.js'

import type { ResolvedRestock } from './types.js'
import { allows, asInternal, idOf, INTERNAL, num, RestockError, round, sameID, sys, TRUSTED, userID, type Doc } from './util.js'

const ORDER_METHODS = [
  { label: 'Quick-order page (paste model numbers)', value: 'quick-order' },
  { label: 'Upload a CSV', value: 'csv' },
  { label: 'Email a purchase order', value: 'email' },
  { label: 'Their website, item by item', value: 'website' },
  { label: 'Phone', value: 'phone' },
]

/** Ordering fields, added to an existing suppliers collection or to Restock's own. */
export const orderingFields = (): Field[] => [
  {
    type: 'collapsible',
    label: 'Ordering',
    fields: [
      { name: 'orderMethod', type: 'select', label: 'How they take orders', options: ORDER_METHODS, defaultValue: 'website' },
      {
        type: 'row',
        fields: [
          { name: 'orderUrl', type: 'text', label: 'Order page', admin: { width: '50%', description: 'For example their quick-order or bulk-order page.' } },
          { name: 'minimumOrderValue', type: 'number', min: 0, label: 'Minimum order value', admin: { width: '50%' } },
        ],
      },
      {
        type: 'row',
        admin: { condition: (d) => d?.orderMethod === 'quick-order' },
        fields: [
          {
            name: 'quickOrderSeparator',
            type: 'select',
            defaultValue: 'comma',
            label: 'Quick-order lines',
            options: [
              { label: 'ITEM, QUANTITY', value: 'comma' },
              { label: 'ITEM QUANTITY', value: 'space' },
              { label: 'ITEM (tab) QUANTITY', value: 'tab' },
            ],
            admin: { width: '50%', description: 'As their quick-order page asks. ULINE takes a comma or a space.' },
          },
          { name: 'quickOrderMaxLines', type: 'number', min: 1, label: 'Most lines at a time', admin: { width: '50%', description: 'For example 95 for ULINE’s cart. Empty: no limit.' } },
        ],
      },
      {
        name: 'orderNotes',
        type: 'textarea',
        label: 'Ordering notes',
        admin: { description: 'Account number, who to address, shipping notes. Never passwords or card numbers: Restock never stores them.' },
      },
    ],
  },
]

/** Is this request from a signed-in person in the users collection, outside Restock's own and trusted writes? */
const personWrite = (o: ResolvedRestock, req: PayloadRequest) =>
  Boolean(req.user && req.user.collection === o.userSlug && !req.context?.[INTERNAL] && req.context?.[TRUSTED] !== true)

/**
 * Restock's collections read the host's access strictly. Reads and deletes apply a query answer as Payload does.
 * A create or update allowed by a query is checked against the document by `inScope` before it's written, and that
 * check applies to a signed-in person from the users collection, so for any other requester a query answer is a no.
 */
function strictAccess(o: ResolvedRestock): NonNullable<CollectionConfig['access']> {
  const write = async (args: { req: PayloadRequest }) => {
    const answer = await strict(() => o.manage)(args)
    if (answer === true || answer === false) return answer
    return personWrite(o, args.req) ? answer : false
  }
  return { read: strict(() => o.read), create: write as never, update: write as never, delete: strict(() => o.manage) }
}

type AnyField = Record<string, unknown>

/** The hook Payload gives every array row and block its `id` with. It only fills in that row's own ID. */
const rowID = baseIDField.hooks?.beforeChange?.[0]

/** Field types the walk below knows how to read. Any other type means the check can't see what will be stored. */
const KNOWN_TYPES = new Set([
  'array',
  'blocks',
  'checkbox',
  'code',
  'collapsible',
  'date',
  'email',
  'group',
  'join',
  'json',
  'number',
  'point',
  'radio',
  'relationship',
  'richText',
  'row',
  'select',
  'tabs',
  'text',
  'textarea',
  'ui',
  'upload',
])

const list = (v: unknown): unknown[] | null => (v === undefined ? [] : Array.isArray(v) ? v : null)
const obj = (v: unknown): v is AnyField => v !== null && typeof v === 'object' && !Array.isArray(v)

/** Has this field, tab or block a beforeChange hook of its own, other than Payload's row ID? */
const ownHook = (f: AnyField): boolean => {
  if (f.hooks === undefined) return false
  if (!obj(f.hooks)) return true
  const hooks = list(f.hooks.beforeChange)
  return hooks === null || hooks.some((h) => h !== rowID)
}

/**
 * Can anything in these fields change a value after `inScope` has checked it? Every field, tab and block is
 * walked, block references included, and every block in the config too when any blocks field exists (Payload
 * finds a row's block by its type in the config first). True for a beforeChange hook of a field's own, a rich
 * text editor with beforeChange hooks, a block reference that can't be found, or anything the walk doesn't
 * recognize. Callers refuse a query answer when it's true.
 *
 * Each block is walked once. A block that holds itself, directly or through other blocks, is already being walked
 * when it comes round again, and that first walk reads every field it has, so the repeat adds nothing. Blocks are
 * told apart by the block object itself, so two different blocks with the same slug are each walked.
 */
export function valuesMayChange(fields: unknown, configBlocks: unknown): boolean {
  const all = list(configBlocks)
  if (all === null || !all.every(obj)) return true
  const bySlug = new Map(all.map((b) => [b.slug, b]))
  let anyBlocks = false
  const seen = new Set<AnyField>()
  const walkBlock = (b: unknown): boolean => {
    const block = typeof b === 'string' ? bySlug.get(b) : b
    if (!obj(block)) return true
    if (seen.has(block)) return false
    seen.add(block)
    return ownHook(block) || walk(block.fields)
  }
  const walk = (fs: unknown): boolean => {
    const items = list(fs)
    if (items === null) return true
    for (const f of items) {
      if (!obj(f) || typeof f.type !== 'string' || !KNOWN_TYPES.has(f.type) || ownHook(f)) return true
      if (f.type === 'richText') {
        const editor = f.editor
        if (editor !== undefined && !obj(editor)) return true
        if (obj(editor) && editor.hooks !== undefined && (!obj(editor.hooks) || (list(editor.hooks.beforeChange) ?? [null]).length > 0)) return true
      }
      if (f.fields !== undefined && walk(f.fields)) return true
      if (f.type === 'tabs') {
        const tabs = list(f.tabs)
        if (tabs === null || tabs.some((t) => !obj(t) || ownHook(t) || walk(t.fields))) return true
      }
      if (f.type === 'blocks') {
        anyBlocks = true
        const blocks = list(f.blocks)
        const refs = list(f.blockReferences)
        if (blocks === null || refs === null || blocks.some(walkBlock) || refs.some(walkBlock)) return true
      }
    }
    return false
  }
  if (walk(fields)) return true
  return anyBlocks && all.some(walkBlock)
}

/** Marks Restock's write check, so a startup check can tell whether it runs last. */
const WRITE_CHECK = Symbol.for('restock.writeCheck')

/**
 * Why a query answer from `manage` can never allow a person's write on this collection, or null when it can: the
 * write check must be the last collection beforeChange hook, and nothing may change values after it.
 */
export function queryWritesRefused(collection: { hooks?: { beforeChange?: unknown[] }; fields?: unknown }, configBlocks: unknown): string | null {
  const last = collection.hooks?.beforeChange?.at(-1) as Record<symbol, unknown> | undefined
  if (!last || last[WRITE_CHECK] !== true) return 'a beforeChange hook runs after Restock’s write check'
  if (valuesMayChange(collection.fields, configBlocks)) return 'a field, block or editor can change values after Restock’s write check'
  return null
}

/**
 * The top-level fields a write-access query may name, by what the database stores in them. Localized, virtual and
 * list fields of plain values are left out, as are dates, JSON, groups, arrays, blocks and relationships to more
 * than one collection, so a query naming them is refused.
 */
export function docFields(collection: Pick<SanitizedCollectionConfig, 'slug' | 'flattenedFields'>): Map<string, DocField> {
  const fields = new Map<string, DocField>([['id', { kind: 'id', to: collection.slug, relation: false }]])
  for (const f of collection.flattenedFields as unknown as Record<string, unknown>[]) {
    const name = f.name as string
    // A name JavaScript objects already carry (`constructor`, `toString` and so on) isn't one the check can read safely.
    if (typeof name !== 'string' || name === 'id' || name === '__proto__' || name in Object.prototype || f.localized || f.virtual) continue
    const type = f.type as string
    if (type === 'relationship' || type === 'upload') {
      if (typeof f.relationTo === 'string') fields.set(name, { kind: 'id', to: f.relationTo, relation: true, hasMany: f.hasMany === true })
      continue
    }
    if (f.hasMany) continue
    if (['text', 'textarea', 'email', 'select', 'radio'].includes(type)) fields.set(name, { kind: 'string' })
    else if (type === 'number') fields.set(name, { kind: 'number' })
    else if (type === 'checkbox') fields.set(name, { kind: 'boolean' })
  }
  return fields
}

function docCheck(collection: SanitizedCollectionConfig, req: PayloadRequest): DocCheck {
  const payload = req.payload
  return {
    fields: docFields(collection),
    idType: (slug) => {
      const custom = payload.collections[slug as CollectionSlug]?.customIDType
      const type = custom ?? payload.db.defaultIDType
      if (type !== 'text' && type !== 'number') throw new Error(`restock: ${slug} has IDs of an unknown type`)
      return type
    },
    // Asks the database adapter directly, past any read hooks, inside the write's transaction.
    storedID: async (slug, id) => {
      const doc = (await payload.db.findOne({ collection: slug as CollectionSlug, where: { id: { equals: id } }, req })) as Doc | null
      return doc ? (doc.id as string | number) : undefined
    },
    exactText: !(payload.db as { collation?: unknown }).collation,
  }
}

/**
 * The last check before a create or update is written, on all four collections. For a signed-in person from the
 * users collection, `manage` is asked again: `true` allows, a query must match the document as it will be stored
 * (`matchesDoc`), and anything else, a query that doesn't match or can't be evaluated included, is refused with a
 * 403 and nothing is written. A query answer is also refused when the check can't see the final values: when
 * another collection beforeChange hook runs after it, or when any field, block or editor can change values after it
 * (`valuesMayChange`), or when the submitted data isn't plain (`docToCheck`). Restock's own writes and writes marked
 * `context.restockTrusted` are not checked, and neither is server code with no user, which Payload runs with access
 * overridden.
 */
function inScope(o: ResolvedRestock): CollectionBeforeChangeHook {
  const hook: CollectionBeforeChangeHook = async ({ collection, data, originalDoc, operation, req }) => {
    if (!personWrite(o, req)) return data
    const refused = () => new RestockError('scope', operation === 'create' ? 'You can’t add this here.' : 'You can’t make this change here.', 403)
    const answer = await strict(() => o.manage)({ req, data, id: originalDoc?.id })
    if (answer === true) return data
    if (answer === false) throw refused()
    let match = false
    try {
      if (queryWritesRefused(collection, req.payload.config.blocks) !== null) throw new Error('restock: values may change after this check')
      const check = docCheck(collection, req)
      // An update stores the submitted values over the stored document, read here past any read hooks.
      let stored: Doc | null = null
      if (operation === 'update') {
        const id = originalDoc?.id
        const found = id === undefined ? null : ((await req.payload.db.findOne({ collection: collection.slug, where: { id: { equals: id } }, req })) as Doc | null)
        if (!found || found.id !== id) throw new Error('restock: the stored document can’t be read')
        stored = found
      }
      match = await matchesDoc(answer, docToCheck(data, stored, check.fields.keys()), check)
    } catch {
      match = false
    }
    if (!match) throw refused()
    return data
  }
  Object.defineProperty(hook, WRITE_CHECK, { value: true })
  return hook
}

export function suppliersCollection(o: ResolvedRestock): CollectionConfig {
  return {
    slug: o.suppliers,
    labels: { singular: 'Supplier', plural: 'Suppliers' },
    admin: { group: o.adminGroup, useAsTitle: 'name', defaultColumns: ['name', 'orderMethod', 'email', 'leadTimeDays'] },
    access: strictAccess(o),
    hooks: { beforeChange: [inScope(o)] },
    fields: [
      { name: 'name', type: 'text', required: true, label: 'Name' },
      {
        type: 'row',
        fields: [
          { name: 'email', type: 'email', label: 'Order email', admin: { width: '50%' } },
          { name: 'phone', type: 'text', label: 'Phone', admin: { width: '50%' } },
        ],
      },
      { name: 'website', type: 'text', label: 'Website' },
      { name: 'leadTimeDays', type: 'number', min: 0, label: 'Usual days to deliver' },
      ...orderingFields(),
      { name: 'notes', type: 'textarea', label: 'Notes' },
    ],
  }
}

/**
 * Every link inside one site, on every write path. A link that doesn't exist and one on another site get the same
 * answer, which names nothing from the linked document.
 */
async function sameScope(req: PayloadRequest, o: ResolvedRestock, scope: unknown, collection: string, id: unknown, what: string) {
  if (!o.scopeField || idOf(id) === null) return
  const doc = (await req.payload.findByID({ collection: collection as CollectionSlug, id: idOf(id)!, ...sys, joins: false, disableErrors: true, req })) as Doc | null
  if (!doc || !sameID(doc[o.scopeField], scope)) throw new RestockError('notAvailable', `${what} isn’t available here.`)
}

/** One answer for an order line whose item is missing, on another site or sold by another supplier. */
const LINE_UNAVAILABLE = 'An item on this order isn’t available from this supplier here.'

export function itemsCollection(o: ResolvedRestock, kittingItems: string | null): CollectionConfig {
  const beforeChange: CollectionBeforeChangeHook = async ({ data, originalDoc, req }) => {
    const scope = o.scopeField ? (data[o.scopeField] ?? originalDoc?.[o.scopeField]) : undefined
    const supplier = data.supplier !== undefined ? data.supplier : originalDoc?.supplier
    if (idOf(supplier) === null) throw new RestockError('supplierRequired', 'Choose the supplier.')
    await sameScope(req, o, scope, o.suppliers, supplier, 'That supplier')
    if (kittingItems && data.kittingItem !== undefined) await sameScope(req, o, scope, kittingItems, data.kittingItem, 'That supply')
    const sku = String(data.sku ?? originalDoc?.sku ?? '').trim()
    if (!sku) throw new RestockError('sku', 'Give the supplier’s item or model number.')
    data.sku = sku
    if (data.price !== undefined && data.price !== originalDoc?.price && data.priceSeenOn === undefined) data.priceSeenOn = new Date().toISOString()
    return data
  }
  return {
    slug: o.items,
    labels: { singular: 'Supplier item', plural: 'Supplier items' },
    admin: {
      group: o.adminGroup,
      useAsTitle: 'title',
      defaultColumns: ['title', 'supplier', 'packSize', 'price', 'priceSeenOn'],
      description: 'What you buy from each supplier: their item or model number, pack, minimum and price.',
    },
    access: strictAccess(o),
    hooks: {
      beforeChange: [
        beforeChange,
        ({ data, originalDoc }) => {
          data.title = `${data.sku ?? originalDoc?.sku ?? ''}: ${data.name ?? originalDoc?.name ?? ''}`
          return data
        },
        inScope(o),
      ],
    },
    fields: [
      { name: 'title', type: 'text', admin: { hidden: true } },
      { name: 'supplier', type: 'relationship', relationTo: o.suppliers as CollectionSlug, required: true, label: 'Supplier' },
      {
        type: 'row',
        fields: [
          { name: 'sku', type: 'text', required: true, label: 'Item or model number', admin: { width: '40%', description: 'Exactly as the supplier writes it, for example S-1234.' } },
          { name: 'name', type: 'text', required: true, label: 'Description', admin: { width: '60%' } },
        ],
      },
      {
        type: 'row',
        fields: [
          { name: 'packName', type: 'text', label: 'Sold as', defaultValue: 'each', admin: { width: '34%', description: 'For example: box of 100, case of 6, each.' } },
          { name: 'packSize', type: 'number', required: true, defaultValue: 1, min: 0.000001, label: 'How many in one', admin: { width: '33%', description: 'In the unit you use it in.' } },
          { name: 'minimumPacks', type: 'number', min: 1, defaultValue: 1, label: 'Minimum order (packs)', admin: { width: '33%' } },
        ],
      },
      {
        type: 'row',
        fields: [
          { name: 'price', type: 'number', min: 0, label: `Price of one (${o.currency})`, admin: { width: '50%' } },
          { name: 'priceSeenOn', type: 'date', label: 'Price seen on', admin: { width: '50%', date: { pickerAppearance: 'dayOnly' } } },
        ],
      },
      { name: 'productUrl', type: 'text', label: 'Product page' },
      ...(kittingItems
        ? [
            {
              name: 'kittingItem',
              type: 'relationship' as const,
              relationTo: kittingItems as CollectionSlug,
              label: 'Supply it restocks',
              admin: { description: 'The Kitting supply this item becomes when it arrives. Then Restock suggests how many to order, and receiving adds the stock.' },
            },
          ]
        : []),
      {
        name: 'preferred',
        type: 'checkbox',
        defaultValue: true,
        label: 'Use this one when drafting orders',
        admin: { position: 'sidebar', description: 'When a supply has items from several suppliers, drafts use the preferred one (the cheapest per unit if several are).' },
      },
      { name: 'active', type: 'checkbox', defaultValue: true, label: 'Still sold', admin: { position: 'sidebar' } },
      { name: 'notes', type: 'textarea', label: 'Notes' },
    ],
  }
}

export const STATUS_LABELS: Record<string, string> = {
  draft: 'Draft',
  approved: 'Approved',
  ordered: 'Ordered',
  'partly-received': 'Partly received',
  received: 'Received',
  cancelled: 'Cancelled',
}

/** What a person may change a status to by hand. Receiving moves orders on through `receiveOrder`. */
const BY_HAND: Record<string, string[]> = {
  draft: ['approved', 'cancelled'],
  approved: ['draft', 'ordered', 'cancelled'],
  ordered: ['cancelled'],
  'partly-received': [],
  received: [],
  cancelled: [],
}

export function ordersCollection(o: ResolvedRestock): CollectionConfig {
  const beforeChange: CollectionBeforeChangeHook = async ({ data, originalDoc, operation, req }) => {
    const internal = Boolean(req.context?.[INTERNAL])
    const scope = o.scopeField ? (data[o.scopeField] ?? originalDoc?.[o.scopeField]) : undefined
    const supplier = data.supplier !== undefined ? data.supplier : originalDoc?.supplier
    if (idOf(supplier) === null) throw new RestockError('supplierRequired', 'Choose the supplier.')
    if (operation === 'update' && !sameID(supplier, originalDoc?.supplier)) throw new RestockError('supplier', 'An order can’t move to another supplier. Start a new one.')
    await sameScope(req, o, scope, o.suppliers, supplier, 'That supplier')

    const from = (originalDoc?.status ?? null) as string | null
    const to = (data.status ?? from ?? 'draft') as string
    if (!internal) {
      if (operation === 'create' && to !== 'draft') throw new RestockError('status', 'A new order starts as a draft.')
      if (operation === 'update' && to !== from) {
        if (!BY_HAND[from!]?.includes(to)) throw new RestockError('status', `A ${STATUS_LABELS[from!]?.toLowerCase()} order can’t be made ${STATUS_LABELS[to]?.toLowerCase() ?? to} by hand.`)
        // Signed-in people need approve access; trusted server code (no user, access overridden) doesn't.
        if ((to === 'approved' || to === 'ordered') && req.user && !(await allows(req, o.approve, o.orders, originalDoc!.id))) throw new RestockError('forbidden', 'You can’t approve or place orders here.', 403)
      }
      // Lines change only while it's a draft. Receiving and cart status change through Restock.
      if (operation === 'update' && from !== 'draft') data.lines = originalDoc?.lines
      for (const f of ['received', 'cartStatus', 'cartNote', 'cartAt', 'history', 'number', 'orderedAt', 'orderedBy']) if (operation === 'update') data[f] = originalDoc?.[f]
      if (operation === 'create') for (const f of ['orderedAt', 'orderedBy']) delete data[f]
      // Received packs are recorded only by receiving: each line keeps its stored count, and a new line starts at 0.
      const stored = new Map(((originalDoc?.lines ?? []) as Doc[]).map((l) => [String(l.id), num(l.receivedPacks) ?? 0]))
      for (const line of (data.lines ?? []) as Doc[]) line.receivedPacks = operation === 'update' && line.id != null ? (stored.get(String(line.id)) ?? 0) : 0
    }
    if (!internal) applyShipmentRules(o, data, originalDoc, to, req)
    data.status = to
    if (operation === 'create') {
      data.history = []
      data.number = await nextNumber(req, o, scope)
    }
    // Restock's own writes (receiving) record their own history entry.
    if (to !== from && (!internal || operation === 'create')) {
      const by = userID(o, req)
      data.history = [...((data.history ?? originalDoc?.history ?? []) as Doc[]), { at: new Date().toISOString(), by, from: from ?? 'new', to, note: data.statusNote ?? null }]
      if (to === 'ordered') {
        data.orderedAt = new Date().toISOString()
        data.orderedBy = by
      }
    }
    delete data.statusNote
    for (const note of (data._shipmentNotes ?? []) as string[]) data.history = [...((data.history ?? originalDoc?.history ?? []) as Doc[]), { at: new Date().toISOString(), by: userID(o, req), from: to, to, note }]
    delete data._shipmentNotes

    // Lines: each one this supplier's item, on this site; prices snapshot from the item when empty.
    const lines = (data.lines ?? []) as Doc[]
    let total = 0
    let complete = true
    for (const line of lines) {
      if (idOf(line.item) === null) throw new RestockError('lineItem', 'Choose the item for each line.')
      const item = (await req.payload.findByID({ collection: o.items as CollectionSlug, id: idOf(line.item)!, ...sys, joins: false, disableErrors: true, req })) as Doc | null
      // The site is checked before anything else about the item, and every failure gets the same answer.
      if (!item || (o.scopeField && !sameID(item[o.scopeField], scope)) || !sameID(item.supplier, supplier)) throw new RestockError('lineItem', LINE_UNAVAILABLE)
      const packs = num(line.packs)
      if (packs === null || !Number.isInteger(packs) || packs < 1) throw new RestockError('packs', `Order a whole number of packs of ${item.sku}, 1 or more.`)
      if (line.unitPrice === undefined || line.unitPrice === null) line.unitPrice = num(item.price)
      if (num(line.unitPrice) === null) complete = false
      else total += packs * (line.unitPrice as number)
      line.receivedPacks = num(line.receivedPacks) ?? 0
    }
    data.estimatedTotal = round(total, 2)
    data.totalComplete = complete
    return data
  }
  const afterChange: CollectionAfterChangeHook = async ({ doc, req }) => {
    if (!o.track || req.context?.[INTERNAL]) return doc
    const untracked = ((doc.shipments ?? []) as Doc[]).filter((sh) => !sh.trackerId && !sh.trackNote && sh.status !== 'delivered' && sh.trackingNumber)
    if (!untracked.length) return doc
    const shipments = [...((doc.shipments ?? []) as Doc[])]
    for (const sh of untracked) {
      const i = shipments.indexOf(sh)
      try {
        const r = await o.track({ payload: req.payload, shipment: { carrier: String(sh.carrier ?? ''), trackingNumber: String(sh.trackingNumber) }, order: { id: doc.id, number: String(doc.number), scope: o.scopeField ? idOf(doc[o.scopeField]) : null } })
        shipments[i] = { ...sh, trackerId: r && r.trackerId ? String(r.trackerId) : null, trackNote: r && r.trackerId ? null : 'Tracking didn’t give an id; mark it delivered by hand.' }
      } catch (error) {
        shipments[i] = { ...sh, trackNote: `Couldn’t start tracking: ${String((error as Error)?.message ?? error).slice(0, 160)}. Mark it delivered by hand.` }
      }
    }
    await asInternal(req, (own) => req.payload.update({ collection: o.orders as CollectionSlug, id: doc.id, data: { shipments } as never, ...sys, req: own }))
    return doc
  }
  const beforeDelete: CollectionBeforeDeleteHook = async ({ id, req }) => {
    if (req.context?.[INTERNAL]) return
    const doc = (await req.payload.findByID({ collection: o.orders as CollectionSlug, id, ...sys, joins: false, disableErrors: true, req })) as Doc | null
    if (doc && doc.status !== 'draft') throw new RestockError('keep', 'Only drafts can be deleted. Cancel an order instead, so its history stays.')
  }
  return {
    slug: o.orders,
    labels: { singular: 'Purchase order', plural: 'Purchase orders' },
    admin: {
      group: o.adminGroup,
      useAsTitle: 'number',
      defaultColumns: ['number', 'supplier', 'status', 'estimatedTotal', 'updatedAt'],
      description: 'What to buy from one supplier. Restock drafts them; a person checks, approves and places the order. Nothing is ever bought for you.',
    },
    defaultSort: '-updatedAt',
    access: strictAccess(o),
    hooks: { beforeChange: [beforeChange, inScope(o)], afterChange: [afterChange], beforeDelete: [beforeDelete] },
    indexes: [{ fields: o.scopeField ? ['number', o.scopeField] : ['number'], unique: true }],
    fields: [
      { name: 'number', type: 'text', label: 'Order number', admin: { readOnly: true, position: 'sidebar' } },
      { name: 'supplier', type: 'relationship', relationTo: o.suppliers as CollectionSlug, required: true, label: 'Supplier' },
      {
        name: 'status',
        type: 'select',
        required: true,
        defaultValue: 'draft',
        label: 'Status',
        options: Object.entries(STATUS_LABELS).map(([value, label]) => ({ label, value })),
        admin: { position: 'sidebar', description: 'Draft → approved → ordered → received. Lines can be changed only in a draft.' },
      },
      { name: 'statusNote', type: 'text', virtual: true, label: 'Note for this change', admin: { position: 'sidebar' } },
      {
        name: 'lines',
        type: 'array',
        label: 'Lines',
        // Shown read-only once the order is past its draft (the hook also refuses changes).
        access: { update: ({ doc }) => !doc || doc.status === 'draft' },
        labels: { singular: 'Line', plural: 'Lines' },
        fields: [
          {
            type: 'row',
            fields: [
              {
                name: 'item',
                type: 'relationship',
                relationTo: o.items as CollectionSlug,
                required: true,
                label: 'Item',
                admin: { width: '40%' },
                filterOptions: ({ data }) => (idOf(data?.supplier) === null ? false : { supplier: { equals: idOf(data.supplier) } }),
              },
              { name: 'packs', type: 'number', required: true, min: 1, label: 'Packs', admin: { width: '20%' } },
              { name: 'unitPrice', type: 'number', min: 0, label: 'Price of one', admin: { width: '20%', description: 'Empty: the item’s price.' } },
              { name: 'receivedPacks', type: 'number', defaultValue: 0, label: 'Received', admin: { width: '20%', readOnly: true } },
            ],
          },
          { name: 'why', type: 'text', label: 'Why', admin: { readOnly: true, description: 'What Restock based the quantity on.' } },
          { name: 'note', type: 'text', label: 'Note' },
        ],
      },
      {
        type: 'row',
        fields: [
          { name: 'estimatedTotal', type: 'number', label: `Estimated total (${o.currency})`, admin: { readOnly: true, width: '50%' } },
          { name: 'totalComplete', type: 'checkbox', label: 'Every line has a price', admin: { readOnly: true, width: '50%' } },
        ],
      },
      { name: 'orderReference', type: 'text', label: 'Supplier’s order number', admin: { description: 'From their confirmation, once ordered.' } },
      {
        name: 'shipments',
        type: 'array',
        label: 'Shipments',
        labels: { singular: 'Shipment', plural: 'Shipments' },
        admin: {
          condition: (d) => ['ordered', 'partly-received', 'received'].includes(d?.status),
          description: 'Tracking numbers, once the supplier sends them. A supplier may split an order. A delivered parcel never adds stock: someone confirms what arrived.',
        },
        fields: [
          {
            type: 'row',
            fields: [
              { name: 'carrier', type: 'text', label: 'Carrier', admin: { width: '30%', description: 'UPS, FedEx, USPS…' } },
              { name: 'trackingNumber', type: 'text', required: true, label: 'Tracking number', admin: { width: '40%' } },
              {
                name: 'status',
                type: 'select',
                defaultValue: 'in-transit',
                label: 'Status',
                options: [
                  { label: 'On its way', value: 'in-transit' },
                  { label: 'Delivered', value: 'delivered' },
                  { label: 'Problem', value: 'problem' },
                ],
                admin: { width: '30%' },
              },
            ],
          },
          { name: 'deliveredAt', type: 'date', label: 'Delivered', admin: { readOnly: true, date: { pickerAppearance: 'dayAndTime' } } },
          { name: 'trackerId', type: 'text', label: 'Tracker', admin: { readOnly: true, description: 'Set by your tracking service.' } },
          { name: 'trackNote', type: 'text', label: 'Tracking note', admin: { readOnly: true } },
          { name: 'notifiedAt', type: 'date', admin: { hidden: true } },
        ],
      },
      { name: 'orderedAt', type: 'date', label: 'Ordered', admin: { readOnly: true, position: 'sidebar', date: { pickerAppearance: 'dayAndTime' } } },
      { name: 'orderedBy', type: 'relationship', relationTo: o.userSlug as CollectionSlug, label: 'Ordered by', admin: { readOnly: true, position: 'sidebar' } },
      {
        type: 'collapsible',
        label: 'Cart (console)',
        admin: { initCollapsed: true, condition: (d) => Boolean(d?.cartStatus) },
        fields: [
          {
            name: 'cartStatus',
            type: 'select',
            label: 'Cart',
            options: [
              { label: 'Filled, waiting for a person to check out', value: 'filled' },
              { label: 'Couldn’t fill it', value: 'failed' },
            ],
            admin: { readOnly: true },
          },
          { name: 'cartNote', type: 'text', label: 'Cart note', admin: { readOnly: true } },
          { name: 'cartAt', type: 'date', label: 'Cart updated', admin: { readOnly: true, date: { pickerAppearance: 'dayAndTime' } } },
        ],
      },
      {
        name: 'history',
        type: 'array',
        label: 'History',
        admin: { readOnly: true, initCollapsed: true },
        fields: [
          {
            type: 'row',
            fields: [
              { name: 'at', type: 'date', label: 'When', admin: { width: '30%', date: { pickerAppearance: 'dayAndTime' } } },
              { name: 'by', type: 'relationship', relationTo: o.userSlug as CollectionSlug, label: 'Who', admin: { width: '25%' } },
              { name: 'from', type: 'text', label: 'From', admin: { width: '15%' } },
              { name: 'to', type: 'text', label: 'To', admin: { width: '15%' } },
            ],
          },
          { name: 'note', type: 'text', label: 'Note' },
        ],
      },
      {
        name: 'placeIt',
        type: 'ui',
        admin: { components: { Field: '@extantape/payload-plugin-restock/rsc#PlaceOrder' }, condition: (_d, _s, { operation }) => operation !== 'create' },
      },
      { name: 'notes', type: 'textarea', label: 'Notes' },
    ],
  }
}

/** PO-0001, PO-0002… per site, after the highest so far. A unique index catches two drafts made at the same moment. */
async function nextNumber(req: PayloadRequest, o: ResolvedRestock, scope: unknown): Promise<string> {
  const last = (await req.payload.find({ pagination: false, collection: o.orders as CollectionSlug, where: o.scopeField ? { [o.scopeField]: { equals: idOf(scope) } } : {}, sort: '-number', limit: 1, ...sys, req }))
    .docs[0] as Doc | undefined
  const n = Number(String(last?.number ?? 'PO-0').replace(/^PO-/, '')) || 0
  return `PO-${String(n + 1).padStart(4, '0')}`
}

const address = (name: string, label: string, condition?: (d: Doc) => boolean): Field => ({
  name,
  type: 'group',
  label,
  ...(condition ? { admin: { condition } } : {}),
  fields: [
    { name: 'name', type: 'text', label: 'Name or attention line' },
    { name: 'line1', type: 'text', label: 'Address' },
    { name: 'line2', type: 'text', label: 'Address, second line' },
    {
      type: 'row',
      fields: [
        { name: 'city', type: 'text', label: 'City', admin: { width: '40%' } },
        { name: 'region', type: 'text', label: 'State or region', admin: { width: '30%' } },
        { name: 'postalCode', type: 'text', label: 'Postal code', admin: { width: '30%' } },
      ],
    },
    { name: 'country', type: 'text', label: 'Country' },
  ],
})

/** Who's buying, per site: printed on purchase orders. One per site; nothing is hard-coded. */
export function settingsCollection(o: ResolvedRestock): CollectionConfig {
  const beforeChange: CollectionBeforeChangeHook = async ({ data, originalDoc, req }) => {
    const scope = o.scopeField ? idOf(data[o.scopeField] ?? originalDoc?.[o.scopeField]) : null
    const clash = await req.payload.find({
      collection: o.settings as CollectionSlug,
      where: { and: [...(originalDoc?.id ? [{ id: { not_equals: originalDoc.id } }] : []), ...(o.scopeField ? [{ [o.scopeField]: { equals: scope } }] : [])] },
      limit: 1,
      pagination: false,
      ...sys,
      req,
    })
    if (clash.docs.length) throw new RestockError('settingsTaken', 'Restock settings already exist here. Edit those instead.')
    return data
  }
  return {
    slug: o.settings,
    labels: { singular: 'Restock settings', plural: 'Restock settings' },
    admin: { group: o.adminGroup, useAsTitle: 'organizationName', description: 'Who is buying: printed on every purchase order.' },
    access: strictAccess(o),
    hooks: { beforeChange: [beforeChange, inScope(o)] },
    fields: [
      { name: 'organizationName', type: 'text', required: true, label: 'Organization name', admin: { description: 'As it should appear at the top of a purchase order.' } },
      address('shipTo', 'Ship to'),
      { name: 'billToSame', type: 'checkbox', defaultValue: true, label: 'Bill to the same address' },
      address('billTo', 'Bill to', (d) => d?.billToSame === false),
      {
        type: 'row',
        fields: [
          { name: 'contactName', type: 'text', label: 'Contact name', admin: { width: '34%' } },
          { name: 'contactEmail', type: 'email', label: 'Contact email', admin: { width: '33%' } },
          { name: 'contactPhone', type: 'text', label: 'Contact phone', admin: { width: '33%' } },
        ],
      },
      {
        name: 'paperSize',
        type: 'select',
        defaultValue: 'LETTER',
        label: 'Paper',
        options: [
          { label: 'US Letter', value: 'LETTER' },
          { label: 'A4', value: 'A4' },
        ],
      },
      { name: 'terms', type: 'textarea', label: 'Printed at the foot of every order', admin: { description: 'For example payment terms or delivery hours.' } },
    ],
  }
}

/**
 * Shipments by hand: only on an ordered order, never a tracker id or delivered time typed in, and a
 * shipment marked delivered gets its time and a history note. Stock never changes here.
 */
function applyShipmentRules(o: ResolvedRestock, data: Doc, originalDoc: Doc | undefined, to: string, req: PayloadRequest) {
  if (data.shipments === undefined) return
  const shipments = (data.shipments ?? []) as Doc[]
  if (shipments.length && !['ordered', 'partly-received', 'received'].includes(to)) throw new RestockError('shipments', 'Add tracking numbers once the order is placed.')
  const before = new Map(((originalDoc?.shipments ?? []) as Doc[]).map((sh) => [String(sh.id), sh]))
  const notes: string[] = []
  for (const sh of shipments) {
    const prev = sh.id ? before.get(String(sh.id)) : undefined
    sh.trackerId = prev?.trackerId ?? null
    sh.trackNote = prev?.trackNote ?? null
    sh.notifiedAt = prev?.notifiedAt ?? null
    sh.deliveredAt = prev?.deliveredAt ?? null
    if (prev && String(prev.trackingNumber) !== String(sh.trackingNumber)) {
      // A corrected number starts tracking afresh.
      sh.trackerId = null
      sh.trackNote = null
    }
    if (sh.status === 'delivered' && prev?.status !== 'delivered') {
      sh.deliveredAt = new Date().toISOString()
      notes.push(`Shipment ${sh.trackingNumber} marked delivered by hand; waiting for someone to confirm what arrived`)
    }
  }
  if (notes.length) data._shipmentNotes = notes
  void o
  void req
}
