export interface BucketEdge {
  readonly lo_ns: number;
  readonly hi_ns: number;
}

export interface PipelineHistogram {
  readonly count: number;
  readonly p50_ns: number;
  readonly p95_ns: number;
  readonly p99_ns: number;
  readonly p999_ns: number;
  readonly max_ns: number;
  readonly mean_ns: number;
  readonly buckets: readonly number[];
}

/** One stored slow message in one stage. */
export interface PipelineSpan {
  readonly stage_id: number;
  readonly msg_id: string;
  /** Nanoseconds after `PipelineSpans.base_ns`. */
  readonly start_ns: number;
  readonly wait_ns: number;
  readonly svc_ns: number;
  readonly tid: number;
  readonly flags: number;
}

export interface PipelineSpans {
  /** Unix time in nanoseconds: too long for a number. */
  readonly base_ns: string;
  /** True when the range has more than these, all of them shorter. */
  readonly truncated: boolean;
  readonly spans: readonly PipelineSpan[];
}

export interface PipelineStage {
  readonly id: number;
  readonly parent_id: number;
  readonly is_substage: boolean;
  readonly name: string;
  readonly sla_ns: number;
  readonly queue_capacity: number;
  readonly enqueued: number;
  readonly dequeued: number;
  readonly exited: number;
  readonly dropped: number;
  readonly max_queue_depth: number;
  readonly rate_hz: number;
  readonly sla_breaches: number;
  readonly wait: PipelineHistogram;
  readonly svc: PipelineHistogram;
}

export interface PipelineSeriesPoint {
  readonly ts: number;
  readonly stage_id: number;
  readonly rate_hz: number;
  readonly max_queue_depth: number;
  readonly wait_p50_ns: number;
  readonly wait_p99_ns: number;
  readonly wait_max_ns: number;
  readonly svc_p50_ns: number;
  readonly svc_p99_ns: number;
  readonly svc_max_ns: number;
}

export interface PipelineHistory {
  readonly pipeline_name: string;
  readonly session?: string | null;
  readonly bucket_s: number;
  readonly truncated: boolean;
  readonly ring_drops: number;
  readonly bucket_edges: readonly BucketEdge[];
  readonly stages: readonly PipelineStage[];
  readonly series: readonly PipelineSeriesPoint[];
}

export interface PipelineSeenThread {
  readonly tid: number;
  readonly spans: number;
  readonly drops: number;
  readonly age_s: number;
}

export interface PipelineRecentTicks {
  readonly ts: readonly number[];
  readonly rate_hz: readonly number[];
  readonly queue_depth: readonly number[];
  readonly max_queue_depth: readonly number[];
  readonly in_service: readonly number[];
  readonly exited_delta: readonly number[];
  readonly dropped_delta: readonly number[];
  readonly timed: readonly number[];
  readonly wait_p50_ns: readonly number[];
  readonly wait_p99_ns: readonly number[];
  readonly svc_p50_ns: readonly number[];
  readonly svc_p99_ns: readonly number[];
  readonly svc_max_ns: readonly number[];
}

export interface PipelineLiveStage extends PipelineStage {
  readonly queue_depth: number;
  readonly peak_3s_queue_depth: number;
  readonly in_service: number;
  readonly rate_1s_hz: number;
  readonly drop_rate_1s_hz: number;
  readonly timed_1s: number;
  readonly done_1s: number;
  readonly little_l: number;
  readonly util_rho: number;
  readonly peak_3s_sla_breach: boolean;
  readonly peak_3s_wait_p999_ns: number;
  readonly peak_3s_svc_p999_ns: number;
  readonly threads: readonly PipelineSeenThread[];
  readonly recent: PipelineRecentTicks;
  readonly session_wait: PipelineHistogram;
  readonly session_svc: PipelineHistogram;
}

