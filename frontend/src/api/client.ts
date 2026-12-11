import type {
  AiDefaultPrompt,
  AiModels,
  AiSuggestion,
  AiTestResult,
  HomeboxEntity,
  HomeboxEntityUpdate,
  ApiErrorBody,
  ApiKey,
  ApiKeyCreated,
  AuthMe,
  ChainedPreviewResponse,
  CsvUploadResponse,
  ExpandRequest,
  ExpandResponse,
  FontInfo,
  GalleryItem,
  HealthResponse,
  HistoryJob,
  HistoryListParams,
  HistoryListResponse,
  HomeboxBulkCreateRequest,
  HomeboxBulkCreateResponse,
  HomeboxEntityPage,
  HomeboxEntitySummary,
  HomeboxNamedRef,
  HomeboxPathSegment,
  BridgeIdentity,
  HomeboxSettings,
  HomeboxSettingsUpdate,
  HomeboxStatus,
  HomeboxTreeItem,
  ImageListResponse,
  ImageUploadResponse,
  LabelTypeInfo,
  Preset,
  PresetCreateRequest,
  PresetPrintRequest,
  PresetUpdateRequest,
  PreviewRequest,
  PreviewResponse,
  PrintEstimateResponse,
  PrintJob,
  PrintJobResponse,
  PrintPreviewRequest,
  PrintRequest,
  PrinterStatusResponse,
  ReprintResponse,
  OidcTestRequest,
  OidcTestResponse,
  SettingsResponse,
  SettingsUpdate,
  SymbolInfo,
  TapeInfo,
} from "./types";

const API_BASE = "/api/v1";

export class ApiError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.name = "ApiError";
    this.status = status;
  }
}

// Matches pydantic v2's own `str(ValidationError)` header, e.g. "1
// validation error for BreakerBoxParams" / "3 validation errors for
// TextLabelParams".
const PYDANTIC_ERROR_HEADER_RE = /^\d+ validation errors? for \S+/;
// One error "block" within that dump: a field-path line, then an indented
// message line ending in pydantic's own "[type=..., input_value=...,
// input_type=...]" tag -- see the worked example in this function's own
// docstring. The lazy `(.+?)` + literal `\[type=` anchor (not a generic
// "last bracket group") is what lets this survive a message that itself
// contains brackets, e.g. "font_size_px must be in [6, 128], got 500".
const PYDANTIC_ERROR_BLOCK_RE = /([^\n]+)\n\s+(.+?)\s*\[type=[^\]]*\]/g;

/** Strips pydantic v2's own "Value error, " prefix -- added automatically
 * whenever a `@field_validator`/`@model_validator` raises a plain
 * `ValueError` (e.g. Sequence's total-labels-cap check, backend/render/
 * serialize.py) -- from a single message. Shared by
 * parsePydanticValidationError's block regex below (the STRING-dump shape
 * a route's own error_message() produces) AND extractErrorDetail's array
 * branch (FastAPI's own AUTOMATIC request-validation shape, `detail: [
 * {loc, msg, type}]` -- what a body-level model_validator failure that
 * NO route ever catches, like the one above, actually arrives as) -- a
 * `ValueError` message reads the same, readable way regardless of which
 * of the two shapes it happens to surface in. Review fix-up: the array
 * branch used to skip this entirely, leaking "Value error, " verbatim
 * into the over-cap message shown in the Serialize panel. */
function stripValueErrorPrefix(message: string): string {
  return message.replace(/^Value error,\s*/, "");
}

/** Turns pydantic v2's own multi-line `str(ValidationError)` dump --
 * what `error_message()` (backend/api/v1/deps.py) returns VERBATIM for a
 * ValidationError that slips past this app's own client-side checks (see
 * schema/numberValidity.ts's hasNumberOutOfRange docstring for why that
 * should be rare but not zero -- it can't see every server-side rule, e.g.
 * breaker_box's start_value/numbering_scheme cross-field parity check) --
 * into one readable "<field>: <message>" line (or several, "; "-joined).
 * Verified against a live 422 body:
 *
 *   "1 validation error for BreakerBoxParams\npitch_mm\n  Input should be
 *   greater than or equal to 10 [type=greater_than_equal, input_value=5,
 *   input_type=int]\n    For further information visit
 *   https://errors.pydantic.dev/2.13/v/greater_than_equal"
 *   -> "pitch_mm: Input should be greater than or equal to 10"
 *
 * Returns null for anything that doesn't start with pydantic's own header,
 * so a genuinely different (already-readable) string message passes
 * through extractErrorDetail below unchanged. */
