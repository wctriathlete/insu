/**
 * In-memory stand-in for the Supabase/PostgREST query builder, for code that
 * talks to the DB through `db.from(table)` chains.
 *
 * Hand-built mock chains only check that a method was called, so they passed
 * while production rejected every recurring-position update (the
 * 'knocked_out' CHECK violation). This fake keeps real rows and enforces the
 * constraints that matter to settlement: hedger_positions.status CHECK, the
 * partial unique index on payouts(hedger_position_id, trigger_day), and the
 * PostgREST 1000-row response cap.
 */

type Row = Record<string, unknown>
type Filter = (row: Row) => boolean
type DbError = { message: string; code?: string }

export const POSTGREST_MAX_ROWS = 1000

const CHECKS: Record<string, Record<string, string[]>> = {
  hedger_positions: {
    status: ['pending_payment', 'active', 'paid_out', 'expired', 'cancelled'],
  },
}

let idSeq = 0
function newId(table: string): string {
  idSeq++
  return `${table}-${idSeq}`
}

export class FakeDb {
  tables: Record<string, Row[]> = {}
  /** Every write, in order — for asserting sequencing across tables. */
  log: Array<{ op: 'insert' | 'update' | 'delete'; table: string; row: Row }> = []

  constructor(seed: Record<string, Row[]> = {}) {
    for (const [table, rows] of Object.entries(seed)) {
      this.tables[table] = rows.map((r) => ({ ...r }))
    }
  }

  rows(table: string): Row[] {
    return (this.tables[table] ??= [])
  }

  from(table: string) {
    return new Query(this, table)
  }

  /** Validate a row against the CHECK and unique constraints. */
  violation(table: string, row: Row, selfId?: unknown): DbError | null {
    for (const [col, allowed] of Object.entries(CHECKS[table] ?? {})) {
      if (row[col] !== undefined && !allowed.includes(row[col] as string)) {
        return { message: `new row for relation "${table}" violates check constraint "${table}_${col}_check"`, code: '23514' }
      }
    }
    if (table === 'payouts' && row.trigger_day != null && row.status !== 'failed') {
      const dup = this.rows('payouts').some((p) =>
        p.id !== selfId &&
        p.hedger_position_id === row.hedger_position_id &&
        p.trigger_day === row.trigger_day &&
        p.status !== 'failed')
      if (dup) return { message: 'duplicate key value violates unique constraint "payouts_position_day_uniq"', code: '23505' }
    }
    return null
  }
}

function cmp(a: unknown, b: unknown): number {
  if (a === b) return 0
  if (a == null) return -1
  if (b == null) return 1
  return (a as number | string) < (b as number | string) ? -1 : 1
}

class Query implements PromiseLike<{ data: unknown; error: DbError | null; count?: number | null }> {
  private filters: Filter[] = []
  private orders: Array<{ col: string; asc: boolean }> = []
  private rangeFrom = 0
  private rangeTo: number | null = null
  private op: 'select' | 'insert' | 'update' | 'delete' | 'upsert' = 'select'
  private conflictCol = 'id'
  private payload: Row | Row[] | null = null
  private returning = false
  private countMode = false
  private headOnly = false
  private mode: 'many' | 'single' | 'maybeSingle' = 'many'

  constructor(private db: FakeDb, private table: string) {}

  select(_cols?: string, opts?: { count?: string; head?: boolean }) {
    if (this.op === 'select') {
      this.countMode = !!opts?.count
      this.headOnly = !!opts?.head
    } else {
      this.returning = true
    }
    return this
  }
  insert(payload: Row | Row[]) { this.op = 'insert'; this.payload = payload; return this }
  update(payload: Row) { this.op = 'update'; this.payload = payload; return this }
  upsert(payload: Row, opts?: { onConflict?: string }) { this.op = 'upsert'; this.payload = payload; this.conflictCol = opts?.onConflict ?? 'id'; return this }
  delete() { this.op = 'delete'; return this }

  eq(col: string, v: unknown) { this.filters.push((r) => r[col] === v); return this }
  neq(col: string, v: unknown) { this.filters.push((r) => r[col] !== v); return this }
  in(col: string, vs: unknown[]) { this.filters.push((r) => vs.includes(r[col])); return this }
  is(col: string, v: unknown) { this.filters.push((r) => (r[col] ?? null) === v); return this }
  lt(col: string, v: unknown) { this.filters.push((r) => r[col] != null && cmp(r[col], v) < 0); return this }
  lte(col: string, v: unknown) { this.filters.push((r) => r[col] != null && cmp(r[col], v) <= 0); return this }
  gt(col: string, v: unknown) { this.filters.push((r) => r[col] != null && cmp(r[col], v) > 0); return this }
  gte(col: string, v: unknown) { this.filters.push((r) => r[col] != null && cmp(r[col], v) >= 0); return this }
  order(col: string, opts?: { ascending?: boolean }) { this.orders.push({ col, asc: opts?.ascending !== false }); return this }
  range(from: number, to: number) { this.rangeFrom = from; this.rangeTo = to; return this }
  limit(n: number) { this.rangeTo = this.rangeFrom + n - 1; return this }
  single() { this.mode = 'single'; return this }
  maybeSingle() { this.mode = 'maybeSingle'; return this }