export interface PipelineLiveSpan {
  readonly ts: number;
  readonly stage_id: number;
  readonly stage_name: string;
  readonly msg_id: string;
  readonly wait_ns: number;
  readonly svc_ns: number;
  readonly drop_reason: number;
  readonly tid: number;
  readonly flags: number;
}

export interface PipelineLive {
  readonly pipeline_name: string;
  readonly session: string;
  readonly pid: number;
  readonly updated: number;
  readonly stale: boolean;
  readonly ring_drops: number;
  readonly stages: readonly PipelineLiveStage[];
  readonly tail_spans: readonly PipelineLiveSpan[];
}

/** Formats a message rate cleanly: 0/s, 420/s, 12.4k/s, 1.25M/s. */
export function formatRate(hz: number): string {
  if (!Number.isFinite(hz) || hz <= 0) return "0/s";
  if (hz >= 1e6) return `${String(+(hz / 1e6).toPrecision(3))}M/s`;
  if (hz >= 1e3) return `${String(+(hz / 1e3).toPrecision(3))}k/s`;
  if (hz >= 10) return `${String(Math.round(hz))}/s`;
  return `${String(+hz.toPrecision(2))}/s`;
}

/** A time with three digits: 6.66 µs, 112 ms. */
export function formatNs(ns: number): string {
  if (!Number.isFinite(ns) || ns <= 0) return "0";
  const units = [
    [1, "ns"],
    [1e3, "µs"],
    [1e6, "ms"],
    [1e9, "s"],
  ] as const;
  // 999.6 µs rounds to 1 ms, not to 1000 µs.
  const [size, unit] =
    units.findLast(([least]) => ns >= least * 0.9995) ?? units[0];
  const value = ns / size;
  return `${String(value >= 100 ? Math.round(value) : +value.toPrecision(3))} ${unit}`;
}

function numField(obj: Record<string, unknown>, key: string): number {
  const val = obj[key];
  return typeof val === "number" && Number.isFinite(val) ? val : 0;
}

function strField(obj: Record<string, unknown>, key: string): string {
  const val = obj[key];
  return typeof val === "string" ? val : "";
}

function boolField(obj: Record<string, unknown>, key: string): boolean {
  return obj[key] === true;
}

function parseHistogram(raw: unknown): PipelineHistogram {
  if (!isRecord(raw)) {
    return {
      count: 0,
      p50_ns: 0,
      p95_ns: 0,
      p99_ns: 0,
      p999_ns: 0,
      max_ns: 0,
      mean_ns: 0,
      buckets: [],
    };
  }
  const rawBuckets = Array.isArray(raw.buckets) ? raw.buckets : [];
  const buckets = rawBuckets.map((v) =>
    typeof v === "number" && Number.isFinite(v) ? v : 0,
  );
  return {
    count: numField(raw, "count"),
    p50_ns: numField(raw, "p50_ns"),
    p95_ns: numField(raw, "p95_ns"),
    p99_ns: numField(raw, "p99_ns"),
    p999_ns: numField(raw, "p999_ns"),
    max_ns: numField(raw, "max_ns"),
    mean_ns: numField(raw, "mean_ns"),
    buckets,
  };
}

