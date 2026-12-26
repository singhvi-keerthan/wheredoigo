// The Neon client's shape over an in-process Postgres, so tests run the real
// SQL. Queries are lazy, as Neon's are, so a transaction can take a list.
import { PGlite } from "@electric-sql/pglite";

// One database per test file, kept when a test reloads the app's modules to
// start "another server" on it.
const shared = globalThis as { testPg?: PGlite };
export const pg = (shared.testPg ??= new PGlite());

interface Query extends PromiseLike<unknown[]> {
  text: string;
  values: unknown[];
}

export function neon() {
  const sql = (strings: TemplateStringsArray, ...values: unknown[]): Query => {
    const text = strings.reduce((all, part, i) => `${all}$${i}${part}`);
    const run = async () => (await pg.query(text, values)).rows;
    return { text, values, then: (ok, fail) => run().then(ok, fail) };
  };
  return Object.assign(sql, {
    transaction: (list: Query[]) =>
      pg.transaction(async (tx) => {
        const out: unknown[][] = [];
        for (const q of list) out.push((await tx.query(q.text, q.values)).rows);
        return out;
      }),
  });
}
