import type { CollectionSlug, Payload } from 'payload'

import type { ID } from './types.js'
import { asInternal, idOf, num, restockOf, RestockError, round, sys, transaction, userID, type Doc, type Req } from './util.js'

export type ReceiveLine = {
  /** The line's position on the order (0 first), or its supplier item. */
  line?: number
  item?: ID
  /** Whole packs that arrived. */
  packs: number
  lotNumber?: string | null
  expiresOn?: string | null
}

export type ReceiveResult = {
  status: 'partly-received' | 'received'
  received: { sku: string; packs: number; stock: { item: ID; quantity: number; unit: string } | null }[]
}

const RECEIVABLE = ['ordered', 'partly-received']

/**
 * Record what arrived on an order, in one transaction. With Kitting, each line linked to a supply
 * adds stock there as a `received` movement (with its lot and use-by date), so Kitting's checks,
 * lots and alerts all apply. More than was ordered is refused; the order becomes partly received or
 * received.
 */
export async function receiveOrder(payload: Payload, orderID: ID, lines: ReceiveLine[], options: { req?: Req; note?: string } = {}): Promise<ReceiveResult> {
  const o = restockOf(payload)
  if (!lines.length) throw new RestockError('noLines', 'Say what arrived.')
  return transaction(payload, options.req, async (req) => {
    const read = async () => (await payload.findByID({ collection: o.orders as CollectionSlug, id: orderID, ...sys, joins: false, disableErrors: true, req })) as Doc | null
    const receivable = (order: Doc | null): Doc => {
      if (!order) throw new RestockError('notFound', 'That order doesn’t exist.', 404)
      if (!RECEIVABLE.includes(order.status)) throw new RestockError('status', `Only ordered orders can be received; ${order.number} is ${order.status}.`)
      return order
    }
    // Claim the order before reading what's left, and again when recording the new counts, so two receipts of one
    // order can't both count the same packs.
    const first = receivable(await read())
    const claimedAt = await claim(payload, o.orders, first, req)
    let claimedAgain: string | null = null
    let before: number[] = []
    const added: number[] = []
    // The counts are written with the lines as the database stores them (every locale), changing only `receivedPacks`.
    const storedLines = async (counts: number[]) => {
      const raw = (await payload.db.findOne({ collection: o.orders as CollectionSlug, where: { id: { equals: orderID } }, req })) as Doc | null
      const rows = (raw?.lines ?? []) as Doc[]
      if (rows.length !== counts.length) throw busy(first)
      return rows.map((l, i) => ({ ...l, receivedPacks: counts[i] }))
    }
    try {
      const order = receivable(await read())
      if (claimedAt) order.updatedAt = claimedAt
      const orderLines: Doc[] = ((order.lines ?? []) as Doc[]).map((l) => ({ ...l, item: idOf(l.item), receivedPacks: num(l.receivedPacks) ?? 0 }))
      const kitting = o.kitting ? (payload.config.custom?.kitting as { movements: string; items: string } | undefined) : undefined
      const result: ReceiveResult = { status: 'received', received: [] }
      // Every line is checked before anything is written, so a refused line leaves no stock behind even without transactions.
      before = orderLines.map((l) => l.receivedPacks as number)
      added.push(...before)
      const movements: { data: Doc; index: number; packs: number }[] = []
      for (const r of lines) {
        const index = r.line ?? orderLines.findIndex((l) => String(l.item) === String(r.item))
        const line = orderLines[index]
        if (!line) throw new RestockError('line', 'That line isn’t on this order.')
        if (!(Number.isInteger(r.packs) && r.packs > 0)) throw new RestockError('packs', 'Receive a whole number of packs, 1 or more.')
        const item = (await payload.findByID({ collection: o.items as CollectionSlug, id: line.item!, ...sys, joins: false, disableErrors: true, req })) as Doc | null
        if (!item) throw new RestockError('lineItem', 'An item on this order no longer exists.')
        const left = (num(line.packs) ?? 0) - line.receivedPacks
        if (r.packs > left) throw new RestockError('tooMany', `${item.sku}: ${left} pack${left === 1 ? '' : 's'} still to come, not ${r.packs}. Record extra stock in your stock system instead.`)
        line.receivedPacks += r.packs
        let stock: ReceiveResult['received'][number]['stock'] = null
        const supply = idOf(item.kittingItem)
        if (kitting && supply !== null) {
          const s = (await payload.findByID({ collection: kitting.items as CollectionSlug, id: supply, ...sys, joins: false, disableErrors: true, req })) as Doc | null
          if (!s) throw new RestockError('supply', `${item.sku} is linked to a supply that no longer exists.`)
          // Lot-tracked supplies (reagents): a person gives the lot and use-by; Restock never invents them.
          if (s.trackLots) {
            if (!String(r.lotNumber ?? '').trim()) throw new RestockError('lotRequired', `${item.sku}: give the lot number printed on what arrived.`)
            if (!r.expiresOn && !(num(s.shelfLifeDays) !== null)) throw new RestockError('expiryRequired', `${item.sku}: give the use-by date printed on what arrived.`)
          }
          const quantity = round(r.packs * ((num(item.packSize) ?? 1) || 1))
          movements.push({ index, packs: r.packs, data: {
            item: supply,
            kind: 'received',
            quantity,
            unit: s.unit,
            lotNumber: r.lotNumber || undefined,
            expiresOn: r.expiresOn || undefined,
            reference: [order.number, order.orderReference].filter(Boolean).join(' / '),
            reason: `Received on ${order.number} (${r.packs} × ${item.sku})`,
          } })
          stock = { item: supply, quantity, unit: String(s.unit) }
        }
        result.received.push({ sku: String(item.sku), packs: r.packs, stock })
      }
      // Through Kitting's own movements: its access check (for a signed-in person), lots and alerts apply.
      claimedAgain = await claim(payload, o.orders, order, req, { lines: await storedLines(orderLines.map((l) => l.receivedPacks as number)) })
      for (const m of movements) {
        await payload.create({ collection: kitting!.movements as CollectionSlug, data: m.data as never, ...sys, req })
        added[m.index]! += m.packs
      }
      const done = orderLines.every((l) => l.receivedPacks >= (num(l.packs) ?? 0))
      result.status = done ? 'received' : 'partly-received'
      const by = userID(o, req)
      const history = [
        ...((order.history ?? []) as Doc[]),
        { at: new Date().toISOString(), by, from: order.status, to: result.status, note: [`Received ${result.received.map((x) => `${x.packs} × ${x.sku}`).join(', ')}`, options.note].filter(Boolean).join('. ') },
      ]
      await asInternal(req, (own) =>
        payload.update({
          collection: o.orders as CollectionSlug,
          id: order.id,
          data: { status: result.status, lines: orderLines, history } as never,
          ...sys,
          req: own,
        }),
      )
      return result
    } catch (error) {
      // A transaction undoes everything by itself. Without one (Payload may leave a pending `transactionID` that
      // resolves to nothing), put the order back as far as nothing else has changed it since: the counts to what was
      // really added, and `updatedAt` as it was when nothing was.
      if (!(await req.transactionID) && claimedAt) {
        const unchanged = added.every((n, i) => n === before[i])
        const to = unchanged ? first.updatedAt : undefined
        await (claimedAgain
          ? storedLines(added).then((lines) => claim(payload, o.orders, { ...first, updatedAt: claimedAgain }, req, { lines }, to))
          : claim(payload, o.orders, { ...first, updatedAt: claimedAt }, req, {}, first.updatedAt)
        ).catch(() => undefined)
      }
      throw error
    }
  })
}

