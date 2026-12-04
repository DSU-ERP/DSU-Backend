#!/usr/bin/env bash
# Phase 2: PostgreSQL 17 + PgBouncer on the DSU ERP VPS. Safe to re-run.
# Run as root from the folder containing postgresql.conf and pgbouncer.ini.
# Generated passwords go to /srv/dsu/app/secrets/db.env (mode 600) and are never printed.
set -euo pipefail
export DEBIAN_FRONTEND=noninteractive
cd "$(dirname "$0")"
log() { printf '\n==> %s\n' "$*"; }
[ "$(id -u)" -eq 0 ] || { echo "Run as root"; exit 1; }

PG=17
CONF_DIR=/etc/postgresql/$PG/main
SECRETS=/srv/dsu/app/secrets/db.env
NET=dsu NET_SUBNET=172.30.0.0/24 NET_GW=172.30.0.1

log "1. Private Docker network the containers use to reach the database"
docker network inspect "$NET" >/dev/null 2>&1 || docker network create \
  --subnet "$NET_SUBNET" --gateway "$NET_GW" \
  -o com.docker.network.bridge.name=br-dsu "$NET" >/dev/null
# Let Postgres/PgBouncer bind to the gateway IP even if the bridge comes up later.
echo 'net.ipv4.ip_nonlocal_bind = 1' > /etc/sysctl.d/98-dsu-bind.conf
sysctl -q --system
# Containers on that network may reach 5432/6432; the internet still may not.
ufw allow in on br-dsu from "$NET_SUBNET" to any port 5432 proto tcp comment 'postgres from docker' >/dev/null
ufw allow in on br-dsu from "$NET_SUBNET" to any port 6432 proto tcp comment 'pgbouncer from docker' >/dev/null
ufw allow in on br-dsu from "$NET_SUBNET" to any port 9100 proto tcp comment 'node-exporter from docker' >/dev/null

log "2. Install PostgreSQL $PG and PgBouncer (official PGDG repository)"
if ! dpkg -s "postgresql-$PG" >/dev/null 2>&1; then
  apt-get -y -q install postgresql-common
  /usr/share/postgresql-common/pgdg/apt.postgresql.org.sh -y >/dev/null
  apt-get -y -q install "postgresql-$PG" pgbouncer
fi

log "3. Tuning and access rules"
install -m 644 -o postgres -g postgres postgresql.conf "$CONF_DIR/conf.d/10-dsu.conf"
cat > "$CONF_DIR/pg_hba.conf" <<EOF
# TYPE  DATABASE  USER      ADDRESS           METHOD
local   all       postgres                    peer
local   all       all                         scram-sha-256
host    all       all       127.0.0.1/32      scram-sha-256
host    dsu       all       $NET_SUBNET    scram-sha-256
EOF
chown postgres:postgres "$CONF_DIR/pg_hba.conf"; chmod 640 "$CONF_DIR/pg_hba.conf"
mkdir -p /etc/systemd/system/postgresql@.service.d
cat > /etc/systemd/system/postgresql@.service.d/dsu.conf <<'EOF'
[Unit]
After=docker.service network-online.target
[Service]
LimitNOFILE=65535
EOF
# GoTrue and Storage hold pooled connections that die when Postgres restarts
# (unattended security updates restart it) and do not reconnect by themselves.
# This unit is part of Postgres: every Postgres (re)start restarts them too.
cat > /etc/systemd/system/dsu-db-reconnect.service <<UNIT
[Unit]
Description=Restart DSU auth and storage containers after PostgreSQL restarts
After=postgresql@$PG-main.service docker.service
PartOf=postgresql@$PG-main.service
[Service]
Type=oneshot
RemainAfterExit=yes
ExecStart=/bin/sh -c 'sleep 3; for c in dsu-gotrue-1 dsu-storage-1; do docker inspect "\$\$c" >/dev/null 2>&1 && docker restart "\$\$c" >/dev/null || true; done'
[Install]
WantedBy=postgresql@$PG-main.service
UNIT
systemctl daemon-reload
systemctl enable dsu-db-reconnect.service >/dev/null
# Reload applies most settings with no interruption; restart only when a
# setting needs it (first install, shared_buffers, ...), so re-running this
# script never cuts the connections of running services.
if systemctl is-active --quiet "postgresql@$PG-main"; then
  systemctl reload "postgresql@$PG-main"; sleep 1
  if [ "$(sudo -u postgres psql -Atqc 'select count(*) from pg_settings where pending_restart')" != "0" ]; then
    systemctl restart "postgresql@$PG-main"
  fi
else
  systemctl start "postgresql@$PG-main"
fi

log "4. Passwords (generated once, stored only in $SECRETS)"
install -d -m 750 -o deploy -g deploy "$(dirname "$SECRETS")"
if [ ! -f "$SECRETS" ]; then
  gen() { openssl rand -hex 24; }
  umask 077
  cat > "$SECRETS" <<EOF
