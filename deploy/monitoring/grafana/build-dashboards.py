"""Builds the DSU Grafana dashboards as JSON (run after editing panels):
    python deploy/monitoring/grafana/build-dashboards.py
Writes dashboards/dsu-overview.json and refreshes dashboards/node-exporter-full.json
(grafana.com dashboard 1860) wired to the VictoriaMetrics data source (uid "vm").
"""
import itertools
import json
import pathlib
import urllib.request

OUT = pathlib.Path(__file__).parent / "dashboards"
DS = {"type": "prometheus", "uid": "vm"}
pid = itertools.count(1)


def ts(title, exprs, unit="short", w=12, h=8, stack=False, desc="", minv=None, maxv=None, thresholds=None):
    defaults = {"unit": unit, "custom": {"lineWidth": 1, "fillOpacity": 12, "showPoints": "never",
                                         "stacking": {"mode": "normal" if stack else "none"}}}
    if minv is not None:
        defaults["min"] = minv
    if maxv is not None:
        defaults["max"] = maxv
    if thresholds:
        defaults["thresholds"] = {"mode": "absolute", "steps": thresholds}
        defaults["custom"]["thresholdsStyle"] = {"mode": "line"}
    return {"id": next(pid), "type": "timeseries", "title": title, "description": desc, "datasource": DS,
            "gridPos": {"w": w, "h": h}, "fieldConfig": {"defaults": defaults, "overrides": []},
            "options": {"legend": {"displayMode": "list", "placement": "bottom", "showLegend": True},
                        "tooltip": {"mode": "multi", "sort": "desc"}},
            "targets": [{"refId": chr(65 + i), "datasource": DS, "expr": e, "legendFormat": l}
                        for i, (e, l) in enumerate(exprs)]}


def stat(title, expr, unit="short", w=4, h=4, steps=None, desc="", decimals=None):
    defaults = {"unit": unit, "thresholds": {"mode": "absolute", "steps": steps or [{"color": "green", "value": None}]}}
    if decimals is not None:
        defaults["decimals"] = decimals
    return {"id": next(pid), "type": "stat", "title": title, "description": desc, "datasource": DS,
            "gridPos": {"w": w, "h": h}, "fieldConfig": {"defaults": defaults, "overrides": []},
            "options": {"reduceOptions": {"calcs": ["lastNotNull"], "fields": "", "values": False},
                        "colorMode": "background", "graphMode": "area", "justifyMode": "center", "textMode": "value"},
            "targets": [{"refId": "A", "datasource": DS, "expr": expr}]}


def row(title):
    return {"id": next(pid), "type": "row", "title": title, "collapsed": False,
            "gridPos": {"w": 24, "h": 1}, "panels": []}


def layout(panels):
    x = y = rowh = 0
    for p in panels:
        g = p["gridPos"]
        if p["type"] == "row" or x + g["w"] > 24:
            y += rowh
            x = rowh = 0
        g["x"], g["y"] = x, y
        if p["type"] == "row":
            y += 1
            continue
        x += g["w"]
        rowh = max(rowh, g["h"])
    return panels


def gyr(orange, red):
    return [{"color": "green", "value": None}, {"color": "orange", "value": orange}, {"color": "red", "value": red}]


API = "dsu_http_request_duration_seconds"
SVC = "container_label_com_docker_compose_service"
CPU = '100 * (1 - avg(rate(node_cpu_seconds_total{mode="idle"}[2m])))'
MEM = "100 * (1 - node_memory_MemAvailable_bytes / node_memory_MemTotal_bytes)"
DISK = '100 * (1 - node_filesystem_avail_bytes{mountpoint="/"} / node_filesystem_size_bytes{mountpoint="/"})'
DB = 'datname="dsu"'