export function parsePydanticValidationError(detail: string): string | null {
  if (!PYDANTIC_ERROR_HEADER_RE.test(detail)) return null;

  const body = detail.replace(PYDANTIC_ERROR_HEADER_RE, "");
  const messages: string[] = [];
  for (const match of body.matchAll(PYDANTIC_ERROR_BLOCK_RE)) {
    const field = match[1]!.trim();
    const message = stripValueErrorPrefix(match[2]!.trim());
    messages.push(`${field}: ${message}`);
  }
  return messages.length > 0 ? messages.join("; ") : null;
}

/** Turn the API's uniform error envelope (`{error: {code, message,
 * details}}`) into one readable line, never a raw JSON dump. Validation
 * errors (code `validation_error`) carry `details: [{loc, msg, type}]`,
 * which are rendered as "field: message" lines; every other error uses
 * `message`, which can itself be a raw pydantic ValidationError dump
 * (error_message() returns `str(exc)` unmodified), so it is run through
 * parsePydanticValidationError first. */
export function extractErrorDetail(body: unknown, fallback: string): string {
  if (body === null || typeof body !== "object") return fallback;
  const error = (body as ApiErrorBody).error;
  if (error === undefined || error === null || typeof error !== "object") return fallback;
  const details = error.details;
  if (Array.isArray(details) && details.length > 0) {
    return details
      .map((issue) => {
        const loc = issue.loc.filter((part) => part !== "body").join(".");
        const msg = stripValueErrorPrefix(issue.msg);
        return loc ? `${loc}: ${msg}` : msg;
      })
      .join("; ");
  }
  const message = error.message;
  if (typeof message === "string" && message.trim() !== "") {
    return parsePydanticValidationError(message) ?? message;
  }
  return fallback;
}

// `init.signal` (an AbortSignal, e.g. TanStack Query's own `signal` so a
// superseded query aborts its in-flight fetch) rides through the `...init`
// spread below straight into fetch().
async function request<T>(path: string, init?: RequestInit): Promise<T> {
  // `...init` spreads FIRST so the computed `headers` below always wins --
  // reversed, an `init.headers` key (even `undefined`, which every call
  // site above implicitly has by omitting it) would silently clobber the
  // Content-Type merge, since a later object-literal key always overrides
  // an earlier one of the same name.
  const res = await fetch(`${API_BASE}${path}`, {
    ...init,
    headers:
      init?.body !== undefined && !(init.body instanceof FormData) ? { "Content-Type": "application/json", ...init.headers } : init?.headers,
  });

  if (!res.ok) {
    const fallback = `request failed: ${res.status} ${res.statusText}`;
    let detail = fallback;
    try {
      const body: unknown = await res.json();
      detail = extractErrorDetail(body, fallback);
    } catch {
      // non-JSON error body (network layer, proxy, etc.) -- keep the fallback.
    }
    throw new ApiError(res.status, detail);
  }

  // task 2.13: DELETE /api/v1/presets/{id} and DELETE /api/v1/history/{id} both
  // respond 204 No Content (router_presets.py/router_history.py) -- no
  // earlier caller of request() ever hit a 204 before this task, so
  // `await res.json()` unconditionally would throw on the empty body.
  if (res.status === 204) {
    return undefined as T;
  }

  return (await res.json()) as T;
}

export function getHealth(): Promise<HealthResponse> {
  return request<HealthResponse>("/health");
}

export function getLabelTypes(): Promise<LabelTypeInfo[]> {
  return request<LabelTypeInfo[]>("/label-types");
}

export function getFonts(): Promise<FontInfo[]> {
  return request<FontInfo[]>("/fonts");
}

export function getTapes(): Promise<TapeInfo[]> {
  return request<TapeInfo[]>("/tapes");
}

export function getSymbols(): Promise<SymbolInfo[]> {
  return request<SymbolInfo[]>("/symbols");
}