  then<A = unknown, B = never>(
    onFulfilled?: ((v: { data: unknown; error: DbError | null; count?: number | null }) => A | PromiseLike<A>) | null,
    onRejected?: ((e: unknown) => B | PromiseLike<B>) | null,
  ): PromiseLike<A | B> {
    return Promise.resolve().then(() => this.execute()).then(onFulfilled, onRejected)
  }

  private matching(): Row[] {
    return this.db.rows(this.table).filter((r) => this.filters.every((f) => f(r)))
  }

  private shape(rows: Row[]): { data: unknown; error: DbError | null } {
    if (this.mode === 'many') return { data: rows, error: null }
    if (rows.length === 1) return { data: rows[0], error: null }
    if (rows.length === 0 && this.mode === 'maybeSingle') return { data: null, error: null }
    return { data: null, error: { message: `JSON object requested, ${rows.length} rows returned`, code: 'PGRST116' } }
  }

  private execute(): { data: unknown; error: DbError | null; count?: number | null } {
    const rows = this.db.rows(this.table)

    if (this.op === 'insert') {
      const input = Array.isArray(this.payload) ? this.payload : [this.payload as Row]
      const created: Row[] = []
      for (const r of input) {
        const row: Row = { id: newId(this.table), ...r }
        const err = this.db.violation(this.table, row)
        if (err) return { data: null, error: err }
        created.push(row)
      }
      for (const row of created) {
        rows.push(row)
        this.db.log.push({ op: 'insert', table: this.table, row: { ...row } })
      }
      return this.returning ? this.shape(created.map((r) => ({ ...r }))) : { data: null, error: null }
    }

    if (this.op === 'upsert') {
      const row = this.payload as Row
      const existing = rows.find((r) => r[this.conflictCol] === row[this.conflictCol])
      const next = existing ? { ...existing, ...row } : { id: newId(this.table), ...row }
      const err = this.db.violation(this.table, next, existing?.id)
      if (err) return { data: null, error: err }
      if (existing) Object.assign(existing, row)
      else rows.push(next)
      this.db.log.push({ op: existing ? 'update' : 'insert', table: this.table, row: { ...next } })
      return { data: null, error: null }
    }

    if (this.op === 'update') {
      const targets = this.matching()
      // Postgres applies the statement atomically: one bad row rejects all.
      for (const t of targets) {
        const err = this.db.violation(this.table, { ...t, ...(this.payload as Row) }, t.id)
        if (err) return { data: null, error: err }
      }
      for (const t of targets) {
        Object.assign(t, this.payload)
        this.db.log.push({ op: 'update', table: this.table, row: { ...t } })
      }
      return this.returning ? this.shape(targets.map((r) => ({ ...r }))) : { data: null, error: null }
    }

    if (this.op === 'delete') {
      const targets = new Set(this.matching())
      this.db.tables[this.table] = rows.filter((r) => !targets.has(r))
      for (const t of targets) this.db.log.push({ op: 'delete', table: this.table, row: { ...t } })
      return { data: null, error: null }
    }

    let result = this.matching()
    for (const o of [...this.orders].reverse()) {
      result = [...result].sort((a, b) => (o.asc ? 1 : -1) * cmp(a[o.col], b[o.col]))
    }
    const total = result.length
    const to = Math.min(this.rangeTo ?? Infinity, this.rangeFrom + POSTGREST_MAX_ROWS - 1)
    result = result.slice(this.rangeFrom, to + 1).map((r) => ({ ...r }))
    if (this.headOnly) return { data: null, error: null, count: total }
    return { ...this.shape(result), count: this.countMode ? total : null }
  }
}

/** Minimal Stripe stand-in covering what settlement and checkout use. */
export function fakeStripe(opts: { failBalance?: boolean } = {}) {
  let n = 0
  const balanceCalls: Array<{ customerId: string; amount: number }> = []
  return {
    balanceCalls,
    customers: {
      create: async () => ({ id: `cus_new_${++n}` }),
      createBalanceTransaction: async (customerId: string, params: { amount: number; currency: string }) => {
        if (opts.failBalance) throw new Error('Stripe network error')
        balanceCalls.push({ customerId, amount: params.amount })
        return { id: `txn_${++n}` }
      },
    },
  }
}
