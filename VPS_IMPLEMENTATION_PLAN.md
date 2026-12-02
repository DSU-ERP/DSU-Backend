# DSU ERP on our own VPS: implementation plan

This document says what will be done on the server, step by step, and why. Each step is in plain English first, followed by the actual commands. **Nothing touches the live Supabase or Render setup until Phase 8, and that phase needs your explicit approval.**

> Secrets (passwords, keys, tokens) are never written in this file. They go only in protected files on the server (readable only by `root`/`deploy`) or in GitHub Actions secrets.

---

## 0. Where we are today

| Item | Value |
|---|---|
| Provider | CloudOnFire, Pro plan, India location, ₹799 + GST per month |
| Server address | `89.251.29.98` (hostname `DSU-ERP.cloudonfire.com`) |
| CPU | Intel Xeon Platinum 8269CY, 6 cores (dedicated) |
| RAM / Disk | 7.6 GB usable / 99 GB NVMe (91 GB free) |
| OS | Ubuntu 24.04.4 LTS |
| Access | SSH key `~/.ssh/dsu_erp_vps` on your laptop, as `root` |
| State | Fresh. Only SSH (port 22) is open. No swap, timezone set to UTC. |

**How the app runs today:**
- Website (Next.js) and API (Fastify) run on **Render**, in Singapore.
- Database, login (Auth) and file storage run on **Supabase**, in Seoul.
- Every request goes back and forth between Singapore and Seoul, and the database pool allows only 5 connections. That limits us to about **50–100 active users** at once.

**Goal:** run all of it on one server in India. The estimated capacity is about **1,000–1,400 students active at once comfortably**, 2,000–2,500 at peak, plus 25–30 placement officers. The monthly cost stays fixed.

---

## 1. The big picture (what will run on the server)

```
                Internet (students, officers, companies)
                                 │  HTTPS (padlock)
                                 ▼
                    ┌──────────────────────────┐
                    │  Caddy (front door)      │  gets free SSL certificates,
                    │  ports 80 / 443          │  sends each request to the right app
                    └──────────────────────────┘
          erp.<domain> │                     │ api.<domain>
                       ▼                     ▼
             ┌──────────────┐   ┌───────────────────────────────────────┐
             │ Web (Next.js)│   │ API (Fastify)  /auth/v1 → GoTrue       │
             └──────────────┘   │                /storage/v1 → Storage   │
                                └───────────────────────────────────────┘
                                         │                 │
                               ┌─────────┴───┐      ┌──────┴────────┐
                               │ Valkey      │      │ PgBouncer      │
                               │ (rate limit)│      │ (conn. pooler) │
                               └─────────────┘      └──────┬────────┘
                                                           ▼
                                                  ┌─────────────────┐
                                                  │ PostgreSQL 17   │
                                                  └─────────────────┘
       Nightly backups ──────────────────────────► Backblaze B2 (off-site)
```

**What each piece does:**

| Piece | Plain-English job | Runs as |
|---|---|---|
| **Caddy** | The front door. Gives us HTTPS automatically and sends each request to the right app. | Docker |
| **Web (Next.js)** | The website students and officers see. | Docker |
| **API (Fastify)** | Our backend code (DSU-Backend). | Docker |
| **GoTrue** | Supabase's login service, run by us. It handles sign-in, sign-up and password resets. | Docker |
| **Storage API** | Supabase's file service, run by us. It stores resume and JD PDFs on the server's disk and creates links that expire after 5 minutes. | Docker |
| **Valkey** | A small, fast in-memory store, a free version of Redis. We use it to count requests for rate limiting. | Docker |
| **PgBouncer** | A connection "queue manager". Hundreds of app requests share about 30 real database connections. | Native |
| **PostgreSQL 17** | The database: students, drives, applications and so on. | Native |

