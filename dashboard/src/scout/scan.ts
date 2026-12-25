import { existsSync, mkdirSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout } from "node:timers/promises";
import { parseView } from "../api/replay";
import { assessRecorded } from "../lib/assess";
import { asResourcePoints } from "../lib/assess/memory";
import { LEVEL_ORDER } from "../lib/findings";
import { episodes } from "../lib/pastAssessments";
import { readScoutConfig } from "./config";

/** Active incidents without any newer recording for this long close as stale. */
export const STALE_INCIDENT_S = 120;

const dayFiles = (dir: string) =>
  existsSync(dir)
    ? readdirSync(dir)
        .filter((name) => /^\d{4}-\d{2}-\d{2}\.sqlite3$/.test(name))
        .sort()
        .map((name) => join(dir, name))
    : [];

const utcDay = (ts: number) => new Date(ts * 1000).toISOString().slice(0, 10);

const isTerminalExit = (incident: ReturnType<typeof episodes>[number]) =>
  incident.type === "monitor" &&
  incident.item.title.startsWith("Target process ended");

// Only the scout store is writable. Short, bounded reads release day-file
// snapshots before assessment and never hold a transaction across passes.
export function scanPass(
  dataDir: string,
  store: DatabaseSync,
  cutoff: number,
  log: (line: string) => void = () => {},
  now?: number,
) {
  const roots = [{ target: "legacy", path: dataDir }];
  const targets = join(dataDir, "targets");
  if (existsSync(targets))
    for (const name of readdirSync(targets))
      if (/^(?:[0-9a-f]{2})+$/.test(name))
        roots.push({
          target: Buffer.from(name, "hex").toString("utf8"),
          path: join(targets, name),
        });

  const resourceDayList = dayFiles(dataDir);
  const resourceDbs = new Map<
    string,
    { db: DatabaseSync; hasSessionTarget: boolean }
  >();
  const openResourceDb = (path: string) => {
    const cached = resourceDbs.get(path);
    if (cached) return cached;
    const db = new DatabaseSync(path, { readOnly: true });
    try {
      const hasSessionTarget = Boolean(
        db
          .prepare("SELECT name FROM sqlite_master WHERE name='session_target'")
          .get(),
      );
      const entry = { db, hasSessionTarget };
      resourceDbs.set(path, entry);
      return entry;
    } catch (error) {
      db.close();
      throw error;
    }
  };

  // Sources that are mid-catchup or failed this pass have unknown progress and
  // must not have their active incidents closed as stale.
  const skipStale = new Set<string>();
  try {
    for (const root of roots) {
      try {
        const cursor = store
          .prepare("SELECT max(ts) AS ts FROM cursor WHERE source=?")
          .get(root.target);
        let after = typeof cursor?.ts === "number" ? cursor.ts : -1;
        for (const file of dayFiles(join(root.path, "replay"))) {
          // Replay day files are UTC-sharded by ts; skip days strictly before cursor.
          if (after >= 0 && Number.isFinite(after)) {
            const fileDay = file.slice(-18, -8);
            if (fileDay < utcDay(after)) continue;
          }
          const db = new DatabaseSync(file, { readOnly: true });
          let rows: Record<string, unknown>[];
          try {
            // One batch per file per pass bounds switch-off latency and memory.
            rows = db
              .prepare(
                "SELECT ts,snapshot FROM process_snapshot WHERE typeof(ts) IN ('integer','real') AND ts>? ORDER BY ts LIMIT 256",
              )
              .all(after);
          } finally {
            db.close();
          }
          if (!rows.length) continue;

          store.exec("BEGIN IMMEDIATE");
          let applied = 0;
          let inWrite = false;
          try {
            for (const row of rows) {
              // Non-numeric timestamps cannot be ordered on the recording timeline.
              if (typeof row.ts !== "number") continue;
              const at = row.ts;
              let view: ReturnType<typeof parseView>;
              try {
                if (typeof row.snapshot !== "string")
                  throw Error("Invalid snapshot");
                view = parseView(JSON.parse(row.snapshot));
              } catch (error) {
                inWrite = true;
                store
                  .prepare(
                    "INSERT INTO cursor VALUES(?,?,?) ON CONFLICT(source,target) DO UPDATE SET ts=excluded.ts",
                  )
                  .run(root.target, at, root.target);
                inWrite = false;
                applied++;
                after = at;
                log(
                  `tri-scout recording ${file} at ${String(at)}: ${String(error)}`,
                );
                continue;
              }
              const session = view.health.session ?? "";
              let target = root.target;
              const points = [];
              const minDay = utcDay(at - 360);
              const maxDay = utcDay(at);
              for (const resourceFile of resourceDayList) {
                const day = resourceFile.slice(-18, -8);
                if (day < minDay || day > maxDay) continue;
                const { db: resources, hasSessionTarget } =
                  openResourceDb(resourceFile);
                if (root.target === "legacy" && hasSessionTarget) {
                  const mapping = resources
                    .prepare(
                      "SELECT host,target FROM session_target WHERE session=?",
                    )
                    .get(session);
                  if (
                    typeof mapping?.host === "string" &&
                    typeof mapping.target === "string"
                  )
                    target = `${mapping.host}/${mapping.target}`;
                }
                for (const point of resources
                  .prepare(
                    "SELECT ts,pid,elapsed_s,rss_bytes FROM resource_sample WHERE ts>=? AND ts<=? AND session=? ORDER BY ts",
                  )
                  .all(at - 360, at, session)) {
                  if (
                    typeof point.ts !== "number" ||
                    typeof point.pid !== "number"
                  )
                    throw Error(`Invalid resource row in ${resourceFile}`);
                  points.push({
                    ts: point.ts,
                    pid: point.pid,
                    elapsed_s:
                      typeof point.elapsed_s === "number"
                        ? point.elapsed_s
                        : null,
                    rss_bytes:
                      typeof point.rss_bytes === "number"
                        ? point.rss_bytes
                        : null,
                  });
                }
              }
              const incidents = episodes([
                {
                  at: row.ts,
                  findings: assessRecorded(
                    view,
                    row.ts,
                    asResourcePoints(points),
                  ),
                },
              ]);
              const hasExit = incidents.some(isTerminalExit);
              inWrite = true;
              const active = store
                .prepare(
                  "SELECT id,key,last FROM incident WHERE target=? AND source=? AND active=1",
                )
                .all(target, root.target);
              store
                .prepare(
                  "UPDATE incident SET active=0, close_reason=? WHERE target=? AND source=? AND active=1",
                )
                .run(
                  hasExit ? "process_ended" : "recovered",
                  target,
                  root.target,
                );
              for (const incident of incidents) {
                const terminal = isTerminalExit(incident);
                // A session change ends continuity. Terminal exits use a stable
                // per-session key ID so repeated absent recordings update one row.
                const previous = terminal
                  ? undefined
                  : active.find(
                      (item) => item.key === `${session}|${incident.key}`,
                    );
                const id = terminal
                  ? JSON.stringify([root.target, session, incident.key])
                  : typeof previous?.id === "string"
                    ? previous.id
                    : JSON.stringify([root.target, session, incident.id]);
                const peak =
                  typeof incident.item.magnitude === "number" &&
                  Number.isFinite(incident.item.magnitude)
                    ? incident.item.magnitude
                    : null;
                store
                  .prepare(
                    `INSERT INTO incident(target,id,key,first,last,count,rank,detail,active,source,peak,close_reason)
                VALUES(?,?,?,?,?,1,?,?,?,?,?,?)
                ON CONFLICT(target,id) DO UPDATE SET
                  last=excluded.last,
                  count=incident.count+1,
                  detail=CASE
                    WHEN excluded.rank<incident.rank THEN excluded.detail
                    WHEN excluded.rank=incident.rank AND excluded.peak IS NOT NULL
                      AND (incident.peak IS NULL OR excluded.peak>incident.peak) THEN excluded.detail
                    ELSE incident.detail
                  END,
                  peak=CASE
                    WHEN excluded.rank<incident.rank THEN excluded.peak
                    WHEN excluded.rank=incident.rank THEN
                      CASE
                        WHEN incident.peak IS NULL THEN excluded.peak
                        WHEN excluded.peak IS NULL THEN incident.peak
                        WHEN excluded.peak>incident.peak THEN excluded.peak
                        ELSE incident.peak
                      END
                    ELSE incident.peak
                  END,
                  rank=min(incident.rank,excluded.rank),
                  active=excluded.active,
                  close_reason=excluded.close_reason`,
                  )
                  .run(
                    target,
                    id,
                    `${session}|${incident.key}`,
                    incident.first,
                    incident.last,
                    LEVEL_ORDER.indexOf(incident.level),
                    JSON.stringify(incident),
                    terminal ? 0 : 1,
                    root.target,
                    peak,
                    terminal ? "process_ended" : null,
                  );
              }
              store
                .prepare(
                  "INSERT INTO cursor VALUES(?,?,?) ON CONFLICT(source,target) DO UPDATE SET ts=excluded.ts",
                )
                .run(target, at, root.target);
              inWrite = false;
              applied++;
              after = row.ts;
            }
            store.exec("COMMIT");
          } catch (error) {
            if (!inWrite && applied > 0) {
              // Preserve the valid prefix processed before a read/parse error.
              store.exec("COMMIT");
            } else {
              store.exec("ROLLBACK");
            }
            throw error;
          }
          // Finish an older day before advancing the target cursor into the next.
          if (rows.length === 256) {
            skipStale.add(root.target);
            break;
          }
        }
      } catch (error) {
        skipStale.add(root.target);
        log(`tri-scout source ${root.path}: ${String(error)}`);
      }
    }
  } finally {
    for (const entry of resourceDbs.values()) entry.db.close();
  }

  // Close orphaned active incidents whose targets stopped recording past STALE_INCIDENT_S.
  if (typeof now === "number" && Number.isFinite(now)) {
    const staleBefore = now - STALE_INCIDENT_S;
    if (skipStale.size === 0) {
      store
        .prepare(
          "UPDATE incident SET active=0, close_reason='stale' WHERE active=1 AND last<?",
        )
        .run(staleBefore);
    } else {
      const candidates = store
        .prepare(
          "SELECT target,id,source FROM incident WHERE active=1 AND last<?",
        )
        .all(staleBefore);
      const toClose = candidates.filter(
        (row) =>
          !(typeof row.source === "string" && skipStale.has(row.source)) &&
          typeof row.target === "string" &&
          typeof row.id === "string",
      );
      if (toClose.length) {
        store.exec("BEGIN IMMEDIATE");
        try {
          const closeStale = store.prepare(
            "UPDATE incident SET active=0, close_reason='stale' WHERE target=? AND id=?",
          );
          for (const row of toClose)
            closeStale.run(String(row.target), String(row.id));
          store.exec("COMMIT");
        } catch (error) {
          store.exec("ROLLBACK");
          throw error;
        }
      }
    }
  }
  store.prepare("DELETE FROM incident WHERE last<?").run(cutoff);
}

