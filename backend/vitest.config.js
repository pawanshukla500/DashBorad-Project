import { defineConfig } from 'vitest/config';

// The real-PostgreSQL files share one database and create/drop their own schemas; a catalog read
// (pg_indexes) in one file can hit an index another file is dropping ("could not open relation with
// OID"). Run files one at a time whenever the database URL is set; otherwise stay fully parallel.
export default defineConfig({
  test: { fileParallelism: !process.env.RATECARD_TEST_DATABASE_URL },
});