**Why some run in Docker and some don't:**
- **Docker** packs each app with everything it needs, so updates and rollbacks are a single command, and one app can't break another.
- **The database runs directly on the server.** It gets full access to disk and RAM, and backups and tuning are simpler that way.

**What we're deliberately not using:**
- **Coolify:** it uses about 1 GB of RAM, and its settings live in a web panel rather than in git.
- **The full Supabase stack** (Studio, Realtime, PostgREST, Kong and so on): our code doesn't use any of it.
- **Cloudflare proxy (orange cloud):** Jio and Airtel sometimes route it through Singapore, which would undo the India advantage. We'll start with Cloudflare as DNS only.

**RAM budget (8 GB):**

| Component | RAM |
|---|---|
| Operating system + Docker | 0.5 GB |
| PostgreSQL | ~3 GB |
| PgBouncer, Valkey, GoTrue, Storage, Caddy | ~0.5 GB |
| Website | ~1 GB |
| API + PDF workers | ~1 GB |
| Spare | ~2 GB |
| Swapfile (emergency overflow on disk) | +4 GB |

---

## Phase 1: Make the server safe (about 30 minutes)

A fresh server on the internet gets password-guessing attempts within minutes. This phase locks it down before anything valuable goes on it.

### Step 1.1: Update everything and turn on automatic security updates
**What:** install every pending Ubuntu update, then let Ubuntu install security fixes on its own every night.
**Why:** most break-ins use bugs that already have fixes. Automatic updates close those holes without anyone having to remember.
```bash
apt update && apt full-upgrade -y
apt install -y unattended-upgrades
dpkg-reconfigure -f noninteractive unattended-upgrades
```
**Check:** `apt list --upgradable` shows nothing.

### Step 1.2: Set the timezone, enable clock sync and set the hostname
**What:** set the server clock to India time and keep it accurate.
**Why:** logs, backups and scheduled jobs then use IST. Login tokens also depend on accurate clocks.
```bash
timedatectl set-timezone Asia/Kolkata
timedatectl set-ntp true
hostnamectl set-hostname erp-prod-01
```

### Step 1.3: Create a swapfile (4 GB)
**What:** a 4 GB file on disk that Linux can use as overflow if RAM fills up.
**Why:** without it, a sudden spike (for example, many PDFs parsed at once) could make Linux kill the database. With it, things slow down a little instead of crashing. `swappiness=10` tells Linux to use swap only as a last resort.
```bash
fallocate -l 4G /swapfile && chmod 600 /swapfile
mkswap /swapfile && swapon /swapfile
echo '/swapfile none swap sw 0 0' >> /etc/fstab
echo 'vm.swappiness=10' > /etc/sysctl.d/99-dsu.conf && sysctl --system
```
**Check:** `free -h` shows 4.0Gi of swap.

### Step 1.4: Create a `deploy` user (non-root)
**What:** a normal user account that logs in with your SSH key and can run admin commands with `sudo`.
**Why:** `root` can do anything with no confirmation, and every attacker tries `root` first. Working as `deploy` means mistakes and break-ins are both limited, and every admin action is logged.
```bash
adduser --disabled-password --gecos "" deploy
usermod -aG sudo deploy
mkdir -p /home/deploy/.ssh
cp /root/.ssh/authorized_keys /home/deploy/.ssh/
chown -R deploy:deploy /home/deploy/.ssh && chmod 700 /home/deploy/.ssh && chmod 600 /home/deploy/.ssh/authorized_keys
echo 'deploy ALL=(ALL) NOPASSWD:ALL' > /etc/sudoers.d/deploy && chmod 440 /etc/sudoers.d/deploy
```
**Check:** from your laptop, `ssh -i ~/.ssh/dsu_erp_vps deploy@89.251.29.98 "sudo whoami"` prints `root`.

