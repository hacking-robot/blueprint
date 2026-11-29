-- Extensions the service relies on (architecture, D-07).
-- vector:      vector columns and indexes; required.
-- unaccent:    accent-insensitive text search.
-- pg_trgm:     similarity and trigram indexes.
CREATE EXTENSION IF NOT EXISTS vector;
CREATE EXTENSION IF NOT EXISTS unaccent;
CREATE EXTENSION IF NOT EXISTS pg_trgm;
