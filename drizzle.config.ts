import { defineConfig } from 'drizzle-kit'

// `bun run db:generate` reads this and writes SQL migrations into drizzle/.
export default defineConfig({
  dialect: 'postgresql',
  schema: './src/storage/db/schema',
  out: './drizzle',
  // Only `drizzle-kit migrate` and `studio` connect; `generate` does not.
  dbCredentials: { url: process.env.DATABASE_URL ?? '' },
  strict: true,
  verbose: true,
})