# Database passwords. Never commit or print. Mode 600.
POSTGRES_PASSWORD=$(gen)
DSU_API_PASSWORD=$(gen)
SUPABASE_AUTH_ADMIN_PASSWORD=$(gen)
SUPABASE_STORAGE_ADMIN_PASSWORD=$(gen)
AUTHENTICATOR_PASSWORD=$(gen)
PGBOUNCER_PASSWORD=$(gen)
MONITOR_PASSWORD=$(gen)
EOF
  chown deploy:deploy "$SECRETS"; chmod 600 "$SECRETS"
fi
# Added after first install: give older secrets files the monitoring password.
grep -q '^MONITOR_PASSWORD=' "$SECRETS" || echo "MONITOR_PASSWORD=$(openssl rand -hex 24)" >> "$SECRETS"
set -a; . "$SECRETS"; set +a

log "5. Database, roles, extensions"
sudo -u postgres psql -v ON_ERROR_STOP=1 -q -d postgres \
  -v pw="$POSTGRES_PASSWORD" <<'SQL'
ALTER ROLE postgres PASSWORD :'pw';
-- Same collation as the Supabase project (ICU en-US), so text sorts identically.
SELECT 'CREATE DATABASE dsu TEMPLATE template0 ENCODING ''UTF8'' LOCALE_PROVIDER icu ICU_LOCALE ''en-US'' LOCALE ''en_US.UTF-8''' WHERE NOT EXISTS (SELECT 1 FROM pg_database WHERE datname='dsu')\gexec
SQL
sudo -u postgres psql -v ON_ERROR_STOP=1 -q -d dsu \
  -v api="$DSU_API_PASSWORD" -v auth="$SUPABASE_AUTH_ADMIN_PASSWORD" \
  -v stor="$SUPABASE_STORAGE_ADMIN_PASSWORD" -v authn="$AUTHENTICATOR_PASSWORD" \
  -v bouncer="$PGBOUNCER_PASSWORD" -v monitor="$MONITOR_PASSWORD" <<'SQL'
-- Helper: create a role only if missing, then (re)apply its attributes.
CREATE OR REPLACE FUNCTION pg_temp.ensure_role(r text, attrs text) RETURNS void
LANGUAGE plpgsql AS $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r) THEN
    EXECUTE format('CREATE ROLE %I', r);
  END IF;
  EXECUTE format('ALTER ROLE %I %s', r, attrs);
END $$;

-- Supabase's standard roles (our RLS policies and grants refer to them).
SELECT pg_temp.ensure_role('anon',          'NOLOGIN NOINHERIT');
SELECT pg_temp.ensure_role('authenticated', 'NOLOGIN NOINHERIT');
SELECT pg_temp.ensure_role('service_role',  'NOLOGIN NOINHERIT BYPASSRLS');
SELECT pg_temp.ensure_role('authenticator', 'LOGIN NOINHERIT');
SELECT pg_temp.ensure_role('supabase_admin','NOLOGIN');
SELECT pg_temp.ensure_role('supabase_auth_admin',    'LOGIN NOINHERIT CREATEROLE');
SELECT pg_temp.ensure_role('supabase_storage_admin', 'LOGIN NOINHERIT CREATEROLE');
GRANT anon, authenticated, service_role TO authenticator;
GRANT anon, authenticated, service_role TO supabase_storage_admin;

-- Our application roles (same attributes the migrations use).
SELECT pg_temp.ensure_role('dsu_api',       'LOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE');
SELECT pg_temp.ensure_role('dsu_placement', 'NOLOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE');
SELECT pg_temp.ensure_role('dsu_company',   'NOLOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE');
ALTER ROLE dsu_api SET statement_timeout = '15s';

-- PgBouncer's lookup user: may only call one function, nothing else.
SELECT pg_temp.ensure_role('pgbouncer', 'LOGIN NOSUPERUSER NOINHERIT');

ALTER ROLE dsu_api                PASSWORD :'api';
ALTER ROLE supabase_auth_admin    PASSWORD :'auth';
ALTER ROLE supabase_storage_admin PASSWORD :'stor';
ALTER ROLE authenticator          PASSWORD :'authn';
ALTER ROLE pgbouncer              PASSWORD :'bouncer';

-- Read-only monitoring login: statistics only (pg_monitor), never table data.
SELECT pg_temp.ensure_role('monitor', 'LOGIN NOSUPERUSER NOINHERIT NOCREATEDB NOCREATEROLE');
GRANT pg_monitor TO monitor;
GRANT USAGE ON SCHEMA extensions TO monitor;  -- pg_stat_statements lives here
ALTER ROLE monitor SET search_path = extensions, public;
ALTER ROLE monitor CONNECTION LIMIT 5;
ALTER ROLE monitor PASSWORD :'monitor';

