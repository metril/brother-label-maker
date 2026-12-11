import { http, HttpResponse } from "msw";
import type { components } from "../../api/schema";
import type { SettingRow, SettingsResponse, SettingsSource } from "../../api/types";
import fontsFixture from "../fixtures/fonts.json";
import labelTypesFixture from "../fixtures/label-types.json";
import symbolsFixture from "../fixtures/symbols.json";
import tapesFixture from "../fixtures/tapes.json";

/** A valid (if trivial) 1x1 PNG, base64-encoded -- enough for an <img src>
 * data URL in jsdom; tests never inspect its pixels. */
export const TINY_PNG_B64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";

export const healthHandler = http.get("/api/v1/health", () =>
  HttpResponse.json({
    status: "ok",
    printer_mode: "mock",
    version: "0.1.0",
  } satisfies components["schemas"]["HealthOut"]),
);

/** Real params_schema JSON Schema for all 9 label types -- fixtured from a
 * live backend (scripts/gen-fixtures.mjs), NOT hand-written. Regenerate
 * with `npm run fixtures` (backend must be running) whenever a Params
 * model's shape changes. */
export const labelTypesHandler = http.get("/api/v1/label-types", () => HttpResponse.json(labelTypesFixture));

/** Mirrors backend/render/fonts.py's bundled four families exactly (B2:
 * GET /api/v1/fonts) -- FontFamilyField's <select> renders from this. */
export const fontsHandler = http.get("/api/v1/fonts", () => HttpResponse.json(fontsFixture));

/** Mirrors backend/driver/geometry.py's all_tapes() exactly (all 15, TZe +
 * HSe -- B2: GET /api/v1/tapes). TapeSelector filters this down by family. */
export const tapesHandler = http.get("/api/v1/tapes", () => HttpResponse.json(tapesFixture));

/** How many entries to keep per (category, source) bucket when building the
 * trimmed default symbols slice below -- see `trimmedSymbolsFixture`'s own
 * comment for why this exists. 8 keeps the slice in the low hundreds
 * (currently 302 of 8362 as the fixture stands) while still giving every
 * category/source combination several representatives to search, filter,
 * and window against. */
const TRIMMED_SYMBOLS_PER_BUCKET = 8;

/** H9 (the 2026-08 code review): the symbols fixture grew 858 -> 8362
 * entries (2.1 MB) this round, and every one of the 48 test files pulls it
 * in through this module's `defaultHandlers`. Re-serializing all 8362
 * objects on every `GET /api/v1/symbols` (plus react-query's structural
 * sharing and jsdom rendering ~96 `<img>` grid cells on first paint) pushed
 * the three symbol-catalog suites (SymbolBrowser/Library/IconField) right
 * up against testing-library's 1000ms `findBy` default -- reproduced at
 * 12/20 failures with no artificial load.
 *
 * Those suites don't need the full catalog to exercise search/category/
 * windowing/keyboard-nav -- they need every category and every source
 * ("id prefix") still represented, so this walks the full fixture (already
 * globally sorted by id -- see the windowing tests that depend on that
 * order being preserved) and keeps only the first
 * `TRIMMED_SYMBOLS_PER_BUCKET` entries per (category, source) bucket.
 * Filtering a sorted array preserves relative order, so the result is
 * still sorted by id. Entirely content-relative -- no index or
 * total-count assumption anywhere in it -- so it stays correct against
 * whatever the sibling catalog-regen agent ships next: the bucket keys and
 * their membership come from the data itself, not a hardcoded list.
 *
 * Exported so SymbolBrowser.test.tsx / Library.test.tsx / IconField.test.tsx
 * can derive their own expected counts and named picks from the SAME slice
 * this handler actually serves, instead of the full (and, for those
 * suites' purposes, irrelevant) 8362-entry fixture. The one test that
 * legitimately needs the full catalog (SymbolBrowser.test.tsx's dedicated
 * scale test for this same finding) overrides this handler with
 * `server.use(...)` and imports the raw fixture directly. */