/** GET /api/v1/symbols/{id} serves raw SVG bytes (not JSON) -- callers set an
 * <img src> to this URL directly rather than fetching it through here. */
export function symbolSvgUrl(symbolId: string): string {
  return `${API_BASE}/symbols/${symbolId}`;
}

/** POST /api/v1/images (multipart upload, task 2.7) -- bypasses request()'s
 * JSON Content-Type (the browser sets multipart/form-data's own boundary
 * automatically; setting Content-Type by hand would drop it). */
export async function postImage(file: File): Promise<ImageUploadResponse> {
  const form = new FormData();
  form.append("file", file);
  const res = await fetch(`${API_BASE}/images`, { method: "POST", body: form });
  if (!res.ok) {
    const fallback = `image upload failed: ${res.status} ${res.statusText}`;
    let detail = fallback;
    try {
      detail = extractErrorDetail(await res.json(), fallback);
    } catch {
      // non-JSON error body -- keep the fallback.
    }
    throw new ApiError(res.status, detail);
  }
  return (await res.json()) as ImageUploadResponse;
}

/** GET /api/v1/images/{id} serves raw PNG bytes -- an <img src> URL, same
 * convention as symbolSvgUrl above. */
export function imagePngUrl(imageId: string): string {
  return `${API_BASE}/images/${imageId}`;
}

/** GET /api/v1/images/{id}/thumb (task H6) -- a bounded (256px-longest-edge)
 * cached thumbnail of the same upload, generated once server-side. Grid-
 * tile-sized UI (UploadsGallery.tsx) should use THIS, not imagePngUrl
 * above, to avoid pulling a multi-MB full-resolution original just to
 * paint a ~120px square. */
export function imageThumbUrl(imageId: string): string {
  return `${API_BASE}/images/${imageId}/thumb`;
}

/** GET /api/v1/images (task D2a's Uploads library) -- every previously
 * uploaded image, newest first, server-paginated (same page/page_size/
 * total shape as getHistory below; router_images.py's own list_images
 * bounds page>=1/1<=page_size<=100 the same way router_history.py's
 * list_history does). */
export function getImages(page = 1, pageSize = 20): Promise<ImageListResponse> {
  const search = new URLSearchParams({ page: String(page), page_size: String(pageSize) });
  return request<ImageListResponse>(`/images?${search.toString()}`);
}

/** DELETE /api/v1/images/{id} (task D2a) -- 204/no body, same convention as
 * deletePreset/deleteHistoryJob below. */
export function deleteImage(imageId: string): Promise<void> {
  return request<void>(`/images/${imageId}`, { method: "DELETE" });
}

export function postPreview(body: PreviewRequest, signal?: AbortSignal): Promise<PreviewResponse> {
  return request<PreviewResponse>("/render/preview", {
    method: "POST",
    body: JSON.stringify(body),
    signal,
  });
}

export function postPrint(body: PrintRequest): Promise<PrintJobResponse> {
  return request<PrintJobResponse>("/print", {
    method: "POST",
    body: JSON.stringify(body),
  });
}

/** POST /api/v1/print/estimate (task 2.9): the SAME body postPrint() accepts,
 * returning a tape-usage estimate WITHOUT creating a job -- what the
 * JobTray calls before committing to an actual print. */
export function postPrintEstimate(body: PrintRequest, signal?: AbortSignal): Promise<PrintEstimateResponse> {
  return request<PrintEstimateResponse>("/print/estimate", {
    method: "POST",
    body: JSON.stringify(body),
    signal,
  });
}

/** POST /api/v1/print/preview (Track C2): the SAME body postPrintEstimate
 * accepts, plus `scale` -- returns a single composited PNG of the whole
 * chained job's physical layout (butted/gapped/cut-marked per chain_mode)
 * alongside the same TapeEstimate fields and a `segments` breakdown of
 * where each label starts/ends along the strip. No job is created (same
 * as postPrintEstimate -- no history entry, nothing enqueued). See
 * api/types.ts's ChainedPreviewResponse for the png_b64/segments UNIT TRAP
 * (always mm, never pixels). */