-- Schemas the self-hosted Auth and Storage services own (as on Supabase).
CREATE SCHEMA IF NOT EXISTS extensions;
CREATE SCHEMA IF NOT EXISTS auth AUTHORIZATION supabase_auth_admin;
CREATE SCHEMA IF NOT EXISTS storage AUTHORIZATION supabase_storage_admin;
ALTER ROLE supabase_auth_admin    SET search_path = auth;
ALTER ROLE supabase_storage_admin SET search_path = storage, public;
GRANT USAGE ON SCHEMA extensions, public TO anon, authenticated, service_role, dsu_api;
GRANT CREATE ON DATABASE dsu TO supabase_auth_admin, supabase_storage_admin;

-- The grants Supabase's own Postgres image adds. Storage switches to the
-- request's role (service_role for the backend); row access is still decided
-- by the RLS policies Storage creates. auth.uid()/auth.role() are used in RLS.
GRANT USAGE ON SCHEMA auth, storage TO anon, authenticated, service_role;
GRANT ALL ON ALL TABLES    IN SCHEMA storage TO anon, authenticated, service_role;
GRANT ALL ON ALL SEQUENCES IN SCHEMA storage TO anon, authenticated, service_role;
GRANT ALL ON ALL FUNCTIONS IN SCHEMA storage TO anon, authenticated, service_role;
ALTER DEFAULT PRIVILEGES FOR ROLE supabase_storage_admin IN SCHEMA storage
  GRANT ALL ON TABLES TO anon, authenticated, service_role;
ALTER DEFAULT PRIVILEGES FOR ROLE supabase_storage_admin IN SCHEMA storage
  GRANT ALL ON SEQUENCES TO anon, authenticated, service_role;
ALTER DEFAULT PRIVILEGES FOR ROLE supabase_storage_admin IN SCHEMA storage
  GRANT ALL ON FUNCTIONS TO anon, authenticated, service_role;

-- Extensions the code uses: pg_trgm (similarity), pgcrypto/uuid-ossp (as Supabase).
CREATE EXTENSION IF NOT EXISTS pg_stat_statements WITH SCHEMA extensions;
CREATE EXTENSION IF NOT EXISTS pgcrypto  WITH SCHEMA extensions;
CREATE EXTENSION IF NOT EXISTS "uuid-ossp" WITH SCHEMA extensions;
CREATE EXTENSION IF NOT EXISTS pg_trgm   WITH SCHEMA extensions;
ALTER DATABASE dsu SET search_path = "$user", public, extensions;

-- Lock down the default 'public' schema (PG15+ default, made explicit).
REVOKE CREATE ON SCHEMA public FROM PUBLIC;
REVOKE ALL ON DATABASE dsu FROM PUBLIC;
GRANT CONNECT ON DATABASE dsu TO dsu_api, authenticator, supabase_auth_admin,
  supabase_storage_admin, pgbouncer, monitor;

-- PgBouncer password lookup (SECURITY DEFINER; superusers are never pooled).
CREATE SCHEMA IF NOT EXISTS pgbouncer AUTHORIZATION postgres;
REVOKE ALL ON SCHEMA pgbouncer FROM PUBLIC;
GRANT USAGE ON SCHEMA pgbouncer TO pgbouncer;
CREATE OR REPLACE FUNCTION pgbouncer.get_auth(p_usename text)
RETURNS TABLE(usename name, passwd text) LANGUAGE sql SECURITY DEFINER
SET search_path = pg_catalog AS $$
  SELECT rolname, rolpassword FROM pg_authid
  WHERE rolname = p_usename AND rolcanlogin AND NOT rolsuper;
$$;
REVOKE ALL ON FUNCTION pgbouncer.get_auth(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION pgbouncer.get_auth(text) TO pgbouncer;
SQL

log "6. PgBouncer"
install -m 640 -o postgres -g postgres pgbouncer.ini /etc/pgbouncer/pgbouncer.ini
# Only the lookup user is listed. PgBouncer must log in to Postgres as it, which
# needs the real password (a stored SCRAM verifier cannot answer the server).
# That user can do nothing except call pgbouncer.get_auth(). App users are
# verified by SCRAM pass-through, so their passwords are never stored here.
umask 077
printf '"pgbouncer" "%s"\n' "$PGBOUNCER_PASSWORD" > /etc/pgbouncer/userlist.txt
chown postgres:postgres /etc/pgbouncer/userlist.txt; chmod 600 /etc/pgbouncer/userlist.txt
mkdir -p /etc/systemd/system/pgbouncer.service.d
cat > /etc/systemd/system/pgbouncer.service.d/dsu.conf <<'EOF'
[Unit]
After=postgresql.service docker.service
[Service]
LimitNOFILE=65535
EOF
systemctl daemon-reload
systemctl enable pgbouncer >/dev/null
if systemctl is-active --quiet pgbouncer; then systemctl reload pgbouncer; else systemctl start pgbouncer; fi

log "Done."