function buildTrimmedSymbolsSlice<T extends { category: string; source: string }>(full: T[]): T[] {
  const seenPerBucket = new Map<string, number>();
  const trimmed: T[] = [];
  for (const symbol of full) {
    const bucket = `${symbol.category}|${symbol.source}`;
    const seen = seenPerBucket.get(bucket) ?? 0;
    if (seen < TRIMMED_SYMBOLS_PER_BUCKET) {
      trimmed.push(symbol);
      seenPerBucket.set(bucket, seen + 1);
    }
  }
  return trimmed;
}

export const trimmedSymbolsFixture = buildTrimmedSymbolsSlice(symbolsFixture);

/** Serves the trimmed slice above by default -- see its comment for why.
 * Tests that specifically need the full 8362-entry catalog (the H9 scale
 * test) override this with `server.use(...)`. */
export const symbolsHandler = http.get("/api/v1/symbols", () => HttpResponse.json(trimmedSymbolsFixture));

export const symbolSvgHandler = http.get("/api/v1/symbols/:id", () =>
  HttpResponse.xml('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><path d="M0 0h24v24H0z"/></svg>'),
);

export const uploadImageHandler = http.post("/api/v1/images", () =>
  HttpResponse.json({ image_id: "img-1", width: 64, height: 64 }, { status: 201 }),
);

/** task D2a: GET/DELETE /api/v1/images (the Uploads library) -- an empty
 * default so every existing suite that happens to mount UploadsGallery (or
 * anything that queries ["images", ...]) stays green without needing to
 * know about it; UploadsGallery.test.tsx overrides both with server.use(...)
 * for the scenarios it actually asserts on, same convention as everywhere
 * else in this file. */
export const imagesListHandler = http.get("/api/v1/images", () =>
  HttpResponse.json({ items: [], page: 1, page_size: 20, total: 0 }),
);

export const deleteImageHandler = http.delete("/api/v1/images/:id", () => new HttpResponse(null, { status: 204 }));

/** commit 6: the keep-awake poller's own status block, additive on GET
 * /api/v1/printer/status -- "never enabled, never attempted" is the realistic
 * default for most tests (this fixture's own printer_mode is "mock", where
 * the poller is inert by design). Diagnostics.test.tsx overrides this via
 * server.use(...) for the scenarios it actually asserts on. */
export const inertKeepAliveStatus = {
  enabled: false,
  last_attempt_at: null,
  last_result: null,
  last_error: null,
};

export const printerStatusConnectedHandler = http.get("/api/v1/printer/status", () =>
  HttpResponse.json({
    connected: true,
    printer_mode: "mock",
    keep_alive: inertKeepAliveStatus,
    status: {
      model_code: 129,
      series_code: 48,
      country_code: 48,
      error_info1: 0,
      error_info2: 0,
      media_width_mm: 24,
      media_type_raw: 20,
      media_type: 1,
      number_of_colors: 1,
      status_type_raw: 0,
      status_type: 0,
      phase_type: 0,
      phase_number: 0,
      tape_color_raw: 144,
      text_color_raw: 8,
      raw_hex: "80 20 42 30 81 30",
      errors: [],
      has_error: false,
      is_e720bt: true,
    },
    error: null,
    error_code: null,
  }),
);

export const printerStatusDisconnectedHandler = http.get("/api/v1/printer/status", () =>
  HttpResponse.json({
    connected: false,
    printer_mode: "usb",
    status: null,
    error: "printer not found",
    error_code: "printer_disconnected",
    keep_alive: inertKeepAliveStatus,
  }),
);

export const previewHandler = http.post("/api/v1/render/preview", () =>
  HttpResponse.json({
    png_b64: TINY_PNG_B64,
    png_width_px: 200,
    png_height_px: 96,
    length_mm: 25.4,
    min_feed_mm: 24.5,
    warnings: [],
    total_labels: null,
    sequence_value: null,
  }),
);

export const printEstimateHandler = http.post("/api/v1/print/estimate", () =>
  HttpResponse.json({
    label_count: 1,
    label_lengths_mm: [25.4],
    content_mm: 25.4,
    feed_overhead_mm: 10,
    total_mm: 35.4,
    per_label_mm: 35.4,
    notes: [],
  }),
);

