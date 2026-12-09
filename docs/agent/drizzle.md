# Drizzle and Postgres

The [drizzle-persistence check](checks/drizzle-persistence.md) reviews this page.

## Durable invariants

### Put invariants in the schema

- Give a durable fact one authoritative record. Derive summaries on read or update the projection in the source transaction, because independent writes can disagree. Use a pointer or a partial unique constraint when exactly one row may be current.
- Put same-tenant and same-aggregate references in composite foreign keys backed by unique targets, because a filter in one caller cannot protect every write. Keep [authority checks](review.md#server-boundaries) on reads and writes, because the constraint only protects the relationship.

- Use canonical eligible records for reference-backed values and validate the selected key on the server, because free text can break joins and a picker cannot enforce eligibility.

### Fence durable transitions

- Commit state, audit and outbox writes together when they describe one outcome, because a partial commit can announce a transition that never happened.
- Claim work and persist intent in a short transaction before external I/O, because holding locks across a network call blocks other writers without making the provider call atomic.
- Lock the affected row and check the expected state or revision and the live lease or token together at the terminal write, because a worker can finish with a valid lease for an obsolete revision. Use a unique key for durable deduplication so concurrent retries cannot both win.

### Generate and inspect migrations

- Generate migrations from the schema and inspect the SQL, because valid schema declarations can still generate invalid rollout order. Apply the full pending batch to a disposable database with the deployment migration runner. Keep the fix in the schema or generator so the next diff can reproduce it.
- Stage composite-key changes in dependency order, because a foreign key needs its unique target and blocks dropping that target while it exists. Commit new enum values before a generated expression references them, because Postgres cannot use an uncommitted enum value there. Verify the commit boundary with the deployment runner, since separate migration files can share a transaction. Use immutable expressions and provision required extensions first so the generated SQL can run.

## Queries

These rules keep queries fast as data grows. Each product's docs own its facts: tables, indexes, tenant columns and row counts. Examples use illustrative tables.

### One round trip per read

Fetch related rows with a join or one batched query, because a query inside a loop costs a round trip per row and grows with the data.

```ts
// ✗ one query per report
for (const report of reports)
    report.cases = await db
        .select({ title: cases.title, outcome: cases.outcome })
        .from(cases)
        .where(eq(cases.reportId, report.id));

// ✓ one query for every report
const rows = await db
    .select({
        reportId: cases.reportId,
        title: cases.title,
        outcome: cases.outcome,
    })
    .from(cases)
    .where(
        inArray(
            cases.reportId,
            reports.map((report) => report.id),
        ),
    );
```

### Select only the columns the caller uses

Name the columns, because `select()` reads every column, including large JSON and text the page never shows.

```ts
// ✗ every column
await db.select().from(users);

// ✓ what the list renders
await db.select({ id: users.id, name: users.name }).from(users);
```

### Keyset pagination for lists that grow

Page by the sort key and a unique tiebreaker, because `OFFSET` reads and discards every skipped row, so later pages slow down, and rows shift between pages when new ones arrive.

```ts
// ✗ page 400 reads 20,000 rows to return 50
.orderBy(desc(orders.createdAt)).limit(50).offset(page * 50);

// ✓ continue after the last row the caller saw
.where(
    or(
        lt(orders.createdAt, cursor.createdAt),
        and(eq(orders.createdAt, cursor.createdAt), lt(orders.id, cursor.id)),
    ),
)
.orderBy(desc(orders.createdAt), desc(orders.id))
.limit(50);
```

### An index for each hot query

Give each hot query an index whose columns match its filter, then its sort, and declare it in the schema next to the table, because Postgres sorts or scans the whole table otherwise. A generated migration then carries the index with the table.

```ts
// ✗ the list filters by tenant and sorts by time with no matching index
export const orders = pgTable("orders", { id, tenantId, createdAt });

// ✓
export const orders = pgTable("orders", { id, tenantId, createdAt }, (table) => [
    index("orders_tenant_created").on(
        table.tenantId,
        table.createdAt.desc(),
        table.id.desc(),
    ),
]);
```

### Atomic writes

Put the guard in the write's condition and check the returned rows, because a read followed by a write lets a concurrent request change the row in between. Use `ON CONFLICT` for upserts.

```ts
// ✗ two requests can both read "open" and both close the order
const [order] = await db
    .select({ status: orders.status })
    .from(orders)
    .where(eq(orders.id, id));
if (order.status === "open")
    await db.update(orders).set({ status: "closed" }).where(eq(orders.id, id));

// ✓ the database decides; an empty result means the guard failed
const closed = await db
    .update(orders)
    .set({ status: "closed" })
    .where(and(eq(orders.id, id), eq(orders.status, "open")))
    .returning({ id: orders.id });

// ✓ upsert
await db
    .insert(counters)
    .values({ key, count: 1 })
    .onConflictDoUpdate({
        target: counters.key,
        set: { count: sql`${counters.count} + 1` },
    });
```

### A fixed lock order and short transactions

Lock rows in one fixed order, such as by primary key, because two transactions that lock the same rows in opposite orders deadlock. Keep a transaction to its reads and writes, and do external I/O outside it, as in [Fence durable transitions](#fence-durable-transitions).

```ts
// ✗ locks follow argument order, so two opposite transfers deadlock
await tx
    .select({ id: accounts.id })
    .from(accounts)
    .where(eq(accounts.id, from))
    .for("update");
await tx
    .select({ id: accounts.id })
    .from(accounts)
    .where(eq(accounts.id, to))
    .for("update");

// ✓ one statement locks both rows in id order
await tx
    .select({ id: accounts.id })
    .from(accounts)
    .where(inArray(accounts.id, [from, to]))
    .orderBy(accounts.id)
    .for("update");
```

### The tenant scope on every query

Filter by the tenant on every query that touches tenant data, joins and subqueries included, because an ID alone reaches another tenant's row. The [server boundaries](review.md#server-boundaries) cover authority on top of this filter.

```ts
// ✗ any tenant's invoice with this id
await db
    .select({ id: invoices.id, total: invoices.total })
    .from(invoices)
    .where(eq(invoices.id, id));

// ✓
await db
    .select({ id: invoices.id, total: invoices.total })
    .from(invoices)
    .where(and(eq(invoices.tenantId, tenantId), eq(invoices.id, id)));
```

### Qualify outer columns in correlated access predicates

In correlated `sql` predicates, including subqueries and `EXISTS`, qualify outer columns explicitly with the outer table or alias and `sql.identifier`; never interpolate a bare column helper. Drizzle 0.45.2 strips table qualifiers from column helpers in single-table SELECT projections, so an inner column can shadow an outer reference and turn a tenant check into a tautology. Use the alias present in the query when the outer table is aliased.

In `db.query.<table>.findMany` and `findFirst`, reference only the main table's column helpers in `where`, because Drizzle 0.45.2 rewrites every column helper there to the main table's alias, including columns from other tables. Express cross-table conditions as an explicitly qualified `sql` subquery with `sql.identifier`, or use the query builder with an explicit join.

Render each access predicate in its consuming query with `.toSQL()` in a test and assert that every column reference in the predicate is table-qualified. Cover single-table SELECT projections and every filter context where the predicate is used, including `db.query`, because the rendering context changes qualification. Check that each qualifier names the intended table or alias, because a qualified reference can still bind to the wrong table.

```ts
// ✗ in a single-table SELECT projection, the outer reference becomes "practice_id"
const wrong = sql`exists (
    select 1 from grants as g where g.practice_id = ${matters.practiceId}
)`;

// ✓ the outer reference stays "matters"."practice_id"
const allowed = sql`exists (
    select 1 from grants as g
    where g.practice_id = ${sql.identifier("matters")}.${sql.identifier("practice_id")}
)`;
const query = db.select({ allowed }).from(matters);
```

```ts
// ✗ db.query rewrites grants.practiceId to "matters"."practice_id"
db.query.matters.findMany({
    where: sql`exists (
        select 1 from grants where ${grants.practiceId} = ${matters.practiceId}
    )`,
});

// ✓ both references keep their intended qualifiers
const query = db.query.matters.findMany({
    where: sql`exists (
        select 1 from grants as g
        where ${sql.identifier("g")}.${sql.identifier("practice_id")}
            = ${sql.identifier("matters")}.${sql.identifier("practice_id")}
    )`,
});
```

### Read the plan before calling a query fast

Run `EXPLAIN (ANALYZE, BUFFERS)` on a database seeded with realistic row counts before calling a query fast, because a query that is quick on a few dev rows can still scan or sort the whole table. Check that the plan uses the intended index and has no sequential scan or full sort on a large table.

```ts
// ✗ timing the query against a dev table of 20 rows
// ✓ read the plan Postgres runs at production scale
const { sql: text, params } = listOrders(tenantId).toSQL();
const plan = await pool.query(`explain (analyze, buffers) ${text}`, params);
```

### Pin query-count budgets

Assert the statement count on list and detail paths with `test-db`'s [query recorder](../../packages/test-db/README.md#query-counts), because a test that checks only the result stays green when an N+1 slips in. Set the budget to the count the path needs today.

```ts
// ✗ checks the rows, not how many queries produced them
Effect.gen(function* () {
    expect(yield* listOrders(tenantId)).toHaveLength(3);
});

// ✓ pass recorder.logger as Drizzle's logger; an extra query per row turns this red
Effect.gen(function* () {
    const { value, queries } = yield* recorder.measure(listOrders(tenantId));
    expect(value).toHaveLength(3);
    expect(queries).toBe(1);
});
```