overview = [
    row("Right now"),
    stat("Server CPU", CPU, "percent", steps=gyr(70, 85), decimals=0),
    stat("Server RAM", MEM, "percent", steps=gyr(80, 90), decimals=0),
    stat("Disk used", DISK, "percent", steps=gyr(70, 80), decimals=0),
    stat("Swap used", "node_memory_SwapTotal_bytes - node_memory_SwapFree_bytes", "bytes", steps=gyr(1, 536870912),
         desc="Any swap use means RAM ran short at some point."),
    stat("API requests / s", f"sum(rate({API}_count[2m]))", "reqps", decimals=1),
    stat("API errors (5xx)",
         f'100 * sum(rate({API}_count{{status=~"5.."}}[5m])) / clamp_min(sum(rate({API}_count[5m])), 0.001)',
         "percent", steps=gyr(1, 2), decimals=2),
    stat("API p95 latency", f"histogram_quantile(0.95, sum by (le) (rate({API}_bucket[5m])))", "s",
         steps=gyr(0.5, 1), decimals=2),
    stat("Rate-limited / min", "sum(rate(dsu_rate_limited_total[5m])) * 60", "short", steps=gyr(1, 30), decimals=0,
         desc="Requests refused by the app's rate limits. Sustained values on campus mean RATE_LIMIT_IP_MAX is too low."),
    stat("Postgres up", "pg_up", "none", steps=[{"color": "red", "value": None}, {"color": "green", "value": 1}]),
    stat("DB connections", f"sum(pg_stat_activity_count{{{DB}}})", "short", steps=gyr(60, 80)),
    stat("PgBouncer waiting", "sum(pgbouncer_pools_client_waiting_connections)", "short", steps=gyr(5, 20),
         desc="Requests queued for a database connection. Should stay at 0."),
    stat("Containers running", f'count(container_last_seen{{{SVC}!=""}})', "short"),

    row("Traffic"),
    ts("Requests by site (Caddy)", [("sum by (host) (rate(caddy_http_requests_total[2m]))", "{{host}}")], "reqps"),
    ts("Responses by status code (Caddy)",
       [("sum by (code) (rate(caddy_http_request_duration_seconds_count[2m]))", "{{code}}")], "reqps", stack=True),
    ts("API latency (p50 / p95 / p99)", [
        (f"histogram_quantile(0.50, sum by (le) (rate({API}_bucket[5m])))", "p50"),
        (f"histogram_quantile(0.95, sum by (le) (rate({API}_bucket[5m])))", "p95"),
        (f"histogram_quantile(0.99, sum by (le) (rate({API}_bucket[5m])))", "p99")], "s"),
    ts("Slowest API routes (p95)",
       [(f"topk(8, histogram_quantile(0.95, sum by (le, route) (rate({API}_bucket[10m]))))", "{{route}}")], "s"),
    ts("Busiest API routes", [(f"topk(8, sum by (route) (rate({API}_count[5m])))", "{{route}}")], "reqps"),
    ts("API errors and limits", [
        (f'sum by (status) (rate({API}_count{{status=~"5.."}}[5m]))', "HTTP {{status}}"),
        ("sum by (limit) (rate(dsu_rate_limited_total[5m]))", "rate-limited ({{limit}})")], "reqps"),

    row("Server"),
    ts("CPU by mode", [('100 * sum by (mode) (rate(node_cpu_seconds_total{mode!="idle"}[2m])) '
                        '/ scalar(count(node_cpu_seconds_total{mode="idle"}))', "{{mode}}")],
       "percent", stack=True, minv=0, maxv=100),
    ts("Memory", [("node_memory_MemTotal_bytes - node_memory_MemAvailable_bytes", "used"),
                  ("node_memory_Cached_bytes + node_memory_Buffers_bytes", "cache"),
                  ("node_memory_SwapTotal_bytes - node_memory_SwapFree_bytes", "swap used")], "bytes"),
    ts("Load average (6 cores)", [("node_load1", "1 min"), ("node_load5", "5 min")], "short",
       thresholds=[{"color": "green", "value": None}, {"color": "red", "value": 6}]),
    ts("Network (public interface)", [
        ('sum(rate(node_network_receive_bytes_total{device!~"lo|veth.*|br-.*|docker.*"}[2m]))', "in"),
        ('sum(rate(node_network_transmit_bytes_total{device!~"lo|veth.*|br-.*|docker.*"}[2m]))', "out")], "Bps"),
    ts("Disk I/O", [("sum(rate(node_disk_read_bytes_total[2m]))", "read"),
                    ("sum(rate(node_disk_written_bytes_total[2m]))", "write")], "Bps"),
    ts("Disk space left (/)", [('node_filesystem_avail_bytes{mountpoint="/"}', "free")], "bytes"),

    row("Containers"),
    ts("CPU per container (1 core = 100%)",
       [(f'100 * sum by ({SVC}) (rate(container_cpu_usage_seconds_total{{{SVC}!=""}}[2m]))', "{{" + SVC + "}}")],
       "percent"),
    ts("Memory per container",
       [(f'sum by ({SVC}) (container_memory_working_set_bytes{{{SVC}!=""}})', "{{" + SVC + "}}")], "bytes"),
    ts("API event-loop delay (p99)", [('nodejs_eventloop_lag_p99_seconds{job="api"}', "{{process}}")], "s",
       desc="Above ~0.1 s means a Node process is CPU-bound and every request on it waits."),
    ts("API database pool", [("sum by (process, state) (dsu_db_pool_connections)", "{{process}} {{state}}")], "short"),

    row("Email (Gmail first, then Brevo)"),
    stat("Emails sent today", "sum(dsu_mail_sent_today)", "short", decimals=0,
         desc="All providers, IST calendar day. Combined limit = sum of the daily limits."),
    stat("Daily email limit used", "100 * sum(dsu_mail_sent_today) / clamp_min(sum(dsu_mail_daily_limit), 1)",
         "percent", steps=gyr(75, 90), decimals=0),
    stat("Gmail exhausted today", 'max(dsu_mail_exhausted{provider="gmail"}) or vector(0)', "none",
         steps=[{"color": "green", "value": None}, {"color": "orange", "value": 1}],
         desc="1 = Gmail reported its quota is used up; mail is going through Brevo."),
    stat("Failed delivery attempts today", "sum(dsu_mail_failed_today)", "short", steps=gyr(1, 10), decimals=0),
    ts("Emails today by provider (vs. limit)", [
        ("dsu_mail_sent_today", "{{provider}} sent"),
        ("dsu_mail_daily_limit", "{{provider}} limit")], "short", w=24),

    row("Database"),
    ts("Transactions per second", [(f"sum(rate(pg_stat_database_xact_commit{{{DB}}}[2m]))", "commits"),
                                   (f"sum(rate(pg_stat_database_xact_rollback{{{DB}}}[2m]))", "rollbacks")], "ops"),
    ts("Cache hit ratio", [(f"100 * sum(rate(pg_stat_database_blks_hit{{{DB}}}[5m])) / clamp_min("
                            f"sum(rate(pg_stat_database_blks_hit{{{DB}}}[5m])) + "
                            f"sum(rate(pg_stat_database_blks_read{{{DB}}}[5m])), 1)", "hit %")],
       "percent", maxv=100, desc="Below ~99% means the data no longer fits in RAM."),
    ts("Connections by state", [(f"sum by (state) (pg_stat_activity_count{{{DB}}})", "{{state}}")], "short", stack=True),
    ts("PgBouncer", [("sum(pgbouncer_pools_client_active_connections)", "clients active"),
                     ("sum(pgbouncer_pools_client_waiting_connections)", "clients waiting"),
                     ("sum(pgbouncer_pools_server_active_connections)", "server connections in use")], "short"),
    ts("Slowest queries (mean ms, top 8)",
       [("topk(8, rate(pg_stat_statements_seconds_total[10m]) / "
         "clamp_min(rate(pg_stat_statements_calls_total[10m]), 0.0001) * 1000)", "{{queryid}}")], "ms",
       desc="Find the SQL with: select query from extensions.pg_stat_statements where queryid = <id>"),
    ts("Database size", [(f"pg_database_size_bytes{{{DB}}}", "dsu")], "bytes"),
]