/** Track C2: POST /api/v1/print/preview -- a small, deterministic 2-segment
 * composite (a 1x1 TINY_PNG_B64 stand-in for the real composited strip),
 * enough for ChainedPreviewDialog's own tests to assert PNG + segment
 * count + stats without depending on a real per-label render. Echoes the
 * posted `options.chain_mode` back (defaulting to "cut_each" the same way
 * router_print.py's own PrintOptions does) so switching the dialog's mode
 * tabs is observable in the response; individual tests override with
 * server.use(...) for other segment-count/warnings scenarios, same
 * convention as printEstimateHandler above. */
export const printPreviewHandler = http.post("/api/v1/print/preview", async ({ request }) => {
  const body = (await request.json()) as { options?: { chain_mode?: string } };
  const chainMode = body.options?.chain_mode ?? "cut_each";
  return HttpResponse.json({
    png_b64: TINY_PNG_B64,
    chain_mode: chainMode,
    total_mm: 60,
    content_mm: 50,
    feed_overhead_mm: 10,
    per_label_mm: 30,
    notes: [],
    segments: [
      { index: 0, start_mm: 0, end_mm: 25, length_mm: 25 },
      { index: 1, start_mm: 25, end_mm: 50, length_mm: 25 },
    ],
    warnings: [],
  });
});

export const printHandler = http.post("/api/v1/print", () =>
  HttpResponse.json({ job_id: "job-1" }, { status: 202 }),
);

export const printJobDoneHandler = http.get("/api/v1/print/jobs/:jobId", ({ params }) =>
  HttpResponse.json({
    id: params.jobId,
    created_at: "2026-07-27T00:00:00.000000Z",
    status: "done",
    error: null,
    definition: {},
    label_count: 1,
    chain_mode: "cut_each",
    strategy: "classic",
    tape_width_mm: 24,
    media_raw_byte: null,
    tape_used_mm: null,
    thumbnail_png_b64: null,
  }),
);

// -- task 2.11: POST /api/v1/render/expand + POST /api/v1/serialize/csv --
// Reimplements just enough of backend/render/serialize.py's expansion
// model (sequence_values/effective_count/total_labels/expand_tokens) in
// JS to give SequenceEditor/Designer's serialization tests a REALISTIC
// mock -- computed from whatever Sequence body a test actually posts,
// rather than one fixed canned response every test would have to
// override. Deliberately a light reimplementation (e.g. no ALPHA
// under/overflow check, unknown {csv.<col>} passes through untouched)
// -- tests that need those specific server-side failures override with
// server.use(...) for that one case, same as everywhere else in this file.

function mockOrdinal(letters: string): number {
  let n = 0;
  for (const ch of letters) n = n * 26 + (ch.charCodeAt(0) - 65 + 1);
  return n - 1;
}

function mockToAlpha(ordinal: number): string {
  let n = ordinal + 1;
  let letters = "";
  while (n > 0) {
    const rem = (n - 1) % 26;
    letters = String.fromCharCode(65 + rem) + letters;
    n = Math.floor((n - 1) / 26);
  }
  return letters;
}

interface MockSequence {
  kind: "numeric" | "alpha" | "list" | "csv";
  count?: number;
  copies_per_value?: number;
  start?: number;
  step?: number;
  pad_width?: number;
  alpha_start?: string;
  values?: string[];
  rows?: Record<string, string>[];
}

function mockSequenceValues(seq: MockSequence): string[] {
  if (seq.kind === "numeric") {
    const count = seq.count ?? 1;
    const start = seq.start ?? 1;
    const step = seq.step ?? 1;
    const pad = seq.pad_width ?? 0;
    return Array.from({ length: count }, (_, i) => {
      const n = start + i * step;
      const sign = n < 0 ? "-" : "";
      return sign + String(Math.abs(n)).padStart(pad, "0");
    });
  }
  if (seq.kind === "alpha") {
    const count = seq.count ?? 1;
    const base = mockOrdinal(seq.alpha_start ?? "A");
    const step = seq.step ?? 1;
    return Array.from({ length: count }, (_, i) => mockToAlpha(base + i * step));
  }
  if (seq.kind === "list") return seq.values ?? [];
  return (seq.rows ?? []).map((_, i) => String(i + 1));
}

function mockEffectiveCount(seq: MockSequence): number {
  if (seq.kind === "numeric" || seq.kind === "alpha") return seq.count ?? 1;
  if (seq.kind === "list") return (seq.values ?? []).length;
  return (seq.rows ?? []).length;
}