export function postPrintPreview(body: PrintPreviewRequest, signal?: AbortSignal): Promise<ChainedPreviewResponse> {
  return request<ChainedPreviewResponse>("/print/preview", {
    method: "POST",
    body: JSON.stringify(body),
    signal,
  });
}

export function getPrintJob(jobId: string): Promise<PrintJob> {
  return request<PrintJob>(`/print/jobs/${jobId}`);
}

/** POST /api/v1/print/jobs/{id}/cancel (task 2.9's CAS contract, task 2.12's
 * UI): 200 with `{status: "canceled"}` only when the job was still queued
 * at the moment the server processed this request; 409 (a readable message
 * naming the job's real current status, e.g. "cannot cancel job in status
 * 'printing'") once the worker has already dequeued it; 404 for an unknown
 * id. The 409/404 message comes back through exactly the same ApiError/
 * extractErrorDetail path as every other endpoint -- see hooks/
 * usePrintJob.ts, which is the only caller. */
export function postCancelPrintJob(jobId: string): Promise<{ status: string }> {
  return request<{ status: string }>(`/print/jobs/${jobId}/cancel`, { method: "POST" });
}

/** POST /api/v1/render/expand (task 2.11): the distinct values a Sequence
 * produces (and, with `sample`, those values substituted for `{seq}`/
 * `{csv.<col>}` in a template string) -- see hooks/useSequenceExpand.ts,
 * which drives the Serialize panel's live value chips and total-labels
 * readout from this. */
export function postExpand(body: ExpandRequest): Promise<ExpandResponse> {
  return request<ExpandResponse>("/render/expand", {
    method: "POST",
    body: JSON.stringify(body),
  });
}

/** POST /api/v1/serialize/csv (multipart upload, task 2.11) -- same bypass-
 * request()'s-JSON-Content-Type pattern as postImage above (the browser
 * sets multipart/form-data's own boundary automatically). Stateless: the
 * response's `rows` is posted straight back as a Sequence's own `rows`
 * field, never persisted server-side. */
export async function postSerializeCsv(file: File): Promise<CsvUploadResponse> {
  const form = new FormData();
  form.append("file", file);
  const res = await fetch(`${API_BASE}/serialize/csv`, { method: "POST", body: form });
  if (!res.ok) {
    const fallback = `CSV upload failed: ${res.status} ${res.statusText}`;
    let detail = fallback;
    try {
      detail = extractErrorDetail(await res.json(), fallback);
    } catch {
      // non-JSON error body -- keep the fallback.
    }
    throw new ApiError(res.status, detail);
  }
  return (await res.json()) as CsvUploadResponse;
}

export function getPrinterStatus(): Promise<PrinterStatusResponse> {
  return request<PrinterStatusResponse>("/printer/status");
}

/** POST /api/v1/printer/cut (feed & cut design doc, 2026-08-04): queues a REAL
 * print job (`kind: "feed_cut"`, see api/types.ts's own doc) that feeds the
 * tape ~24.5mm/MIN_FEED_MM past the cutter and cuts -- the P-touch raster
 * protocol has no standalone cut opcode, so this is built the exact same
 * way any job's own trailing cut is (one blank all-white line + auto-cut).
 * Same 202 `{job_id}` contract, same job_id type, as POST /api/v1/print --
 * see hooks/useFeedCut.ts, the only intended caller. */
export function postPrinterCut(): Promise<PrintJobResponse> {
  return request<PrintJobResponse>("/printer/cut", { method: "POST" });
}

/** data: URL for a base64 PNG payload, as returned by /api/v1/render/preview
 * (png_b64) or a print job's thumbnail_png_b64. */
export function pngDataUrl(pngB64: string): string {
  return `data:image/png;base64,${pngB64}`;
}

// --- Presets (task 2.13) ------------------------------------------------

/** GET /api/v1/presets?label_type=&q= -- both filters are optional and combine
 * with AND server-side (db.list_presets). Already sorted favorite-first,
 * then most-recently-updated (see that function's own ORDER BY) -- the
 * Presets page renders this order as-is. */
export function getPresets(params: { label_type?: string; q?: string } = {}): Promise<Preset[]> {
  const search = new URLSearchParams();
  if (params.label_type) search.set("label_type", params.label_type);
  if (params.q) search.set("q", params.q);
  const qs = search.toString();
  return request<Preset[]>(`/presets${qs ? `?${qs}` : ""}`);
}