dashboard = {"uid": "dsu-overview", "title": "DSU ERP Overview", "tags": ["dsu"], "timezone": "browser",
             "refresh": "30s", "schemaVersion": 39, "time": {"from": "now-6h", "to": "now"}, "editable": False,
             "graphTooltip": 1, "templating": {"list": []}, "annotations": {"list": []}, "panels": layout(overview)}
OUT.mkdir(exist_ok=True)
(OUT / "dsu-overview.json").write_text(json.dumps(dashboard, indent=1), encoding="utf-8")
print("dsu-overview.json:", sum(p["type"] != "row" for p in overview), "panels")

# Alert rules (Grafana unified alerting). No contact point yet: firing alerts
# show under Alerting > Alert rules; add Telegram/email later in one place.
def rule(uid, title, expr, op, value, for_, summary, severity="warning"):
    return {"uid": uid, "title": title, "condition": "C", "for": for_,
            "noDataState": "OK", "execErrState": "Error",
            "labels": {"severity": severity}, "annotations": {"summary": summary},
            "data": [
                {"refId": "A", "relativeTimeRange": {"from": 600, "to": 0}, "datasourceUid": "vm",
                 "model": {"refId": "A", "expr": expr, "instant": True}},
                {"refId": "C", "datasourceUid": "__expr__",
                 "model": {"refId": "C", "type": "threshold", "expression": "A",
                           "conditions": [{"evaluator": {"type": op, "params": [value]}}]}},
            ]}