function mockTotalLabels(seq: MockSequence): number {
  return mockEffectiveCount(seq) * (seq.copies_per_value ?? 1);
}

function mockExpandTokens(text: string, value: string, row: Record<string, string> | null): string {
  return text.replace(/\{seq\}|\{csv\.([^}]+)\}/g, (match, column: string | undefined) => {
    if (match === "{seq}") return value;
    if (row && column !== undefined && column in row) return row[column]!;
    return match;
  });
}

export const expandHandler = http.post("/api/v1/render/expand", async ({ request }) => {
  const body = (await request.json()) as { serialization: MockSequence; sample?: string | null };
  const seq = body.serialization;
  const total = mockTotalLabels(seq);
  if (total > 1000) {
    return HttpResponse.json(
      {
        error: {
          code: "validation_error",
          message: "request validation failed",
          details: [
          {
            loc: ["body", "serialization"],
            msg: `Value error, total labels ${total} (${mockEffectiveCount(seq)} values x ${seq.copies_per_value ?? 1} copies) exceeds the 1000 maximum`,
            type: "value_error",
          },
          ],
        },
      },
      { status: 422 },
    );
  }
  const values = mockSequenceValues(seq);
  const rows = seq.kind === "csv" ? (seq.rows ?? []) : values.map(() => null);
  const samples =
    body.sample != null ? values.slice(0, 24).map((v, i) => mockExpandTokens(body.sample as string, v, rows[i] ?? null)) : null;
  return HttpResponse.json({ values, total_labels: total, samples });
});

// A fixed canned response, deliberately NOT reading the uploaded file's own
// bytes -- same reason uploadImageHandler above doesn't either: msw's
// `request.formData()` never resolves against a multipart body built from
// a jsdom File under this test environment (confirmed directly: it hangs
// indefinitely, not just "parses wrong"). Individual tests that care about
// specific uploaded CONTENT override with server.use(...) for that one
// case and assert on the request having been made / on the UI's reaction
// to a canned response, not on round-tripping the real file bytes.
export const serializeCsvHandler = http.post("/api/v1/serialize/csv", () =>
  HttpResponse.json({
    columns: ["port", "label"],
    rows: [
      { port: "1", label: "Uplink" },
      { port: "2", label: "Downlink" },
    ],
    row_count: 2,
  }),
);

/** task 2.12: POST /api/v1/print/jobs/:jobId/cancel -- default handler assumes
 * the job is still queued (200/{status:"canceled"}); individual tests
 * override with server.use() for the 409 ("already printing")/404 (unknown
 * id) cases per router_print.py's cancel_print_job. */
export const cancelPrintJobHandler = http.post("/api/v1/print/jobs/:jobId/cancel", () =>
  HttpResponse.json({ status: "canceled" }),
);

/** Feed & cut design doc (2026-08-04): POST /api/v1/printer/cut -- default
 * handler assumes success (same 202 `{job_id}` shape as printHandler
 * above); hooks/useFeedCut.test.tsx / TrayPanel.test.tsx / Diagnostics.test.tsx
 * override with server.use(...) for the failure/pending scenarios they
 * actually assert on, same convention as everywhere else in this file. */
export const printerCutHandler = http.post("/api/v1/printer/cut", () =>
  HttpResponse.json({ job_id: "feed-cut-job-1" }, { status: 202 }),
);

export const printJobFailedHandler = http.get("/api/v1/print/jobs/:jobId", ({ params }) =>
  HttpResponse.json({
    id: params.jobId,
    created_at: "2026-07-27T00:00:00.000000Z",
    status: "failed",
    error: "printer out of tape",
    definition: {},
    label_count: 1,
    chain_mode: "cut_each",
    strategy: "classic",
    tape_width_mm: 24,
    media_raw_byte: null,
    tape_used_mm: null,
    thumbnail_png_b64: null,
  }),
);

// -- task 2.13: presets + history --
// Realistic-shaped defaults (mirroring api/router_presets.py/
// router_history.py) so most Presets/History tests need no server.use()
// at all -- individual tests override for the scenario they specifically
// care about (an empty list, a captured request body, a 404, ...), same
// convention as everywhere else in this file.