export function postPreset(body: PresetCreateRequest): Promise<Preset> {
  return request<Preset>("/presets", { method: "POST", body: JSON.stringify(body) });
}

/** PUT /api/v1/presets/{id} -- a true partial update; only send the fields
 * that actually changed (an omitted field is left untouched server-side,
 * see api/router_presets.py's PresetUpdate docstring). */
export function putPreset(id: string, body: PresetUpdateRequest): Promise<Preset> {
  return request<Preset>(`/presets/${id}`, { method: "PUT", body: JSON.stringify(body) });
}

export function deletePreset(id: string): Promise<void> {
  return request<void>(`/presets/${id}`, { method: "DELETE" });
}

/** POST /api/v1/presets/{id}/print -- `body` may be omitted entirely (every
 * field of PresetPrintRequest is itself optional server-side); passing
 * `undefined` here sends no request body at all (matches request()'s own
 * "no Content-Type when body is undefined" branch), not an empty `{}`. */
export function postPresetPrint(id: string, body?: PresetPrintRequest): Promise<PrintJobResponse> {
  return request<PrintJobResponse>(`/presets/${id}/print`, {
    method: "POST",
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
}

// --- History (task 2.13) -------------------------------------------------

export function getHistory(params: HistoryListParams = {}): Promise<HistoryListResponse> {
  const search = new URLSearchParams();
  if (params.page !== undefined) search.set("page", String(params.page));
  if (params.page_size !== undefined) search.set("page_size", String(params.page_size));
  if (params.status) search.set("status", params.status);
  if (params.q) search.set("q", params.q);
  const qs = search.toString();
  return request<HistoryListResponse>(`/history${qs ? `?${qs}` : ""}`);
}

/** GET /api/v1/history/{id} -- the FULL job resource (definition included),
 * unlike GET /api/v1/history's own deliberately light list items. */
export function getHistoryJob(id: string): Promise<HistoryJob> {
  return request<HistoryJob>(`/history/${id}`);
}

export function postHistoryReprint(id: string): Promise<ReprintResponse> {
  return request<ReprintResponse>(`/history/${id}/reprint`, { method: "POST" });
}

export function deleteHistoryJob(id: string): Promise<void> {
  return request<void>(`/history/${id}`, { method: "DELETE" });
}

// --- Gallery (task 2.14) ------------------------------------------------

/** GET /api/v1/gallery -- the curated all-types example catalogue, rendered
 * server-side through the exact /api/v1/render/preview pipeline and cached
 * in-process there (cheap after the first call). */
export function getGallery(): Promise<GalleryItem[]> {
  return request<GalleryItem[]>("/gallery");
}

// --- HomeBox (task 3.4) --------------------------------------------------
// Mirrors backend/api/v1/router_homebox.py. The browser never talks to
// HomeBox directly -- every one of these is a proxied, read-only GET (plus
// PUT .../settings, this app's OWN setting, not HomeBox's).

/** GET /api/v1/homebox/status -- always 200; see HomeboxStatus's own doc. */
export function getHomeboxStatus(): Promise<HomeboxStatus> {
  return request<HomeboxStatus>("/homebox/status");
}

export interface HomeboxEntitiesParams {
  q?: string;
  page?: number;
  page_size?: number;
  parent_id?: string;
}

/** GET /api/v1/homebox/entities -- `q` and `parent_id` combine server-side
 * (see router_homebox.py's list_entities); 503 while unconfigured, 502 for
 * a genuine HomeBox-side problem (both surface through ApiError same as
 * every other route). */
export function getHomeboxEntities(params: HomeboxEntitiesParams = {}): Promise<HomeboxEntityPage> {
  const search = new URLSearchParams();
  if (params.q) search.set("q", params.q);
  if (params.page !== undefined) search.set("page", String(params.page));
  if (params.page_size !== undefined) search.set("page_size", String(params.page_size));
  if (params.parent_id) search.set("parent_id", params.parent_id);
  const qs = search.toString();
  return request<HomeboxEntityPage>(`/homebox/entities${qs ? `?${qs}` : ""}`);
}

/** GET /api/v1/homebox/entities/tree -- `with_items` defaults to false (the
 * browse page's own left rail is locations-only; see components/
 * HomeboxLocationTree.tsx, which also filters defensively on `type` itself). */
export function getHomeboxTree(withItems = false): Promise<HomeboxTreeItem[]> {
  return request<HomeboxTreeItem[]>(`/homebox/entities/tree${withItems ? "?with_items=true" : ""}`);
}

/** GET /api/v1/homebox/entities/{id}/path -- root-first ancestor chain,
 * entity itself last (see HomeboxPathSegment's own doc); the "Add to tray"
 * breadcrumb source (lib/homebox.ts's buildBreadcrumb). */
export function getHomeboxEntityPath(id: string): Promise<HomeboxPathSegment[]> {
  return request<HomeboxPathSegment[]>(`/homebox/entities/${encodeURIComponent(id)}/path`);
}

/** GET /api/v1/homebox/assets/{assetId} -- zero, one, or many matches (asset
 * ids are NOT unique); the browse page's own asset-id-jump disambiguation
 * renders all of them as cards for the user to pick from. */
export function getHomeboxAssetMatches(assetId: string): Promise<HomeboxEntitySummary[]> {
  return request<HomeboxEntitySummary[]>(`/homebox/assets/${encodeURIComponent(assetId)}`);
}

/** POST /api/v1/homebox/entities/bulk -- sequential server-side; per-row
 * failures come back in `results` (HTTP 200), only a bad request (422) or a
 * disabled-writes deployment (403) throws. */
export function postHomeboxBulkCreate(body: HomeboxBulkCreateRequest): Promise<HomeboxBulkCreateResponse> {
  return request<HomeboxBulkCreateResponse>("/homebox/entities/bulk", { method: "POST", body: JSON.stringify(body) });
}

/** PUT /api/v1/homebox/entities/{id} -- partial update (403 when writes are off). */
export function putHomeboxEntity(id: string, body: HomeboxEntityUpdate): Promise<HomeboxEntity> {
  return request<HomeboxEntity>(`/homebox/entities/${encodeURIComponent(id)}`, { method: "PUT", body: JSON.stringify(body) });
}

/** POST /api/v1/ai/describe (multipart: 1-4 `files`, optional `entity_id`).
 * Writes nothing; failures come back as ApiError with a readable message. */
export function postAiDescribe(files: File[], entityId?: string): Promise<AiSuggestion> {
  const form = new FormData();
  for (const f of files) form.append("files", f, f.name);
  if (entityId) form.append("entity_id", entityId);
  return request<AiSuggestion>("/ai/describe", { method: "POST", body: form });
}

/** GET /api/v1/ai/models -- uses the SAVED key/URL (save settings first). */
export function getAiModels(provider?: string): Promise<AiModels> {
  const qs = provider ? `?provider=${encodeURIComponent(provider)}` : "";
  return request<AiModels>(`/ai/models${qs}`);
}

/** GET /api/v1/ai/default-prompt -- the built-in instruction text. */
export function getDefaultAiPrompt(): Promise<AiDefaultPrompt> {
  return request<AiDefaultPrompt>("/ai/default-prompt");
}

/** POST /api/v1/ai/test */
export function postAiTest(): Promise<AiTestResult> {
  return request<AiTestResult>("/ai/test", { method: "POST" });
}

/** POST target for a photo upload (multipart: `file`, `primary`) -- exported
 * as a path builder so an XHR-progress uploader can share it. */
export function homeboxAttachmentsPath(entityId: string): string {
  return `${API_BASE}/homebox/entities/${encodeURIComponent(entityId)}/attachments`;
}

/** GET /api/v1/homebox/tags (writes-enabled deployments only). */
export function getHomeboxTags(): Promise<HomeboxNamedRef[]> {
  return request<HomeboxNamedRef[]>("/homebox/tags");
}

/** GET /api/v1/homebox/entity-types (writes-enabled deployments only). */
export function getHomeboxEntityTypes(): Promise<HomeboxNamedRef[]> {
  return request<HomeboxNamedRef[]>("/homebox/entity-types");
}

/** GET /api/v1/homebox/settings -- `effective_qr_base_url` is what "Add to
 * tray" reads to compose a label's `qr_data` (see lib/homebox.ts's
 * buildHomeboxLabelDefinition); never fabricate a base URL when it's null. */
export function getHomeboxSettings(): Promise<HomeboxSettings> {
  return request<HomeboxSettings>("/homebox/settings");
}

/** PUT /api/v1/homebox/settings (task 4.2's Settings page) -- `qr_base_url:
 * null` clears the stored override back to the config.homebox_url
 * fallback; any 422 (bad scheme, embedded whitespace, over max_length)
 * comes back through the same ApiError/extractErrorDetail path as every
 * other route. */
export function putHomeboxSettings(body: HomeboxSettingsUpdate): Promise<HomeboxSettings> {
  return request<HomeboxSettings>("/homebox/settings", { method: "PUT", body: JSON.stringify(body) });
}

// --- Auth (task 4.1) --------------------------------------------------
// Mirrors backend/api/v1/router_auth.py. Signing IN is a real browser
// navigation, not a fetch: GET /api/v1/auth/login 302s the WHOLE PAGE to the
// IdP, which a fetch() call cannot do (it would follow the redirect
// in-band and hand back the IdP's own login HTML as this app's response
// body) -- so there is deliberately no postAuthLogin() here; AppShell's
// sign-in panel links to it directly via a plain <a href>.

/** GET /api/v1/auth/me -- always 200, in BOTH auth modes; see hooks/useAuth.ts,
 * the only intended caller. */
export function getAuthMe(): Promise<AuthMe> {
  return request<AuthMe>("/auth/me");
}

/** POST /api/v1/auth/logout -- 204/no body. AppShell's sign-out button calls
 * this and then reloads the page, rather than hand-resetting every piece
 * of client-side state (query cache, zustand stores) itself. */
export function postAuthLogout(): Promise<void> {
  return request<void>("/auth/logout", { method: "POST" });
}

// --- Settings (task 4.5) -------------------------------------------------

/** GET /api/v1/printer/bridge-identity -- this app's public certificate for
 * pairing with a Pi printer bridge (generated server-side on first call). */
export function getBridgeIdentity(): Promise<BridgeIdentity> {
  return request<BridgeIdentity>("/printer/bridge-identity");
}

/** GET /api/v1/settings -- every editable (DB-overlay) row plus a handful of
 * read-only, informational ones (see api/types.ts's SettingRow doc for the
 * exact shape). */
export function getSettings(): Promise<SettingsResponse> {
  return request<SettingsResponse>("/settings");
}

/** PUT /api/v1/settings -- a true partial update (an omitted field is left
 * untouched server-side; `null` reverts that field to its env/default
 * value). Returns the SAME shape GET does, already reflecting the change
 * (including any homebox client rebuild server-side) -- callers should
 * write the response straight into the ["settings"] query cache rather
 * than refetching. */
export function putSettings(partial: SettingsUpdate): Promise<SettingsResponse> {
  return request<SettingsResponse>("/settings", { method: "PUT", body: JSON.stringify(partial) });
}

/** POST /api/v1/auth/oidc-test -- returns the IdP authorize URL to navigate to. */
export function oidcTest(body: OidcTestRequest): Promise<OidcTestResponse> {
  return request<OidcTestResponse>("/auth/oidc-test", { method: "POST", body: JSON.stringify(body) });
}

/** POST /api/v1/auth/rotate-session-secret -- 204; signs everyone out. */
export async function rotateSessionSecret(): Promise<void> {
  await request<void>("/auth/rotate-session-secret", { method: "POST" });
}

/** GET /api/v1/api-keys -- active keys (no plaintext). */
export function listApiKeys(): Promise<ApiKey[]> {
  return request<ApiKey[]>("/api-keys");
}

/** POST /api/v1/api-keys -- the response carries the plaintext key once. */
export function createApiKey(body: { name: string; scope: "read" | "write" }): Promise<ApiKeyCreated> {
  return request<ApiKeyCreated>("/api-keys", { method: "POST", body: JSON.stringify(body) });
}

/** DELETE /api/v1/api-keys/{id} -- revoke. */
export function revokeApiKey(id: string): Promise<void> {
  return request<void>(`/api-keys/${encodeURIComponent(id)}`, { method: "DELETE" });
}