EXPECTED_CONTAINERS = 8  # caddy, web, api-1, api-2, gotrue, storage, mailrelay, valkey
rules = [
    rule("server-cpu", "Server CPU above 85%", CPU, "gt", 85, "10m",
         "CPU has been above 85% for 10 minutes. Check the Containers row for the busy service."),
    rule("server-ram", "Server RAM above 90%", MEM, "gt", 90, "5m", "Memory is nearly full; swap will start."),
    rule("server-disk", "Disk above 80%", DISK, "gt", 80, "5m", "Disk is filling up (backups, uploads, logs)."),
    rule("server-swap", "Swap in use (over 512 MB)", "node_memory_SwapTotal_bytes - node_memory_SwapFree_bytes",
         "gt", 536870912, "10m", "The server ran out of RAM and is swapping; pages will slow down."),
    rule("api-errors", "API errors above 2%",
         f'100 * sum(rate({API}_count{{status=~"5.."}}[5m])) / clamp_min(sum(rate({API}_count[5m])), 0.001)',
         "gt", 2, "5m", "More than 2% of API requests are failing with 5xx.", "critical"),
    rule("api-slow", "API p95 above 1 s", f"histogram_quantile(0.95, sum by (le) (rate({API}_bucket[5m])))",
         "gt", 1, "10m", "Most API requests are getting slow."),
    rule("postgres-down", "PostgreSQL down", "min(pg_up)", "lt", 1, "1m", "The database is not answering.", "critical"),
    rule("postgres-connections", "PostgreSQL connections above 80", f"sum(pg_stat_activity_count{{{DB}}})",
         "gt", 80, "5m", "Close to max_connections (100)."),
    rule("pgbouncer-waiting", "Requests waiting for a database connection",
         "sum(pgbouncer_pools_client_waiting_connections)", "gt", 10, "5m",
         "PgBouncer pool is exhausted; requests are queueing."),
    rule("mail-limit", "Email daily limit nearly used up",
         "100 * sum(dsu_mail_sent_today) / clamp_min(sum(dsu_mail_daily_limit), 1)", "gt", 90, "1m",
         "Over 90% of today's Gmail + Brevo email allowance is used. Further emails will fail until tomorrow."),
    rule("scrape-down", "A monitored service stopped responding", "min(up)", "lt", 1, "2m",
         "One of the services (API, Caddy, Postgres, PgBouncer, exporters) is not reachable.", "critical"),
    rule("containers-missing", "An app container is not running",
         'count(container_last_seen{container_label_com_docker_compose_project="dsu"})',
         "lt", EXPECTED_CONTAINERS, "2m", "Fewer app containers are running than expected.", "critical"),
]
alerting = {"apiVersion": 1, "groups": [{"orgId": 1, "name": "dsu", "folder": "DSU ERP", "interval": "1m",
                                          "rules": rules}]}
alert_dir = OUT.parent / "provisioning" / "alerting"
alert_dir.mkdir(parents=True, exist_ok=True)
(alert_dir / "dsu-rules.yaml").write_text(json.dumps(alerting, indent=1), encoding="utf-8")
print("alert rules:", len(rules))

# Community "Node Exporter Full" (id 1860) for deep server investigation.
raw = urllib.request.urlopen("https://grafana.com/api/dashboards/1860/revisions/latest/download", timeout=30).read()
text = raw.decode("utf-8").replace("${ds_prometheus}", "vm").replace("${DS_PROMETHEUS}", "vm")
node = json.loads(text)
for key in ("__inputs", "__requires", "__elements"):
    node.pop(key, None)
node.update(uid="node-full", id=None, editable=False)
for var in node.get("templating", {}).get("list", []):
    if var.get("type") == "datasource":
        var["current"] = {"text": "VictoriaMetrics", "value": "vm"}
(OUT / "node-exporter-full.json").write_text(json.dumps(node), encoding="utf-8")
print("node-exporter-full.json:", node.get("title"))