let mockPresetSeq = 0;

export const presetsListHandler = http.get("/api/v1/presets", () => HttpResponse.json([]));

export const createPresetHandler = http.post("/api/v1/presets", async ({ request }) => {
  const body = (await request.json()) as Record<string, unknown>;
  mockPresetSeq += 1;
  return HttpResponse.json(
    {
      id: `preset-${mockPresetSeq}`,
      name: body.name,
      label_type: body.label_type,
      definition: body.definition,
      tape_width_mm: body.tape_width_mm ?? null,
      tape_family: body.tape_family ?? "tze",
      favorite: body.favorite ?? false,
      created_at: "2026-07-27T00:00:00.000000Z",
      updated_at: "2026-07-27T00:00:00.000000Z",
    },
    { status: 201 },
  );
});

export const updatePresetHandler = http.put("/api/v1/presets/:id", async ({ params, request }) => {
  const body = (await request.json()) as Record<string, unknown>;
  return HttpResponse.json({
    id: params.id,
    name: body.name ?? "Preset",
    label_type: body.label_type ?? "text",
    definition: body.definition ?? { lines: ["A"] },
    tape_width_mm: "tape_width_mm" in body ? body.tape_width_mm : 24,
    tape_family: body.tape_family ?? "tze",
    favorite: body.favorite ?? false,
    created_at: "2026-07-27T00:00:00.000000Z",
    updated_at: "2026-07-27T00:05:00.000000Z",
  });
});

export const deletePresetHandler = http.delete("/api/v1/presets/:id", () => new HttpResponse(null, { status: 204 }));

export const printPresetHandler = http.post("/api/v1/presets/:id/print", () =>
  HttpResponse.json({ job_id: "preset-print-job-1" }, { status: 202 }),
);

export const historyListHandler = http.get("/api/v1/history", () =>
  HttpResponse.json({ items: [], page: 1, page_size: 20, total: 0 }),
);

export const historyDetailHandler = http.get("/api/v1/history/:id", ({ params }) =>
  HttpResponse.json({
    id: params.id,
    created_at: "2026-07-27T00:00:00.000000Z",
    status: "done",
    error: null,
    definition: {
      labels: [{ type: "text", tape: { width_mm: 24, family: "tze" }, params: { lines: ["A"] } }],
      options: { chain_mode: "cut_each", margin_mm: 2.0, auto_cut: true },
    },
    label_count: 1,
    chain_mode: "cut_each",
    strategy: "classic",
    tape_width_mm: 24,
    media_raw_byte: null,
    tape_used_mm: 30,
    thumbnail_png_b64: null,
  }),
);

export const reprintHistoryHandler = http.post("/api/v1/history/:id/reprint", () =>
  HttpResponse.json({ job_id: "reprint-job-1" }, { status: 202 }),
);

export const deleteHistoryHandler = http.delete("/api/v1/history/:id", () => new HttpResponse(null, { status: 204 }));

// -- task 3.4: HomeBox proxy routes --
// A "configured, reachable, healthy" default (AppShell mounts
// useHomeboxStatus on EVERY page via its own nav item, so every existing
// suite that renders AppShell/App now makes this request too -- msw's
// onUnhandledRequest: "error" means a missing default here would fail
// every one of those, not just Homebox's own tests) plus empty-ish
// defaults for the rest of the surface; pages/Homebox.test.tsx overrides
// with server.use(...) for the scenarios it actually exercises, same
// convention as everywhere else in this file.

export const homeboxStatusConfiguredHandler = http.get("/api/v1/homebox/status", () =>
  HttpResponse.json({ configured: true, reachable: true, healthy: true, version: "0.26.2", error: null }),
);

export const homeboxTreeHandler = http.get("/api/v1/homebox/entities/tree", () => HttpResponse.json([]));

export const homeboxEntityTypesHandler = http.get("/api/v1/homebox/entity-types", () => HttpResponse.json([]));

export const homeboxEntitiesHandler = http.get("/api/v1/homebox/entities", () =>
  HttpResponse.json({ items: [], page: 1, page_size: 50, total: 0 }),
);