function parseEdges(raw: unknown): readonly BucketEdge[] {
  if (!Array.isArray(raw)) return [];
  return raw.filter(isRecord).map((e) => ({
    lo_ns: numField(e, "lo_ns"),
    hi_ns: numField(e, "hi_ns"),
  }));
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

export function parsePipelineSpans(raw: unknown): PipelineSpans {
  if (!isRecord(raw) || !Array.isArray(raw.spans))
    return { base_ns: "0", truncated: false, spans: [] };
  return {
    base_ns: strField(raw, "base_ns"),
    truncated: boolField(raw, "truncated"),
    spans: raw.spans.filter(isRecord).map((span) => ({
      stage_id: numField(span, "stage_id"),
      msg_id: strField(span, "msg_id"),
      start_ns: numField(span, "start_ns"),
      wait_ns: numField(span, "wait_ns"),
      svc_ns: numField(span, "svc_ns"),
      tid: numField(span, "tid"),
      flags: numField(span, "flags"),
    })),
  };
}

/** Null when the range has no data. */
export function parsePipelineHistory(raw: unknown): PipelineHistory | null {
  if (!isRecord(raw) || raw.available !== true || !Array.isArray(raw.stages)) {
    return null;
  }
  const stages: PipelineStage[] = raw.stages.filter(isRecord).map((s) => ({
    id: numField(s, "id"),
    parent_id: numField(s, "parent_id"),
    is_substage: boolField(s, "is_substage"),
    name: strField(s, "name"),
    sla_ns: numField(s, "sla_ns"),
    queue_capacity: numField(s, "queue_capacity"),
    enqueued: numField(s, "enqueued"),
    dequeued: numField(s, "dequeued"),
    exited: numField(s, "exited"),
    dropped: numField(s, "dropped"),
    max_queue_depth: numField(s, "max_queue_depth"),
    rate_hz: numField(s, "rate_hz"),
    sla_breaches: numField(s, "sla_breaches"),
    wait: parseHistogram(s.wait),
    svc: parseHistogram(s.svc),
  }));
  const rawSeries = Array.isArray(raw.series) ? raw.series : [];
  const series: PipelineSeriesPoint[] = rawSeries
    .filter(isRecord)
    .map((pt) => ({
      ts: numField(pt, "ts"),
      stage_id: numField(pt, "stage_id"),
      rate_hz: numField(pt, "rate_hz"),
      max_queue_depth: numField(pt, "max_queue_depth"),
      wait_p50_ns: numField(pt, "wait_p50_ns"),
      wait_p99_ns: numField(pt, "wait_p99_ns"),
      wait_max_ns: numField(pt, "wait_max_ns"),
      svc_p50_ns: numField(pt, "svc_p50_ns"),
      svc_p99_ns: numField(pt, "svc_p99_ns"),
      svc_max_ns: numField(pt, "svc_max_ns"),
    }));
  return {
    pipeline_name: strField(raw, "pipeline_name"),
    session: typeof raw.session === "string" ? raw.session : null,
    bucket_s: numField(raw, "bucket_s"),
    truncated: boolField(raw, "truncated"),
    ring_drops: numField(raw, "ring_drops"),
    bucket_edges: parseEdges(raw.bucket_edges),
    stages,
    series,
  };
}

function numArray(
  obj: Record<string, unknown>,
  key: string,
): readonly number[] {
  const raw = obj[key];
  if (!Array.isArray(raw)) return [];
  return raw.map((value) =>
    typeof value === "number" && Number.isFinite(value) ? value : 0,
  );
}

function parseRecentTicks(raw: unknown): PipelineRecentTicks {
  if (!isRecord(raw)) {
    return {
      ts: [],
      rate_hz: [],
      queue_depth: [],
      max_queue_depth: [],
      in_service: [],
      exited_delta: [],
      dropped_delta: [],
      timed: [],
      wait_p50_ns: [],
      wait_p99_ns: [],
      svc_p50_ns: [],
      svc_p99_ns: [],
      svc_max_ns: [],
    };
  }
  return {
    ts: numArray(raw, "ts"),
    rate_hz: numArray(raw, "rate_hz"),
    queue_depth: numArray(raw, "queue_depth"),
    max_queue_depth: numArray(raw, "max_queue_depth"),
    in_service: numArray(raw, "in_service"),
    exited_delta: numArray(raw, "exited_delta"),
    dropped_delta: numArray(raw, "dropped_delta"),
    timed: numArray(raw, "timed"),
    wait_p50_ns: numArray(raw, "wait_p50_ns"),
    wait_p99_ns: numArray(raw, "wait_p99_ns"),
    svc_p50_ns: numArray(raw, "svc_p50_ns"),
    svc_p99_ns: numArray(raw, "svc_p99_ns"),
    svc_max_ns: numArray(raw, "svc_max_ns"),
  };
}

function idText(obj: Record<string, unknown>, key: string): string {
  const val = obj[key];
  if (typeof val === "string") return val;
  if (typeof val === "number" && Number.isFinite(val)) return String(val);
  return "";
}

/** Null when live pipeline data is absent or malformed. */
export function parsePipelineLive(raw: unknown): PipelineLive | null {
  if (!isRecord(raw) || raw.available !== true || !Array.isArray(raw.stages)) {
    return null;
  }
  const stages: PipelineLiveStage[] = raw.stages.filter(isRecord).map((s) => {
    const rate = numField(s, "rate_hz");
    const rate1s =
      typeof s.rate_1s_hz === "number" && Number.isFinite(s.rate_1s_hz)
        ? s.rate_1s_hz
        : rate;
    const rawThreads = Array.isArray(s.threads) ? s.threads : [];
    const threads: PipelineSeenThread[] = rawThreads
      .filter(isRecord)
      .map((t) => ({
        tid: numField(t, "tid"),
        spans: numField(t, "spans"),
        drops: numField(t, "drops"),
        age_s: numField(t, "age_s"),
      }))
      .filter((t) => t.tid > 0);
    return {
      id: numField(s, "id"),
      parent_id: numField(s, "parent_id"),
      is_substage: boolField(s, "is_substage"),
      name: strField(s, "name"),
      sla_ns: numField(s, "sla_ns"),
      queue_capacity: numField(s, "queue_capacity"),
      enqueued: numField(s, "enqueued"),
      dequeued: numField(s, "dequeued"),
      exited: numField(s, "exited"),
      dropped: numField(s, "dropped"),
      queue_depth: numField(s, "queue_depth"),
      max_queue_depth: numField(s, "max_queue_depth"),
      peak_3s_queue_depth: numField(s, "peak_3s_queue_depth"),
      in_service: numField(s, "in_service"),
      rate_hz: rate,
      rate_1s_hz: rate1s,
      drop_rate_1s_hz: numField(s, "drop_rate_1s_hz"),
      timed_1s: numField(s, "timed_1s"),
      done_1s: numField(s, "done_1s"),
      little_l: numField(s, "little_l"),
      util_rho: numField(s, "util_rho"),
      sla_breaches: numField(s, "sla_breaches"),
      peak_3s_sla_breach: boolField(s, "peak_3s_sla_breach"),
      peak_3s_wait_p999_ns: numField(s, "peak_3s_wait_p999_ns"),
      peak_3s_svc_p999_ns: numField(s, "peak_3s_svc_p999_ns"),
      threads,
      recent: parseRecentTicks(s.recent),
      wait: parseHistogram(s.wait),
      svc: parseHistogram(s.svc),
      session_wait: parseHistogram(s.session_wait),
      session_svc: parseHistogram(s.session_svc),
    };
  });
  const rawSpans = Array.isArray(raw.tail_spans) ? raw.tail_spans : [];
  const tail_spans: PipelineLiveSpan[] = rawSpans
    .filter(isRecord)
    .map((span) => ({
      ts: numField(span, "ts"),
      stage_id: numField(span, "stage_id"),
      stage_name: strField(span, "stage_name"),
      msg_id: idText(span, "msg_id"),
      wait_ns: numField(span, "wait_ns"),
      svc_ns: numField(span, "svc_ns"),
      drop_reason: numField(span, "drop_reason"),
      tid: numField(span, "tid"),
      flags: numField(span, "flags"),
    }));
  return {
    pipeline_name: strField(raw, "pipeline_name"),
    session: idText(raw, "session"),
    pid: numField(raw, "pid"),
    updated: numField(raw, "updated"),
    stale: boolField(raw, "stale"),
    ring_drops: numField(raw, "ring_drops"),
    stages,
    tail_spans,
  };
}
