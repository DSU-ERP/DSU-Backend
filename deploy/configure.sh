#!/usr/bin/env bash
# Builds /srv/dsu/app/env/*.env from the domain settings (/srv/dsu/app/.env)
# and the secrets in /srv/dsu/app/secrets/. Safe to re-run; secrets are never
# printed. Run as deploy:  bash /srv/dsu/app/configure.sh
set -euo pipefail
APP=/srv/dsu/app
S=$APP/secrets
umask 077
mkdir -p "$APP/env" "$S"

# 1. Auth signing keys: generated once, on this server only.
if [ ! -s "$S/auth.env" ]; then
  docker run --rm -v "$APP/auth:/k:ro" node:24-bookworm-slim node /k/keys.mjs > "$S/auth.env.tmp"
  mv "$S/auth.env.tmp" "$S/auth.env"
fi
# 2. App secrets that are not database or auth keys. Generated once; values
#    copied from Render (OpenRouter, encryption keys, ...) are added by hand.
if [ ! -s "$S/app.env" ]; then
  cat > "$S/app.env" <<EOF
# App secrets. Copy values from Render where noted. Never commit or print.
SERVICE_TOKEN=$(openssl rand -hex 32)
# From Render (keeps existing class codes valid):
ASSESSMENT_CODE_SECRET=$(openssl rand -hex 32)
INTEGRATION_ENCRYPTION_KEYS=
INTEGRATION_ENCRYPTION_KEY_ID=
OPENROUTER_API_KEY=
STUDENT_AI_MODEL=
OPENROUTER_MODEL=
OPENROUTER_PROVIDER=
# FRIDAY report files (PDF/PowerPoint/Excel) are planned by this model, on its own key.
OPENROUTER_DOCUMENT_API_KEY=
OPENROUTER_DOCUMENT_MODEL=meta/muse-ember-1.1:free
BRAVE_SEARCH_API_KEY=
GOOGLE_SEARCH_API_KEY=
GOOGLE_SEARCH_CX=
GITHUB_APP_CLIENT_ID=
GITHUB_APP_CLIENT_SECRET=
GITHUB_APP_SLUG=
# Outgoing email goes through the internal mail relay (deploy/mailrelay):
# Gmail first (GMAIL_*, up to GMAIL_DAILY_LIMIT a day), then Brevo (SMTP_*).
GMAIL_USER=
GMAIL_APP_PASSWORD=
GMAIL_DAILY_LIMIT=500
BREVO_DAILY_LIMIT=300
# Brevo (or another provider) used after Gmail's daily quota:
SMTP_HOST=
SMTP_PORT=587
SMTP_USER=
SMTP_PASS=
SMTP_ADMIN_EMAIL=
SMTP_SENDER_NAME="DSU Placements"
EOF
fi

set -a
. "$APP/.env"; . "$S/db.env"; . "$S/auth.env"; . "$S/app.env"
set +a
: "${WEB_DOMAIN:?set WEB_DOMAIN in $APP/.env}" "${API_DOMAIN:?set API_DOMAIN in $APP/.env}"
WEB=https://$WEB_DOMAIN API=https://$API_DOMAIN DB_HOST=172.30.0.1

write() { cat > "$APP/env/$1.env"; chmod 600 "$APP/env/$1.env"; }