export const homeboxEntityPathHandler = http.get("/api/v1/homebox/entities/:id/path", ({ params }) =>
  HttpResponse.json([{ id: params.id, name: "Entity", type: "item" }]),
);

export const homeboxAssetMatchesHandler = http.get("/api/v1/homebox/assets/:assetId", () => HttpResponse.json([]));

export const homeboxSettingsHandler = http.get("/api/v1/homebox/settings", () =>
  HttpResponse.json({ qr_base_url: null, effective_qr_base_url: null }),
);

/** PUT /api/v1/homebox/settings (task 4.2's Settings page) -- a default that
 * just echoes the posted value back as both fields (mirroring
 * router_homebox.py's own no-config-fallback shape when config.homebox_url
 * is unset); pages/Settings.test.tsx overrides with server.use(...) for
 * the "captured request body" and "422" scenarios it actually asserts on. */
export const putHomeboxSettingsHandler = http.put("/api/v1/homebox/settings", async ({ request }) => {
  const body = (await request.json()) as { qr_base_url: string | null };
  return HttpResponse.json({ qr_base_url: body.qr_base_url, effective_qr_base_url: body.qr_base_url });
});

// -- task 4.1: optional OIDC auth --
// AppShell mounts useAuth() on EVERY page (same reasoning as the HomeBox
// status handler above), so a mode-"none" default here is required for
// every existing suite to keep passing, not just this task's own tests.
// AppShell.test.tsx overrides with server.use(...) for the oidc-mode
// scenarios it actually exercises.

export const authMeNoneHandler = http.get("/api/v1/auth/me", () =>
  HttpResponse.json({ auth_mode: "none", authenticated: true, user: null }),
);

export const authLogoutHandler = http.post(
  "/api/v1/auth/logout",
  () => new HttpResponse(null, { status: 204 }),
);

// -- task 4.5: GET/PUT /api/v1/settings (the DB-backed settings overlay) --
// A realistic "everything at its class default, nothing overridden yet"
// shape mirroring backend/settings_overlay.py's own row contract (note
// printer_flip_pins defaults TRUE here since the 2026-07-28 hardware
// verification -- the backend test conftest deliberately pins it false for
// golden stability, so don't expect parity with that file).

function settingsRow(
  key: string,
  value: string | number | boolean | string[] | null,
  source: SettingsSource = "default",
  editable = true,
): SettingRow {
  return { key, value, source, editable };
}

export const defaultSettingsBody: SettingsResponse = {
  settings: [
    settingsRow("printer_mode", "mock"),
    settingsRow("printer_bridge_address", null),
    settingsRow("printer_bridge_cert", null),
    settingsRow("printer_init_strategy", "classic"),
    settingsRow("printer_bit_order", "msb_first"),
    settingsRow("printer_flip_pins", true),
    settingsRow("els_tape_mm", 24.0),
    settingsRow("homebox_url", null),
    { key: "homebox_api_key", set: false, source: "default", editable: true },
    settingsRow("homebox_writes_enabled", false),
    settingsRow("keep_printer_awake", false),
    settingsRow("keep_awake_interval_min", 5),
    settingsRow("auth_mode", "none"),
    settingsRow("oidc_issuer", null),
    settingsRow("oidc_client_id", null),
    settingsRow("oidc_scopes", "openid profile email"),
    { key: "oidc_client_secret", set: false, source: "default", editable: true },
    settingsRow("session_max_age_s", 86400),
    settingsRow("session_cookie_secure", false),
    settingsRow("oidc_verified", false, "default", false),
    settingsRow("oidc_redirect_uri", "http://localhost:8000/api/auth/callback", "default", false),
    settingsRow("static_dir", null, "default", false),
    settingsRow("els_enabled", false, "default", false),
    settingsRow("data_dir", "./data", "default", false),
    settingsRow("cors_origins", ["http://localhost:5173"]),
    settingsRow("ai_enabled", false),
    settingsRow("ai_provider", null),
    settingsRow("ai_model", null),
    settingsRow("ai_prompt", null),
    { key: "anthropic_api_key", set: false, source: "default", editable: true },
    { key: "openai_api_key", set: false, source: "default", editable: true },
    { key: "gemini_api_key", set: false, source: "default", editable: true },
    { key: "openai_compat_api_key", set: false, source: "default", editable: true },
    settingsRow("ollama_url", "http://localhost:11434"),
    settingsRow("openai_compat_base_url", null),
  ],
};

