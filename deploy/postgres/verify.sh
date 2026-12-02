#!/usr/bin/env bash
# Phase 2 checks. Run as deploy on the VPS. Prints no secrets.
set -uo pipefail
set -a; . /srv/dsu/app/secrets/db.env; set +a
q() { sudo -u postgres psql -Atq -d dsu -c "$1"; }
as_api() { PGPASSWORD=$DSU_API_PASSWORD psql -h 127.0.0.1 -p "$1" -U dsu_api -d dsu -Atq -c "$2" 2>&1 | tail -1; }

echo "--- versions";    q "select version()" | cut -c1-16; pgbouncer --version | head -1
echo "--- listening";   sudo ss -tlnH | awk '{print $4}' | grep -E ':(5432|6432)$' | sort | tr '\n' ' '; echo
echo "--- settings";    q "select string_agg(name || '=' || setting || coalesce(unit,''), ', ' order by name) from pg_settings
                           where name in ('shared_buffers','effective_cache_size','work_mem','max_connections',
                           'random_page_cost','wal_compression','jit','shared_preload_libraries','wal_level')"
echo "--- pending restart: $(q "select count(*) from pg_settings where pending_restart")"
echo "--- roles";       q "select string_agg(rolname || case when rolcanlogin then '(login)' else '' end, ', ' order by rolname)
                           from pg_roles where rolname !~ '^pg_'"
echo "--- extensions";  q "select string_agg(extname || ' ' || extversion, ', ' order by extname) from pg_extension"
echo "--- dsu_api direct 5432:  $(as_api 5432 "select current_user || ' uuid=' || (gen_random_uuid() is not null) || ' trgm=' || (similarity('placement','placment') > 0.5)")"
echo "--- dsu_api via pooler:   $(as_api 6432 "begin; select set_config('app.user_id','x',true); select pg_advisory_xact_lock(1); commit; select 'transaction ok'")"
echo "--- wrong password:       $(PGPASSWORD=wrong psql -h 127.0.0.1 -p 6432 -U dsu_api -d dsu -Atqc 'select 1' 2>&1 | tail -1 | sed 's/.*FATAL: *//')"
echo "--- superuser via pooler: $(PGPASSWORD=$POSTGRES_PASSWORD psql -h 127.0.0.1 -p 6432 -U postgres -d dsu -Atqc 'select 1' 2>&1 | tail -1 | sed 's/.*FATAL: *//')"
echo "--- container -> pooler:  $(docker run --rm --network dsu -e PGPASSWORD="$DSU_API_PASSWORD" postgres:17-alpine \
      psql -h 172.30.0.1 -p 6432 -U dsu_api -d dsu -Atqc "select 'ok from docker network'" 2>&1 | tail -1)"
echo "--- secrets file: $(stat -c '%A %U' /srv/dsu/app/secrets/db.env), userlist: $(sudo stat -c '%A %U' /etc/pgbouncer/userlist.txt)"
free -h | grep Mem