export function openIncidentStore(path: string) {
  mkdirSync(resolve(path, ".."), { recursive: true });
  const store = new DatabaseSync(path);
  store.exec(`PRAGMA journal_mode=WAL;
    CREATE TABLE IF NOT EXISTS incident(target TEXT NOT NULL,id TEXT NOT NULL,key TEXT NOT NULL,first REAL NOT NULL,last REAL NOT NULL,count INTEGER NOT NULL,rank INTEGER NOT NULL,detail TEXT NOT NULL,active INTEGER NOT NULL,source TEXT NOT NULL DEFAULT 'legacy',peak REAL,close_reason TEXT,PRIMARY KEY(target,id));
    CREATE TABLE IF NOT EXISTS cursor(target TEXT NOT NULL,ts REAL NOT NULL,source TEXT NOT NULL,PRIMARY KEY(source,target));`);
  const columns = new Set(
    store
      .prepare("PRAGMA table_info(incident)")
      .all()
      .map((column) => String(column.name)),
  );
  // Preserve progress and continuity from stores made before source isolation.
  if (!columns.has("source")) {
    store.exec(`BEGIN IMMEDIATE;
      ALTER TABLE incident ADD COLUMN source TEXT NOT NULL DEFAULT 'legacy';
      UPDATE incident SET source=coalesce((SELECT source FROM cursor WHERE cursor.target=incident.target),'legacy');
      ALTER TABLE cursor RENAME TO old_cursor;
      CREATE TABLE cursor(target TEXT NOT NULL,ts REAL NOT NULL,source TEXT NOT NULL,PRIMARY KEY(source,target));
      INSERT INTO cursor SELECT target,ts,source FROM old_cursor;
      DROP TABLE old_cursor;
      COMMIT;`);
  }
  if (!columns.has("peak"))
    store.exec("ALTER TABLE incident ADD COLUMN peak REAL");
  if (!columns.has("close_reason"))
    store.exec("ALTER TABLE incident ADD COLUMN close_reason TEXT");
  return store;
}

export async function scan({
  configPath,
  log,
}: {
  configPath: string;
  log: (line: string) => void;
}): Promise<number> {
  let store: DatabaseSync | undefined;
  const home = process.env.TRIANGULATOR_HOME ?? join(homedir(), "triangulator");
  try {
    for (;;) {
      const config = readScoutConfig(configPath);
      if (config.kind === "off") {
        log(`tri-scout is disabled (${config.reason}).`);
        return 2;
      }
      store ??= openIncidentStore(join(home, "data/scout/incidents.sqlite3"));
      const now = Date.now() / 1000;
      try {
        scanPass(
          resolve(home, config.dataDir),
          store,
          now - config.retentionDays * 86400,
          log,
          now,
        );
      } catch (error) {
        log(
          `tri-scout scan: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
      await setTimeout(1000);
    }
  } finally {
    store?.close();
  }
}