export const bridgeIdentityHandler = http.get("/api/v1/printer/bridge-identity", () =>
  HttpResponse.json({
    cert_pem: "-----BEGIN CERTIFICATE-----\nAPPCERT\n-----END CERTIFICATE-----\n",
    fingerprint: "ab12cd34",
  }),
);

export const aiDefaultPromptHandler = http.get("/api/v1/ai/default-prompt", () =>
  HttpResponse.json({ prompt: "DEFAULT PROMPT" }),
);

export const getSettingsHandler = http.get("/api/v1/settings", () => HttpResponse.json(defaultSettingsBody));

/** A default that just echoes each posted field back into the canned GET
 * body's own rows, marking it `source: "db"` (or reverting to `"default"`
 * when the posted value is `null`) -- close enough to the real overlay's
 * behavior for tests that don't care about exact provenance transitions;
 * pages/Settings.test.tsx overrides with server.use(...) for the scenarios
 * it actually asserts on (captured request body, a 422, a specific
 * provenance readout). */
export const putSettingsHandler = http.put("/api/v1/settings", async ({ request }) => {
  const body = (await request.json()) as Record<string, string | number | boolean | string[] | null>;
  const rows: SettingRow[] = defaultSettingsBody.settings.map((row) => {
    if (!(row.key in body)) return row;
    const posted = body[row.key]!;
    const source: SettingsSource = posted === null ? "default" : "db";
    if (row.key === "homebox_api_key" || row.key === "oidc_client_secret" || row.key.endsWith("_api_key")) {
      return { key: row.key, set: posted !== null, source, editable: true };
    }
    return { ...row, value: posted, source };
  });
  return HttpResponse.json({ settings: rows });
});

/** Sane defaults for the app's own initial queries (health/label-types/
 * fonts/tapes/symbols/printer-status) plus preview/estimate/print/presets/
 * history/homebox -- individual tests override with server.use(...) for the
 * scenario they care about. */
// -- API keys (Settings page) --
export const listApiKeysHandler = http.get("/api/v1/api-keys", () => HttpResponse.json([]));
export const createApiKeyHandler = http.post("/api/v1/api-keys", async ({ request }) => {
  const body = (await request.json()) as { name: string; scope: "read" | "write" };
  return HttpResponse.json(
    {
      id: "k1",
      name: body.name,
      prefix: "abcd1234",
      scope: body.scope,
      created_at: "2026-11-10T00:00:00Z",
      last_used_at: null,
      key: "lm_abcd1234-secret-plaintext",
    },
    { status: 201 },
  );
});
export const revokeApiKeyHandler = http.delete("/api/v1/api-keys/:id", () => new HttpResponse(null, { status: 204 }));

export const defaultHandlers = [
  healthHandler,
  labelTypesHandler,
  fontsHandler,
  tapesHandler,
  symbolsHandler,
  symbolSvgHandler,
  uploadImageHandler,
  imagesListHandler,
  deleteImageHandler,
  printerStatusConnectedHandler,
  bridgeIdentityHandler,
  previewHandler,
  printEstimateHandler,
  printPreviewHandler,
  printHandler,
  printJobDoneHandler,
  cancelPrintJobHandler,
  printerCutHandler,
  expandHandler,
  serializeCsvHandler,
  presetsListHandler,
  createPresetHandler,
  updatePresetHandler,
  deletePresetHandler,
  printPresetHandler,
  historyListHandler,
  historyDetailHandler,
  reprintHistoryHandler,
  deleteHistoryHandler,
  homeboxStatusConfiguredHandler,
  homeboxTreeHandler,
  homeboxEntityTypesHandler,
  homeboxEntitiesHandler,
  homeboxEntityPathHandler,
  homeboxAssetMatchesHandler,
  homeboxSettingsHandler,
  putHomeboxSettingsHandler,
  authMeNoneHandler,
  authLogoutHandler,
  getSettingsHandler,
  aiDefaultPromptHandler,
  putSettingsHandler,
  listApiKeysHandler,
  createApiKeyHandler,
  revokeApiKeyHandler,
];