/** Does this order have lines whose supply tracks lots (so a person must give lot and use-by)? */
export async function linesNeedingLots(payload: Payload, orderID: ID, req: Req = {}): Promise<number[]> {
  const o = restockOf(payload)
  const kitting = o.kitting ? (payload.config.custom?.kitting as { items: string } | undefined) : undefined
  if (!kitting) return []
  const order = (await payload.findByID({ collection: o.orders as CollectionSlug, id: orderID, ...sys, joins: false, disableErrors: true, req })) as Doc | null
  const out: number[] = []
  for (const [i, l] of (((order?.lines ?? []) as Doc[]).entries())) {
    const item = (await payload.findByID({ collection: o.items as CollectionSlug, id: idOf(l.item)!, ...sys, joins: false, disableErrors: true, req })) as Doc | null
    const supply = item && idOf(item.kittingItem) !== null ? ((await payload.findByID({ collection: kitting.items as CollectionSlug, id: idOf(item.kittingItem)!, ...sys, joins: false, disableErrors: true, req })) as Doc | null) : null
    if (supply?.trackLots) out.push(i)
  }
  return out
}

/**
 * "Received: add supplies": everything still to come, in one go, recorded as this person's
 * receipt. Refused when any line needs a lot and use-by: those go through the receive form.
 */