### Step 1.5: Lock down SSH
**What:** turn off root login and password login. Only SSH keys work after this.
**Why:** passwords can be guessed and keys practically can't. This makes password-guessing attacks useless.
**Lockout protection:** this runs only after Step 1.4's check passes. I keep the current session open while testing a new one. If something goes wrong, the CloudOnFire panel's VNC console still works.
```bash
# Named 00-… so it wins over Ubuntu's 50-cloud-init.conf (which turns passwords ON).
cat > /etc/ssh/sshd_config.d/00-dsu.conf <<'EOF'
PermitRootLogin no
PasswordAuthentication no
KbdInteractiveAuthentication no
PubkeyAuthentication yes
MaxAuthTries 3
EOF
sshd -t && systemctl reload ssh
```
(Moving SSH off port 22 is optional. It reduces log noise but adds little security once passwords are off. We'll keep 22 unless you want it changed.)

### Step 1.6: Firewall (ufw)
**What:** block every port except SSH (22), HTTP (80) and HTTPS (443, including UDP for HTTP/3).
**Why:** the database, Valkey and the internal apps must never be reachable from the internet. Even if one were misconfigured, the firewall blocks it.
```bash
ufw default deny incoming && ufw default allow outgoing
ufw allow 22/tcp && ufw allow 80/tcp && ufw allow 443/tcp && ufw allow 443/udp
ufw --force enable
```
**Docker caveat:** Docker can bypass ufw when a container "publishes" a port. To avoid that, only Caddy publishes ports (80 and 443). Every other container listens only on the private Docker network or on `127.0.0.1`.

### Step 1.7: fail2ban
**What:** a guard that watches login attempts and bans an IP for an hour after repeated failures.
**Why:** it cuts down log spam and slows attackers.
```bash
apt install -y fail2ban && systemctl enable --now fail2ban
```

### Step 1.8: Install Docker
**What:** Docker Engine plus the Compose plugin, from Docker's official repository.
**Why:** this is what runs the website, API, auth, storage, Valkey and Caddy containers.
```bash
install -m 0755 -d /etc/apt/keyrings
curl -fsSL https://download.docker.com/linux/ubuntu/gpg -o /etc/apt/keyrings/docker.asc
echo "deb [arch=amd64 signed-by=/etc/apt/keyrings/docker.asc] https://download.docker.com/linux/ubuntu noble stable" > /etc/apt/sources.list.d/docker.list
apt update && apt install -y docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin
usermod -aG docker deploy
```
Docker log rotation (so logs can't fill the disk), in `/etc/docker/daemon.json`:
```json
{ "log-driver": "json-file", "log-opts": { "max-size": "10m", "max-file": "3" } }
```
**Check:** `docker run --rm hello-world` works.

### Step 1.9: Folder layout
```
/srv/dsu/
  app/        docker-compose.yml, Caddyfile, .env files (secrets, chmod 600)
  files/      uploaded PDFs (resumes, JDs) used by the Storage API
  backups/    local copies of nightly backups (the last 3 days)
```

**End of Phase 1:** a hardened, empty server with Docker ready. A quick CPU benchmark (`sysbench`) confirms we're getting the performance we pay for.

---

## Phase 2: Database (about 45 minutes)

### Step 2.1: Install PostgreSQL 17
**What:** install PostgreSQL 17 from the official PostgreSQL repository.
**Why:** it's the same major version family as Supabase, and the official repository gets security fixes quickly.
```bash
apt install -y postgresql-common && /usr/share/postgresql-common/pgdg/apt.postgresql.org.sh -y
apt install -y postgresql-17
```

### Step 2.2: Tune it for this server
**What:** change the memory and disk settings from the tiny defaults to values that fit 8 GB of RAM and NVMe disks.
**Why:** the defaults assume a 512 MB machine. Tuning lets Postgres keep most of our data in RAM, which makes it far faster.

| Setting | Value | Plain meaning |
|---|---|---|
| `shared_buffers` | 2GB | RAM Postgres keeps for itself as a data cache |
| `effective_cache_size` | 5GB | Tells Postgres how much the OS is also caching |
| `work_mem` | 16MB | Memory per sort or join (reports) |
| `maintenance_work_mem` | 256MB | Faster index builds and cleanup |
| `max_connections` | 100 | Real connections (PgBouncer shares them) |
| `random_page_cost` | 1.1 | "Disk is fast SSD", so indexes are preferred |
| `wal_compression` | on | Smaller write logs and backups |
| `listen_addresses` | localhost + Docker bridge only | **Never reachable from the internet** |
| `shared_preload_libraries` | pg_stat_statements | Lets us find slow queries |

### Step 2.3: Recreate the roles Supabase used
**What:** create the database users our schema and permissions expect: `dsu_api` (our backend's restricted user), `authenticated`, `anon`, `service_role`, `supabase_auth_admin` and `supabase_storage_admin`.
**Why:** our security rules (RLS policies and grants) mention these names. If they're missing, the restore fails or permissions break.

### Step 2.4: PgBouncer
**What:** a lightweight pooler between the apps and Postgres, in "transaction mode", with about 30 real connections.
**Why:** each Postgres connection costs about 10 MB and some CPU. PgBouncer lets hundreds of short requests take turns on a small pool, so a rush of students during a drive doesn't overwhelm the database.
- Apps connect to port `6432` (PgBouncer).
- Migrations and admin tools connect directly to `5432`.

**Check:** `psql` works through both ports. `SHOW pools;` in PgBouncer shows the pool.

---

## Phase 3: Code changes in the repos (on the `testing` branch only)

These changes are made on the laptop, committed by name to `testing`, and never pushed to `main` without your permission.

**DSU-Backend:**
| File | What it is |
|---|---|
| `Dockerfile` | Recipe to package the API: Node 24 Alpine, runs as a non-root user, `node src/server.js` |
| `deploy/docker-compose.yml` | List of all containers (caddy, web, api, gotrue, storage, valkey), their memory limits, health checks and restart rules |
| `deploy/Caddyfile` | Front-door rules: `erp.<domain>` → web. `api.<domain>`: `/auth/v1/*` → GoTrue, `/storage/v1/*` → Storage, everything else → API. Also security headers. |
| `deploy/postgres/` | Tuning file and `pgbouncer.ini` (no passwords) |
| `deploy/bootstrap.sh` | Phase 1 as one script that's safe to re-run, so a new server can be rebuilt in minutes |
| `deploy/backup.sh` | Nightly backup script (Phase 6) |
| `.github/workflows/deploy.yml` | Auto-deploy pipeline (Phase 7) |

**Environment changes for the API:**
| Variable | New value | Why |
|---|---|---|
| `DATABASE_URL` | via PgBouncer `:6432` | Local pooled database |
| `DATABASE_SSL` | `false` | The database is on the same machine, so traffic never leaves it |
| `DATABASE_POOL_MAX` | 20 (was 5) | More parallel queries |
| `SUPABASE_URL` | `https://api.<domain>` | Points Auth and Storage at our self-hosted copies. **No code change needed.** |
| `TRUST_PROXY` | 1 | Caddy sits in front, so trust its "real client IP" header |
| `RATE_LIMIT_MODE` / `REDIS_URL` | `redis` / `redis://valkey:6379` | Shared rate limits across both API processes |
| `RATE_LIMIT_IP_MAX` | higher | All of campus Wi-Fi shares one public IP, so we don't want it hitting the limit together |

**DSU_ERP (web):**
- `next.config`: set `output: "standalone"` (small, self-contained build), plus a `Dockerfile`.
- `NEXT_PUBLIC_SUPABASE_URL` → `https://api.<domain>`, and the publishable key → our new self-hosted anon key.

**What was actually done in Phase 3:**
- **Backend:** TLS may now be off **only** when the database is on this machine or a private network (loopback or RFC 1918, for example `172.30.0.1`). Any other host still requires verified TLS. Tests were added. The Dockerfile is multi-stage, runs as non-root, has a healthcheck, and includes `scripts/` and `supabase/` so migrations run from the image. There's also `deploy/docker-compose.yml`, `deploy/Caddyfile` and the `deploy/env/*.example` templates.
- **Web:** `DSU_BACKEND_URL` may now be plain `http://` in production **only** for internal hosts (a Docker service name like `api`, or a private IP), so page renders call the API directly. Tests were added. The Dockerfile is multi-stage and runs as non-root, and there's a `.dockerignore`.
- **PgBouncer:** the API sends its 15 s query time limit at connect time, and PgBouncer used to reject that. It now carries the setting through (`track_extra_parameters`). Verified that a 3 s query under a 2 s limit gets cancelled.
- **Not changed, on purpose:**
  - `testing-config.ts` is a safety guard. It switches competency testing on only for the *testing* Supabase project, so on the VPS it correctly stays off.
  - The privacy page wording about Supabase changes **at cutover (Phase 8)**. Changing it earlier would make the live site's privacy page inaccurate.
- **Verified on the VPS:**
  - Both images build: the API in about 43 s, the web in about 1 min 47 s.
  - Two API processes and the web container start against the real Postgres through PgBouncer and Valkey.
  - The login page renders in about 0.14 s.
  - Each process uses about 70 MB of RAM at idle.

---

## Phase 4: Login and file storage (self-hosted Supabase pieces)

### Step 4.1: GoTrue (login)
**What:** the same login server Supabase runs, now run by us and pointed at our database.
**Why:** both the website and the API already talk to it at `/auth/v1`, so the code keeps working unchanged.

Settings:
- Site URL: `https://erp.<domain>`, plus allowed redirect URLs
- **SMTP** (Brevo or Amazon SES) so password-reset and confirmation emails get delivered
- Signing keys: an **asymmetric key (ES256)**, published at `/auth/v1/.well-known/jwks.json`. Our backend checks tokens against it. An HS256 secret is kept for the older check path.

**Passwords carry over.** Supabase stores bcrypt password hashes in `auth.users`, which we copy, so students keep their current passwords.

### Step 4.2: Storage API (files)
**What:** Supabase's file service, saving files to `/srv/dsu/files` on our disk instead of Supabase's cloud.
**Why:** the backend already uses its REST API, including the private `drive-documents` and `resumes` buckets and signed links that expire after 300 seconds. Nothing changes in the code.

Then we run `npm run storage:buckets` to create the private buckets.

**New keys:** this install generates its own `anon` and `service_role` keys. They go only in the server's `.env` files and GitHub secrets.

**What was actually done in Phase 4:**
- **Versions:** pinned to those in Supabase's official self-hosting compose, GoTrue `v2.199.0` and Storage API `v1.98.7`.
- **Signing keys:** `deploy/auth/keys.mjs` generates them **on the server only** (`/srv/dsu/app/secrets/auth.env`, mode 600). An ES256 key pair signs user sessions, and an HS256 secret is used for legacy tokens, Storage links and the anon/service keys.
- **Service settings:** `deploy/configure.sh` builds every service's env file from the domain settings plus the secrets files, and never prints them.
- **Database grants:** the standard `auth`/`storage` grants that Supabase's own database image adds were added to `deploy/postgres/setup.sh`. Without them, Storage got "permission denied for schema storage".
- **No restarts on re-run:** `setup.sh` now *reloads* settings and restarts PostgreSQL only when a setting truly needs it. Before, re-running it cut live connections, which briefly broke GoTrue.
- **HTTPS:** Caddy got real Let's Encrypt certificates for the staging names `erp.89-251-29-98.sslip.io` and `api.89-251-29-98.sslip.io`.
- **End-to-end check:** `deploy/auth/verify.mjs`, 14 out of 14 passed:
  - **Login:** the JWKS is published, an admin can create a user, password login works, and the token is ES256 with the right issuer. The backend accepts that token and rejects a tampered one, and a wrong password is refused.
  - **Files:** the private buckets were created, a PDF upload works, a signed link downloads the identical file, the file can't be reached without a link, a tampered link is refused, and removal works.
  - **Clean-up:** the test user was deleted.
- **SMTP is still blank.** Login works, but password-reset and confirmation emails won't send until an SMTP account is added to `secrets/app.env`.

---

## Phase 5: Staging rehearsal (a full dress rehearsal, no real users)

We first run the whole thing on the VPS with a **copy** of the data, on a temporary address (an `sslip.io` name or a staging subdomain), and test it thoroughly.

1. **Copy the live database (read-only):** `pg_dump` reads Supabase and changes nothing there. *Needs your go-ahead, since it touches the live project, even though only to read.*
2. **Restore** it into our Postgres. `npm run db:migrate` should then report nothing pending.
3. **Copy the PDFs** from both Supabase buckets into `/srv/dsu/files`.
4. **Start everything** with `docker compose up -d`.
5. **Test the real flows:**
   - Student login with their existing password, and a password-reset email that arrives
   - Officer: add company, parse a JD PDF, create a drive, release it, run reports
   - Student: view drives, apply, upload a resume, download through a signed link
   - Company portal upload
6. **Load test** with k6: simulate about 1,000 students browsing and applying plus officers running reports. Target: 95% of requests under 400 ms.
7. **Backup drill:** restore last night's backup into a scratch database and check the row counts (for example, 5,082 students).

Only when all of this passes do we move to Phase 8.

**Phase 5 results (rehearsal on the VPS copy):**
- **Live database:** PostgreSQL 17.11, 43 MB, 8 login accounts, 5,082 student records and 3 stored PDFs. Its `auth` schema version is identical to our GoTrue (`20261116120000`).
- **The copy:**
  - Made with `pg_dump` (read-only), in about 1 minute. `deploy/migrate/restore.sh` restores it in about 2 s as one all-or-nothing transaction with zero errors.
  - **All 75 tables match live exactly: 29,087 rows.**
- **Sorting:** the first copy sorted text differently, because live uses ICU `en-US` collation. The database is now created with ICU `en-US` (`setup.sh`), so sorting is identical.
- **Backend checks on the copy:** `migrate` says "already up to date", `db-status` says all applied, and `verify-database` passed (student isolation, staff restrictions, role-escalation denial and so on).
- **Files:** all 3 PDFs were copied (`deploy/migrate/copy-files.mjs`). Each was verified byte-for-byte and matches the SHA-256 the app recorded.
- **Real-account smoke test (temporary accounts on the copy):**
  - Officer reports work on the real data.
  - Student pages answer in about 50 ms.
  - A student calling officer endpoints gets 403.
- **Same report, live vs VPS:** the VPS is 2.4–2.9× faster. For example, `ranking_overview` takes 2,339 ms on live and 943 ms on the VPS. The remaining ~1 s is down to how the report queries are written, which makes them caching candidates later.
- **Load test** (k6 on the VPS, capped at 1.5 cores, 100 student and 3 officer accounts):

  | Students at once | Requests | Failures | Student p95 | Officer-report p95 | Sign-in page p95 | Server CPU busy* |
  |---|---|---|---|---|---|---|
  | 1,000 | 49,244 | 0 | 12.5 ms | 1.40 s | 25 ms | ~38% |
  | 2,000 | 96,109 | 0 | 12.9 ms | 1.41 s | 24 ms | ~50–58% |

  \*CPU busy includes the load-testing tool itself. RAM peaked at 1.7 GB, and swap was never used.
- **Campus Wi-Fi finding:** at 2,000 students, 6% of requests were first refused by the app's own **per-IP rate limit**, because all the traffic came from one IP, just as all of campus Wi-Fi does. Raising the limits made the failures disappear, which proves the cause. `RATE_LIMIT_IP_MAX` is now **60,000/min** (was 20,000, which allows only ~1,800 active campus students).
- **Caddy memory:** Caddy used 194 MB at 2,000 students, so its limit was raised from 128 MB to 256 MB.
- **Pre-existing test failures:** 2 backend tests (interview guardrails and an MCP child-process test) fail with or without these changes, so they're unrelated.
- **Clean-up:** all 103 temporary accounts were removed. The copy again has 8 users and 1 officer. The live credentials and the dumps were deleted from the VPS.
- **Not done yet:** the backup drill (it needs Phase 6), and the SMTP email test (it needs an SMTP account).

---

## Phase 6: Backups (set up before going live)

**What:**
- **Nightly full dump** (`pg_dump -Fc`) of the database.
- **Continuous WAL archiving** with pgBackRest. This is a running log of every change, so we can restore to any minute, not just last night.
- **Files sync** of `/srv/dsu/files`.

Everything is uploaded to **Backblaze B2**, which is cheap off-site storage. We keep 14 daily and 8 weekly copies, and the last 3 days also stay locally.

**Why:** if the server dies, gets hacked or someone deletes data, we can rebuild elsewhere. A backup on the same server isn't a real backup.

**Check:** a monthly test restore, because a backup nobody has restored isn't proven.

---

## Phase 7: Automatic deploys (CI/CD)

**What:** a GitHub Actions workflow. On every push to `main`:
1. Run the tests.
2. Build Docker images for the web and the API.
3. Push them to GitHub Container Registry (GHCR).
4. SSH into the VPS as `deploy` and run `docker compose pull && docker compose up -d`.

There's also a manual run for `testing` → staging.

**Why:** deploying becomes "merge and wait 3–5 minutes", with no manual server work.

**Rollback:** redeploy the previous image tag, which takes about a minute.

The SSH key used by GitHub is a **separate deploy-only key**, not your personal one, so it can be revoked on its own.

---

## Phase 8: Cutover, the real switch (needs explicit approval)

1. Choose a quiet time and announce **30–60 minutes of maintenance**.
2. A day before, lower the DNS TTL to 300 seconds so the switch spreads quickly.
3. Put Render into maintenance mode. Take a **final** database dump and file sync, then restore on the VPS.
4. Point DNS (`erp.<domain>`, `api.<domain>`) at `89.251.29.98`. Caddy gets the HTTPS certificates within seconds.
5. Smoke-test as one officer and one student, then open access.
6. **Everyone logs in once more.** Old login sessions were signed by Supabase's keys, so they aren't valid on our server. Passwords stay the same.
7. **Rollback plan:** keep Render and Supabase **paused, not deleted**, for 7–14 days. If something goes badly wrong, point DNS back. After that, retire them.

**Domain prerequisite:** we need DSU IT to create two A records, `erp.dsu.edu.in` and `api.erp.dsu.edu.in` (or similar), pointing to `89.251.29.98`. Until then, staging uses a free `sslip.io` address.

---

## Monitoring (built 2026-12-01)

**Choice:** open-source tools rather than writing our own. Building storage, charts and alerting ourselves would take weeks and be less reliable. Only the DSU-specific parts are our own code: the API's `/metrics` endpoint and the DSU dashboard.

| Piece | Job | RAM |
|---|---|---|
| VictoriaMetrics v1.156.0 | Stores metrics for 90 days (Prometheus-compatible, uses less RAM than Prometheus) | ~115 MB |
| Grafana 13.3.2 | Dashboards and alerts at `https://monitor.<domain>`, behind a login | ~250 MB (limit 384 MB) |
| node-exporter, postgres-exporter, pgbouncer-exporter, cAdvisor | Server, database, pooler and per-container stats | ~50 MB total |
| Caddy `metrics` | Requests, status codes and latency per site (private port 2020) | 0 |
| API `/metrics` (`src/platform/http/metrics.js`, `prom-client`) | Latency and errors per route pattern, rate-limit hits, DB pool, event-loop delay | ~5 MB |

- **Files:**
  - `deploy/monitoring/`: compose file, `scrape.yml`, and Grafana provisioning
  - `grafana/build-dashboards.py`: generates the DSU dashboard and the 11 alert rules, and fetches the "Node Exporter Full" dashboard
- **Security:**
  - `/metrics` answers only direct private-network requests (Caddy also returns 404 for it), and route labels are patterns, never URLs or user IDs.
  - No monitoring port is published.
  - The `monitor` DB role is read-only statistics (`pg_monitor`).
  - Grafana's admin password is in `secrets/monitoring.env`.
- **Alert rules:**
  - Server: CPU above 85%, RAM above 90%, disk above 80%, swap above 512 MB
  - API: errors above 2%, p95 above 1 s
  - Database: Postgres down, more than 80 connections, PgBouncer queueing
  - A service is unreachable, or a container is missing
- **Alert drill:** stopping `api-2` made two alerts pending after 1 minute and firing after 3. The site stayed up through `api-1`, and the alerts cleared after the restart.
- **Still to do:**
  - **Alert delivery isn't connected yet**, so alerts only show in Grafana. Add Telegram or email later.
  - Add an **external** uptime check (UptimeRobot or Better Stack, free), because the server can't report its own outage.

## Phase 9: Day-to-day operations

| Task | How |
|---|---|
| Uptime alerts | **Uptime Kuma** checks `/health` and both sites every minute and alerts by Telegram or email |
| Viewing logs | **Dozzle**: live container logs in a browser (behind a password) |
| Slow queries | `pg_stat_statements` |
| Security updates | Automatic every night. Monthly reboot when the kernel needs it. |
| Disk | Monthly check of `/srv/dsu/files` and backups (91 GB free today) |
| Backup test | Monthly restore into a scratch database |

**Optional later:**
- Turn on the Cloudflare proxy after testing Jio and Airtel routes.
- Cache heavy officer reports in Valkey.
- Add a second VPS as a hot standby.

---

## Things needed from you

| # | Item | Needed by |
|---|---|---|
| 1 | Move `DSU_ERP Cloud On Fire Details.txt` and `KEY.txt` **out of the repo** (they hold secrets and aren't ignored by git) | Now |
| 2 | Approval to start Phase 1 | Now |
| 3 | DNS records from DSU IT (`erp.` and `api.`), or Cloudflare access | Before Phase 8 (staging can use sslip.io) |
| 4 | SMTP account (Brevo free tier, or Amazon SES) for login emails | Phase 4 |
| 5 | Backblaze B2 account + bucket | Phase 6 |
| 6 | GitHub permission to add Actions secrets and GHCR | Phase 7 |
| 7 | A working OpenRouter key (the current one is invalid) for FRIDAY and the student AI | Any time |
| 8 | Go-ahead for the read-only copy of live Supabase data | Phase 5 |
| 9 | Go-ahead plus a maintenance window for cutover | Phase 8 |

## Rules I follow throughout
- I explain each server change before running it, and run it only with your approval.
- I never print or commit secrets.
- No writes to the live Supabase database and no Render changes without approval.
- Code changes go on `testing` only, staged by file name. No push to `main` without your permission.
- I always keep a way back in: a working SSH session or the panel console before changing SSH, and old hosting paused, not deleted, after cutover.

## Rough timeline
| Phase | Effort |
|---|---|
| 1. Secure the server | ~30 min |
| 2. Database | ~45 min |
| 3. Repo changes | ~half a day |
| 4. Auth + storage | ~2 hours |
| 5. Staging rehearsal + load test | ~1 day |
| 6–7. Backups + CI/CD | ~half a day |
| 8. Cutover | 30–60 min window |
