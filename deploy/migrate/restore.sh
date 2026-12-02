#!/usr/bin/env bash
# Restores a Supabase dump into the VPS database (Phase 5 rehearsal, Phase 8 cutover).
# Usage (as deploy): bash restore.sh app-XXXX.dump auth-XXXX.dump
#   app dump : pg_dump -Fc -n erp -n student -n placement -n ranking -n company -n ops -n files -n public
#   auth dump: pg_dump -Fc --data-only -n auth --exclude-table-data=auth.schema_migrations
# Replaces the app schemas and login accounts; GoTrue/Storage schemas stay.
set -euo pipefail
APP_DUMP=$1 AUTH_DUMP=$2
W=$(sudo -u postgres mktemp -d)
trap 'sudo rm -rf "$W"' EXIT
sudo install -o postgres -m 600 "$APP_DUMP" "$W/app.dump"
sudo install -o postgres -m 600 "$AUTH_DUMP" "$W/auth.dump"
psql_su() { sudo -u postgres psql -X -q -d dsu -v ON_ERROR_STOP=1 "$@"; }

echo "--- 1. drop previous copies of the app schemas"
psql_su <<'SQL'
DROP SCHEMA IF EXISTS erp, student, placement, ranking, company, ops, files CASCADE;
-- public keeps its extensions' objects; drop only functions the app created.
DO $$ DECLARE f record; BEGIN
  FOR f IN SELECT p.oid::regprocedure AS sig FROM pg_proc p
           JOIN pg_namespace n ON n.oid = p.pronamespace
           LEFT JOIN pg_depend d ON d.objid = p.oid AND d.deptype = 'e'
           WHERE n.nspname = 'public' AND d.objid IS NULL LOOP
    EXECUTE 'DROP FUNCTION ' || f.sig || ' CASCADE';
  END LOOP; END $$;
SQL

echo "--- 2. login accounts (replace everything except GoTrue's migration history)"
psql_su <<'SQL'
DO $$ DECLARE t text; BEGIN
  SELECT string_agg(format('auth.%I', tablename), ', ') INTO t
  FROM pg_tables WHERE schemaname = 'auth' AND tablename <> 'schema_migrations';
  EXECUTE 'TRUNCATE ' || t || ' CASCADE';
END $$;
SQL
sudo -u postgres pg_restore -d dsu --data-only --disable-triggers --single-transaction --exit-on-error "$W/auth.dump"

echo "--- 3. app schemas (all or nothing)"
# 'public' already exists here (PostgreSQL creates it), so skip that one entry.
sudo -u postgres pg_restore -l "$W/app.dump" | grep -vE 'SCHEMA - public |COMMENT - SCHEMA public' | sudo -u postgres tee "$W/app.list" >/dev/null
sudo -u postgres pg_restore -d dsu -L "$W/app.list" --single-transaction --exit-on-error "$W/app.dump"

echo "--- 4. refresh planner statistics"
psql_su -c 'ANALYZE;'
echo "Restore complete."
