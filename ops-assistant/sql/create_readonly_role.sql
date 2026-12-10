/*
  # Create Read-Only Postgres Role for Survey-Route Ops Assistant

  Run this once in the Supabase SQL Editor (or via psql as postgres),
  replacing `REPLACE_WITH_STRONG_RANDOM_PASSWORD` with a generated 32+ char
  password, then store the resulting connection string in:
    /opt/survey-route-ops/env/readonly.env  ->  SUPABASE_READONLY_DB_URL

  Because this role ONLY has SELECT privileges, even a bug or prompt injection
  in normal mode cannot INSERT, UPDATE, DELETE, or DROP any data.
*/

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'sr_ops_readonly') THEN
    CREATE ROLE sr_ops_readonly
      LOGIN
      PASSWORD 'REPLACE_WITH_STRONG_RANDOM_PASSWORD'
      NOSUPERUSER
      NOCREATEDB
      NOCREATEROLE
      NOINHERIT
      NOREPLICATION;
  ELSE
    ALTER ROLE sr_ops_readonly
      WITH LOGIN PASSWORD 'REPLACE_WITH_STRONG_RANDOM_PASSWORD';
  END IF;
END
$$;

-- Allow connecting to the database and reading all current + future public tables
GRANT CONNECT ON DATABASE postgres TO sr_ops_readonly;
GRANT USAGE ON SCHEMA public TO sr_ops_readonly;
GRANT SELECT ON ALL TABLES IN SCHEMA public TO sr_ops_readonly;
ALTER DEFAULT PRIVILEGES IN SCHEMA public
  GRANT SELECT ON TABLES TO sr_ops_readonly;

-- Enforce read-only transactions and a 10-second statement timeout at the role level
ALTER ROLE sr_ops_readonly SET default_transaction_read_only = on;
ALTER ROLE sr_ops_readonly SET statement_timeout = '10s';
