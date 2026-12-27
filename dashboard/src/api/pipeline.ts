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

export interface PipelineStageLive {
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
  readonly queue_depth: number;
  readonly max_queue_depth: number;
  readonly peak_3s_queue_depth: number;
  readonly in_service: number;
  readonly rate_hz: number;
  readonly little_l: number;
  readonly util_rho: number;
  readonly sla_breaches: number;
  readonly peak_3s_sla_breach: boolean;
  readonly peak_3s_wait_p999_ns: number;
  readonly peak_3s_svc_p999_ns: number;
  readonly wait: PipelineHistogram;
  readonly svc: PipelineHistogram;
  readonly session_wait: PipelineHistogram;
  readonly session_svc: PipelineHistogram;
}

export interface PipelineTailSpan {
  readonly ts: number;
  readonly stage_id: number;
  readonly stage_name: string;
  readonly msg_id: number;
  readonly wait_ns: number;
  readonly svc_ns: number;
  readonly drop_reason: number;
  readonly tid: number;
  readonly flags: number;
}

export type PipelineLiveResponse =
  | { readonly available: false }
  | {
      readonly available: true;
      readonly pipeline_name: string;
      readonly session: string;
      readonly pid: number;
      readonly updated: number;
      readonly stale: boolean;
      readonly ring_drops: number;
      readonly bucket_edges: readonly BucketEdge[];
      readonly stages: readonly PipelineStageLive[];
      readonly tail_spans: readonly PipelineTailSpan[];
    };

export interface PipelineHistoryStage {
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

export type PipelineHistoryResponse =
  | { readonly available: false }
  | {
      readonly available: true;
      readonly pipeline_name: string;
      readonly start: number;
      readonly end: number;
      readonly bucket_s: number;
      readonly truncated: boolean;
      readonly ring_drops: number;
      readonly bucket_edges: readonly BucketEdge[];
      readonly stages: readonly PipelineHistoryStage[];
      readonly series: readonly PipelineSeriesPoint[];
    };

/** Bits of `PipelineTailSpan.flags`. The collector sets `overSla`. */
export const SPAN_FLAGS = { dropped: 1, overSla: 128 } as const;

export function formatNs(ns: number): string {
  if (!Number.isFinite(ns) || ns <= 0) return "0 ns";
  if (ns < 1_000) return `${String(Math.round(ns))} ns`;
  if (ns < 1_000_000) return `${(ns / 1_000).toFixed(ns < 10_000 ? 2 : 1)} µs`;
  if (ns < 1_000_000_000) {
    return `${(ns / 1_000_000).toFixed(ns < 10_000_000 ? 2 : 1)} ms`;
  }
  return `${(ns / 1_000_000_000).toFixed(2)} s`;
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

export function parsePipelineLive(raw: unknown): PipelineLiveResponse {
  if (!isRecord(raw) || raw.available !== true || !Array.isArray(raw.stages)) {
    return { available: false };
  }
  const stages: PipelineStageLive[] = raw.stages.filter(isRecord).map((s) => ({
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
    rate_hz: numField(s, "rate_hz"),
    little_l: numField(s, "little_l"),
    util_rho: numField(s, "util_rho"),
    sla_breaches: numField(s, "sla_breaches"),
    peak_3s_sla_breach: boolField(s, "peak_3s_sla_breach"),
    peak_3s_wait_p999_ns: numField(s, "peak_3s_wait_p999_ns"),
    peak_3s_svc_p999_ns: numField(s, "peak_3s_svc_p999_ns"),
    wait: parseHistogram(s.wait),
    svc: parseHistogram(s.svc),
    session_wait: parseHistogram(s.session_wait),
    session_svc: parseHistogram(s.session_svc),
  }));
  const rawSpans = Array.isArray(raw.tail_spans) ? raw.tail_spans : [];
  const tail_spans: PipelineTailSpan[] = rawSpans
    .filter(isRecord)
    .map((sp) => ({
      ts: numField(sp, "ts"),
      stage_id: numField(sp, "stage_id"),
      stage_name: strField(sp, "stage_name"),
      msg_id: numField(sp, "msg_id"),
      wait_ns: numField(sp, "wait_ns"),
      svc_ns: numField(sp, "svc_ns"),
      drop_reason: numField(sp, "drop_reason"),
      tid: numField(sp, "tid"),
      flags: numField(sp, "flags"),
    }));
  return {
    available: true,
    pipeline_name: strField(raw, "pipeline_name"),
    session: strField(raw, "session"),
    pid: numField(raw, "pid"),
    updated: numField(raw, "updated"),
    stale: boolField(raw, "stale"),
    ring_drops: numField(raw, "ring_drops"),
    bucket_edges: parseEdges(raw.bucket_edges),
    stages,
    tail_spans,
  };
}

export function parsePipelineHistory(raw: unknown): PipelineHistoryResponse {
  if (!isRecord(raw) || raw.available !== true || !Array.isArray(raw.stages)) {
    return { available: false };
  }
  const stages: PipelineHistoryStage[] = raw.stages
    .filter(isRecord)
    .map((s) => ({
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
    available: true,
    pipeline_name: strField(raw, "pipeline_name"),
    start: numField(raw, "start"),
    end: numField(raw, "end"),
    bucket_s: numField(raw, "bucket_s"),
    truncated: boolField(raw, "truncated"),
    ring_drops: numField(raw, "ring_drops"),
    bucket_edges: parseEdges(raw.bucket_edges),
    stages,
    series,
  };
}