export async function receiveInFull(payload: Payload, orderID: ID, options: { req?: Req; note?: string } = {}): Promise<ReceiveResult> {
  const o = restockOf(payload)
  return transaction(payload, options.req, async (req) => {
    if ((await linesNeedingLots(payload, orderID, req)).length) throw new RestockError('lotsNeeded', 'Some items need their lot number and use-by date. Use the receive form.')
    const order = (await payload.findByID({ collection: o.orders as CollectionSlug, id: orderID, ...sys, joins: false, disableErrors: true, req })) as Doc | null
    if (!order) throw new RestockError('notFound', 'That order doesn’t exist.', 404)
    const lines = ((order.lines ?? []) as Doc[]).flatMap((l, i) => {
      const left = (num(l.packs) ?? 0) - (num(l.receivedPacks) ?? 0)
      return left > 0 ? [{ line: i, packs: left }] : []
    })
    if (!lines.length) throw new RestockError('nothingLeft', `Everything on ${order.number} has already been received.`)
    return receiveOrder(payload, orderID, lines, { req, note: options.note ?? 'Received in full' })
  })
}

const busy = (order: Doc) => new RestockError('busy', `${order.number} was just changed by someone else. Check it and try again.`, 409)

/**
 * Claim an order for this receipt: a write that succeeds only while the order's `updatedAt` is as it was read, and
 * returns the new `updatedAt` (`to`, when given). A receipt that loses the claim is refused, and the person can try
 * again once the other one is saved.
 */
async function claim(payload: Payload, collection: string, order: Doc, req: Req, data: Doc = {}, to?: unknown): Promise<string | null> {
  const seen = typeof order.updatedAt === 'string' || order.updatedAt instanceof Date ? new Date(order.updatedAt) : null
  // A collection without timestamps has nothing to claim on; it keeps working as before.
  if (!seen || Number.isNaN(seen.getTime())) return null
  const stamp = to === undefined ? new Date(Math.max(Date.now(), seen.getTime() + 1)).toISOString() : new Date(to as string).toISOString()
  let claimed: unknown
  try {
    claimed = await payload.db.updateOne({
      collection: collection as CollectionSlug,
      where: { and: [{ id: { equals: order.id } }, { updatedAt: { equals: seen.toISOString() } }] },
      data: { ...data, updatedAt: stamp },
      req,
    })
  } catch (error) {
    // Another transaction wrote the order first (MongoDB's write conflict).
    if ((error as { code?: number })?.code === 112 || (error as { errorLabels?: string[] })?.errorLabels?.includes?.('TransientTransactionError')) throw busy(order)
    throw error
  }
  if (!claimed) throw busy(order)
  return stamp
}