write gotrue <<EOF
GOTRUE_API_HOST=0.0.0.0
GOTRUE_API_PORT=9999
# Caddy serves Auth at $API/auth/v1; links in emails and the token issuer use it.
API_EXTERNAL_URL=$API/auth/v1
GOTRUE_JWT_ISSUER=$API/auth/v1
GOTRUE_DB_DRIVER=postgres
GOTRUE_DB_DATABASE_URL=postgres://supabase_auth_admin:$SUPABASE_AUTH_ADMIN_PASSWORD@$DB_HOST:5432/dsu?search_path=auth
GOTRUE_DB_MAX_POOL_SIZE=10
GOTRUE_DB_MAX_IDLE_POOL_SIZE=10
# Retire idle and old connections, so connections cut by a Postgres restart
# (for example after a security update) are replaced instead of reused.
GOTRUE_DB_CONN_MAX_IDLE_TIME=60s
GOTRUE_DB_CONN_MAX_LIFETIME=30m
GOTRUE_SITE_URL=$WEB
GOTRUE_URI_ALLOW_LIST=$WEB/**
GOTRUE_DISABLE_SIGNUP=false
GOTRUE_JWT_ADMIN_ROLES=service_role
GOTRUE_JWT_AUD=authenticated
GOTRUE_JWT_DEFAULT_GROUP_NAME=authenticated
GOTRUE_JWT_EXP=3600
GOTRUE_JWT_SECRET=$JWT_SECRET
GOTRUE_JWT_KEYS=$JWT_KEYS
GOTRUE_EXTERNAL_EMAIL_ENABLED=true
GOTRUE_EXTERNAL_PHONE_ENABLED=false
GOTRUE_EXTERNAL_ANONYMOUS_USERS_ENABLED=false
GOTRUE_MAILER_AUTOCONFIRM=false
# Through the internal mail relay (Gmail, then Brevo); no login on the private network.
GOTRUE_SMTP_HOST=mailrelay
GOTRUE_SMTP_PORT=2525
GOTRUE_SMTP_USER=
GOTRUE_SMTP_PASS=
GOTRUE_SMTP_ADMIN_EMAIL=$SMTP_ADMIN_EMAIL
GOTRUE_SMTP_SENDER_NAME=$SMTP_SENDER_NAME
GOTRUE_SMTP_MAX_FREQUENCY=30s
GOTRUE_MAILER_URLPATHS_INVITE=/auth/v1/verify
GOTRUE_MAILER_URLPATHS_CONFIRMATION=/auth/v1/verify
GOTRUE_MAILER_URLPATHS_RECOVERY=/auth/v1/verify
GOTRUE_MAILER_URLPATHS_EMAIL_CHANGE=/auth/v1/verify
# Auth emails link straight to the website with token_hash, so they work on any
# device (the default ?code= links only work in the browser that asked).
GOTRUE_MAILER_TEMPLATES_CONFIRMATION=http://web:3000/auth-mail/confirmation.html
GOTRUE_MAILER_TEMPLATES_RECOVERY=http://web:3000/auth-mail/recovery.html
GOTRUE_MAILER_TEMPLATES_INVITE=http://web:3000/auth-mail/invite.html
GOTRUE_MAILER_TEMPLATES_MAGIC_LINK=http://web:3000/auth-mail/magic-link.html
GOTRUE_MAILER_TEMPLATES_EMAIL_CHANGE=http://web:3000/auth-mail/email-change.html
GOTRUE_RATE_LIMIT_EMAIL_SENT=60
GOTRUE_SECURITY_REFRESH_TOKEN_ROTATION_ENABLED=true
GOTRUE_LOG_LEVEL=warn
EOF

write storage <<EOF
ANON_KEY=$ANON_KEY
SERVICE_KEY=$SERVICE_ROLE_KEY
AUTH_JWT_SECRET=$JWT_SECRET
JWT_JWKS=$JWT_JWKS
DATABASE_URL=postgres://supabase_storage_admin:$SUPABASE_STORAGE_ADMIN_PASSWORD@$DB_HOST:5432/dsu
DATABASE_POOL_URL=
STORAGE_PUBLIC_URL=$API
REQUEST_ALLOW_X_FORWARDED_PATH=true
FILE_SIZE_LIMIT=10485760
UPLOAD_SIGNED_URL_EXPIRATION_TIME=600
STORAGE_BACKEND=file
FILE_STORAGE_BACKEND_PATH=/var/lib/storage
GLOBAL_S3_BUCKET=dsu
TENANT_ID=dsu
REGION=local
ENABLE_IMAGE_TRANSFORMATION=false
LOG_LEVEL=warn
EOF

write api <<EOF
NODE_ENV=production
HOST=0.0.0.0
PORT=4000
LOG_LEVEL=info
TRUST_PROXY=1
DATABASE_URL=postgresql://dsu_api:$DSU_API_PASSWORD@$DB_HOST:6432/dsu
DATABASE_SSL=false
DATABASE_POOL_MAX=20
DATABASE_CONNECTION_TIMEOUT_MS=5000
DATABASE_STATEMENT_TIMEOUT_MS=15000
# Admin portal Metrics page reads the private metrics store (deploy/monitoring).
METRICS_URL=http://victoriametrics:8428
SUPABASE_URL=$API
SUPABASE_PUBLISHABLE_KEY=$ANON_KEY
SUPABASE_SERVICE_ROLE_KEY=$SERVICE_ROLE_KEY
SERVICE_TOKEN=$SERVICE_TOKEN
CORS_ORIGINS=$WEB
RATE_LIMIT_MODE=redis
REDIS_URL=redis://valkey:6379
RATE_LIMIT_USER_MAX=240
# Campus Wi-Fi puts every student behind ONE public IP. 20000/min starts
# refusing at ~1,800 active campus students (Phase 5 load test); 60000 ~ 5,000.
RATE_LIMIT_IP_MAX=60000
IDENTITY_CACHE_MS=15000
ASSESSMENT_CODE_SECRET=$ASSESSMENT_CODE_SECRET
INTEGRATION_ENCRYPTION_KEYS=$INTEGRATION_ENCRYPTION_KEYS
INTEGRATION_ENCRYPTION_KEY_ID=$INTEGRATION_ENCRYPTION_KEY_ID
OPENROUTER_API_KEY=$OPENROUTER_API_KEY
STUDENT_AI_MODEL=$STUDENT_AI_MODEL
OPENROUTER_MODEL=$OPENROUTER_MODEL
OPENROUTER_PROVIDER=$OPENROUTER_PROVIDER
# Officer documents: report designer + analyst (Muse Ember on its own key).
OPENROUTER_DOCUMENT_API_KEY=${OPENROUTER_DOCUMENT_API_KEY:-}
OPENROUTER_DOCUMENT_MODEL=${OPENROUTER_DOCUMENT_MODEL:-meta/muse-ember-1.1:free}
STUDENT_AI_CONCURRENCY=4
BRAVE_SEARCH_API_KEY=$BRAVE_SEARCH_API_KEY
GOOGLE_SEARCH_API_KEY=$GOOGLE_SEARCH_API_KEY
GOOGLE_SEARCH_CX=$GOOGLE_SEARCH_CX
WEB_SEARCH_PROVIDERS=brave,google
WEB_SEARCH_TRANSPORT=direct
GITHUB_APP_CLIENT_ID=$GITHUB_APP_CLIENT_ID
GITHUB_APP_CLIENT_SECRET=$GITHUB_APP_CLIENT_SECRET
GITHUB_APP_SLUG=$GITHUB_APP_SLUG
GITHUB_OAUTH_REDIRECT_URL=$WEB/student/connections/github/callback
SYNC_WORKER_CONCURRENCY=2
SYNC_INTERVAL_HOURS=24
RANKING_INTERVAL_HOURS=24
DSU_ENVIRONMENT=production
# FRIDAY bulk email: sent by the API worker through the internal mail relay,
# at most 18 a minute and 700 a day (the relay's other 100 stay for sign-in mail).
SMTP_HOST=mailrelay
SMTP_PORT=2525
SMTP_FROM=$SMTP_ADMIN_EMAIL
SMTP_FROM_NAME=$SMTP_SENDER_NAME
MAIL_CAMPAIGN_PER_MINUTE=18
MAIL_CAMPAIGN_DAILY_LIMIT=700
# News extra sources (free accounts) and the News inbox (company emails
# forwarded to NEWS_INBOX_ADDRESS, read-only IMAP). Each is off while empty.
ADZUNA_APP_ID=${ADZUNA_APP_ID:-}
ADZUNA_APP_KEY=${ADZUNA_APP_KEY:-}
CLIST_USERNAME=${CLIST_USERNAME:-}
CLIST_API_KEY=${CLIST_API_KEY:-}
NEWS_INBOX_ADDRESS=${NEWS_INBOX_ADDRESS:-}
NEWS_INBOX_USER=${NEWS_INBOX_USER:-}
NEWS_INBOX_PASSWORD=${NEWS_INBOX_PASSWORD:-}
EOF

write web <<EOF
NODE_ENV=production
DSU_WEB_URL=$WEB
DSU_BACKEND_URL=http://api:4000
NEXT_PUBLIC_SUPABASE_URL=$API
NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY=$ANON_KEY
OPENROUTER_API_KEY=$OPENROUTER_API_KEY
OPENROUTER_MODEL=$OPENROUTER_MODEL
OPENROUTER_PROVIDER=$OPENROUTER_PROVIDER
BRAVE_API_KEY=$BRAVE_SEARCH_API_KEY
# Through the internal mail relay (Gmail, then Brevo); it holds the passwords.
SMTP_HOST=mailrelay
SMTP_PORT=2525
SMTP_SECURE=false
SMTP_FROM=$SMTP_ADMIN_EMAIL
SMTP_FROM_NAME=$SMTP_SENDER_NAME
SMTP_EMAIL=$SMTP_ADMIN_EMAIL
EOF

# Mail relay: Gmail first, Brevo when Gmail's daily quota is used up.
write mailrelay <<EOF
GMAIL_USER=${GMAIL_USER:-}
GMAIL_PASS=${GMAIL_APP_PASSWORD:-}
GMAIL_DAILY_LIMIT=${GMAIL_DAILY_LIMIT:-500}
BREVO_HOST=$SMTP_HOST
BREVO_PORT=$SMTP_PORT
BREVO_USER=$SMTP_USER
BREVO_PASS=$SMTP_PASS
BREVO_DAILY_LIMIT=${BREVO_DAILY_LIMIT:-300}
MAIL_FROM=$SMTP_ADMIN_EMAIL
REDIS_URL=redis://valkey:6379
EOF

# Monitoring (deploy/monitoring): Grafana admin login + read-only DB stats.
if [ ! -s "$S/monitoring.env" ]; then
  printf 'GRAFANA_ADMIN_PASSWORD=%s\n' "$(openssl rand -base64 32 | tr -d '/+=' | cut -c1-24)" > "$S/monitoring.env"
fi
. "$S/monitoring.env"
write monitoring <<EOF
GF_SECURITY_ADMIN_USER=admin
GF_SECURITY_ADMIN_PASSWORD=$GRAFANA_ADMIN_PASSWORD
DATA_SOURCE_NAME=postgresql://monitor:$MONITOR_PASSWORD@$DB_HOST:5432/dsu?sslmode=disable
PGBOUNCER_EXPORTER_CONNECTION_STRING=postgres://monitor:$MONITOR_PASSWORD@$DB_HOST:6432/pgbouncer?sslmode=disable
EOF
echo "Wrote $(ls "$APP/env" | tr '\n' ' ')"
