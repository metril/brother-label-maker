import { useEffect, useState } from "react";
import type { FormEvent } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useSearchParams } from "react-router-dom";
import { ApiError, oidcTest, putHomeboxSettings, rotateSessionSecret } from "../api/client";
import type { SettingRow, SettingsSource } from "../api/types";
import { ApiKeysSection } from "../components/ApiKeysSection";
import { Pending } from "../components/ui/Pending";
import { NumberInput, Select, Textarea, TextInput } from "../components/ui/inputs";
import { Switch } from "../components/ui/Switch";
import { ThemeToggle } from "../components/ui/ThemeToggle";
import {
  errorText,
  fieldLabelText,
  helpText,
  panel,
  panelHeading,
  primaryButtonClass,
  typeHeading,
} from "../components/ui/styles";
import { HOMEBOX_SETTINGS_QUERY_KEY, useHomeboxSettingsQuery } from "../hooks/useHomeboxSettings";
import { useBridgeIdentity } from "../hooks/useBridgeIdentity";
import { SETTINGS_QUERY_KEY, useSettingsQuery, useUpdateSettings } from "../hooks/useSettings";
import { useAiModels, useAiTest, useDefaultAiPrompt } from "../hooks/useAi";
import { AI_PROVIDERS } from "../lib/ai";

const SECONDARY_BUTTON_CLASS =
  "rounded-md border border-deck-600 bg-deck-800 px-4 py-2 text-[13px] font-medium text-deck-200 hover:border-deck-400 disabled:cursor-not-allowed disabled:opacity-60";

const ELS_TAPE_MM_MIN = 3.5;
const ELS_TAPE_MM_MAX = 36;

function findRow(rows: SettingRow[], key: string): SettingRow | undefined {
  return rows.find((row) => row.key === key);
}

/** A small mono tag naming WHERE a setting's current effective value comes
 * from -- `"db"` (saved from this page), `"default"` (the built-in default), or
 * `"env"` (legacy; no longer produced for editable rows). */
function ProvenanceBadge({ source }: { source: SettingsSource }) {
  return (
    <span className="ml-1.5 rounded border border-deck-700 px-1 py-0.5 font-condensed text-[9px] uppercase tracking-wide text-deck-400">
      {source}
    </span>
  );
}

function ResetButton({
  onClick,
  disabled,
  label = "Reset to default",
}: {
  onClick: () => void;
  disabled?: boolean;
  /** Defaults to "Reset to default". The two DB-only fields
   * (keep_printer_awake/keep_awake_interval_min, see settings_overlay.py)
   * have no env tier at all -- provenance() for those only ever reports
   * "db" or "default" -- so their own reset buttons pass "Reset to
   * default" instead, since that's genuinely what clicking it does. */
  label?: string;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      className="text-[11px] font-medium text-deck-400 underline decoration-dotted hover:text-amber-300 disabled:cursor-not-allowed disabled:opacity-60"
    >
      {label}
    </button>
  );
}

function SettingErrorText({ mutation }: { mutation: ReturnType<typeof useUpdateSettings> }) {
  if (!mutation.isError) return null;
  return (
    <p role="alert" className={errorText}>
      {mutation.error instanceof ApiError ? mutation.error.message : "Could not save this setting."}
    </p>
  );
}

// --- Printer section: three Selects + one Switch, each independently ------
// editable (a change fires PUT /api/v1/settings immediately -- no separate
// Save button, matching Switch's own "takes effect immediately" ethos and
// keeping a fixed, small choice set out of the buffered-text-input pattern
// the URL/number fields below need instead).

interface SelectSettingRowProps {
  label: string;
  fieldKey: string;
  rows: SettingRow[];
  options: { value: string; label: string }[];
}

function SelectSettingRow({ label, fieldKey, rows, options }: SelectSettingRowProps) {
  const row = findRow(rows, fieldKey);
  const mutation = useUpdateSettings();
  const value = typeof row?.value === "string" ? row.value : (options[0]?.value ?? "");

  return (
    <div className="border-b border-deck-800 py-2 text-[13px] last:border-b-0">
      <div className="flex items-center justify-between gap-3">
        <span className="flex items-center text-deck-200">
          {label}
          {row && <ProvenanceBadge source={row.source} />}
        </span>
        <div className="flex items-center gap-2">
          <Select
            value={value}
            onChange={(next) => mutation.mutate({ [fieldKey]: next })}
            options={options}
            ariaLabel={label}
            disabled={mutation.isPending}
          />
          {row?.source === "db" && (
            <ResetButton onClick={() => mutation.mutate({ [fieldKey]: null })} disabled={mutation.isPending} />
          )}
        </div>
      </div>
      <SettingErrorText mutation={mutation} />
    </div>
  );
}

function SwitchSettingRow({
  label,
  fieldKey,
  rows,
  resetLabel,
  help,
}: {
  label: string;
  fieldKey: string;
  rows: SettingRow[];
  resetLabel?: string;
  help?: string;
}) {
  const row = findRow(rows, fieldKey);
  const mutation = useUpdateSettings();
  const checked = row?.value === true;

  return (
    <div className="border-b border-deck-800 py-2 text-[13px] last:border-b-0">
      <div className="flex items-center justify-between gap-3">
        <span className="flex items-center">
          <Switch
            id={`setting-${fieldKey}`}
            checked={checked}
            onChange={(next) => mutation.mutate({ [fieldKey]: next })}
            label={label}
            disabled={mutation.isPending}
          />
          {row && <ProvenanceBadge source={row.source} />}
        </span>
        {row?.source === "db" && (
          <ResetButton
            onClick={() => mutation.mutate({ [fieldKey]: null })}
            disabled={mutation.isPending}
            {...(resetLabel ? { label: resetLabel } : {})}
          />
        )}
      </div>
      {help && <p className={helpText}>{help}</p>}
      <SettingErrorText mutation={mutation} />
    </div>
  );
}

const PRINTER_MODE_OPTIONS = [
  { value: "mock", label: "Mock" },
  { value: "usb", label: "USB" },
  { value: "remote", label: "Remote (Pi bridge)" },
];
const INIT_STRATEGY_OPTIONS = [
  { value: "classic", label: "Classic" },
  { value: "e310bt", label: "E310BT" },
];
const BIT_ORDER_OPTIONS = [
  { value: "msb_first", label: "MSB first" },
  { value: "lsb_first", label: "LSB first" },
];

// -- keep-awake poller (commit 6): a DB-only Switch + buffered number field,
// no AppConfig/env tier for either (settings_overlay.py's _DB_ONLY_DEFAULTS)
// -- ridden on the same SwitchSettingRow every other boolean setting uses,
// and a KeepAwakeIntervalField mirroring ElsTapeMmField's buffered-number
// pattern below (the only other numeric editable field on this page) since
// a free-typed number needs the same "don't fight the user mid-edit,
// explicit Save" contract NumberInput itself documents.

const KEEP_AWAKE_INTERVAL_MIN_MIN = 1;
const KEEP_AWAKE_INTERVAL_MIN_MAX = 60;

function KeepAwakeIntervalField({ rows }: { rows: SettingRow[] }) {
  const row = findRow(rows, "keep_awake_interval_min");
  const serverValue = typeof row?.value === "number" ? row.value : null;
  const mutation = useUpdateSettings();
  const [value, setValue] = useState<number | undefined>(serverValue ?? undefined);

  useEffect(() => {
    setValue(serverValue ?? undefined);
  }, [serverValue]);

  const outOfRange =
    value === undefined || value < KEEP_AWAKE_INTERVAL_MIN_MIN || value > KEEP_AWAKE_INTERVAL_MIN_MAX;

  function handleSave() {
    if (outOfRange || value === undefined) return;
    mutation.mutate({ keep_awake_interval_min: value });
  }

  return (
    <div className="mt-2">
      <div className="mb-1 flex items-center justify-between">
        <span className="flex items-center text-deck-200">
          Keep-awake interval (minutes)
          {row && <ProvenanceBadge source={row.source} />}
        </span>
        {row?.source === "db" && (
          <ResetButton
            onClick={() => mutation.mutate({ keep_awake_interval_min: null })}
            disabled={mutation.isPending}
            label="Reset to default"
          />
        )}
      </div>
      <div className="flex items-center gap-2">
        <NumberInput
          value={value}
          onChange={setValue}
          min={KEEP_AWAKE_INTERVAL_MIN_MIN}
          max={KEEP_AWAKE_INTERVAL_MIN_MAX}
          ariaLabel="Keep-awake interval (minutes)"
        />
        <button
          type="button"
          onClick={handleSave}
          disabled={outOfRange || mutation.isPending}
          className={primaryButtonClass}
        >
          Save
        </button>
      </div>
      {outOfRange && (
        <p role="alert" className={errorText}>
          must be between {KEEP_AWAKE_INTERVAL_MIN_MIN} and {KEEP_AWAKE_INTERVAL_MIN_MAX}
        </p>
      )}
      <SettingErrorText mutation={mutation} />
    </div>
  );
}

// --- Printer mode + remote bridge fields -------------------------------
// Picking "Remote" doesn't PUT by itself: the backend refuses remote mode
// without a bridge address and certificate, so the mode is saved together
// with them (one PUT) from this row's own Save button.

function PrinterModeRow({ rows }: { rows: SettingRow[] }) {
  const modeRow = findRow(rows, "printer_mode");
  const serverMode = typeof modeRow?.value === "string" ? modeRow.value : "mock";
  const serverAddress = (findRow(rows, "printer_bridge_address")?.value as string | null | undefined) ?? "";
  const serverCert = (findRow(rows, "printer_bridge_cert")?.value as string | null | undefined) ?? "";
  const mutation = useUpdateSettings();
  const [pendingRemote, setPendingRemote] = useState(false);
  const [address, setAddress] = useState(serverAddress);
  const [cert, setCert] = useState(serverCert);
  const [copyMessage, setCopyMessage] = useState<string | null>(null);

  useEffect(() => setAddress(serverAddress), [serverAddress]);
  useEffect(() => setCert(serverCert), [serverCert]);

  const shownMode = pendingRemote ? "remote" : serverMode;
  const remote = shownMode === "remote";
  const identity = useBridgeIdentity(remote);

  function handleModeChange(next: string) {
    if (next === "remote" && !(serverAddress && serverCert)) {
      setPendingRemote(true); // wait for the address + certificate
      return;
    }
    setPendingRemote(false);
    mutation.mutate({ printer_mode: next });
  }

  function handleSaveRemote() {
    mutation.mutate(
      { printer_mode: "remote", printer_bridge_address: address.trim(), printer_bridge_cert: cert.trim() },
      { onSuccess: () => setPendingRemote(false) },
    );
  }

  async function handleCopy(text: string) {
    // navigator.clipboard needs a secure context; plain-http LAN has none.
    if (!navigator.clipboard) {
      setCopyMessage("Copy is unavailable over plain http -- select the text and copy it manually.");
      return;
    }
    try {
      await navigator.clipboard.writeText(text);
      setCopyMessage("Copied to clipboard.");
    } catch {
      setCopyMessage("Could not copy -- select the text and copy it manually.");
    }
  }

  return (
    <div className="border-b border-deck-800 py-2 text-[13px]">
      <div className="flex items-center justify-between gap-3">
        <span className="flex items-center text-deck-200">
          Printer mode
          {modeRow && <ProvenanceBadge source={modeRow.source} />}
        </span>
        <div className="flex items-center gap-2">
          <Select
            value={shownMode}
            onChange={handleModeChange}
            options={PRINTER_MODE_OPTIONS}
            ariaLabel="Printer mode"
            disabled={mutation.isPending}
          />
          {modeRow?.source === "db" && !pendingRemote && (
            <ResetButton onClick={() => mutation.mutate({ printer_mode: null })} disabled={mutation.isPending} />
          )}
        </div>
      </div>
      {remote && (
        <div className="mt-3 flex flex-col gap-3">
          <div>
            <label htmlFor="bridge-address" className={fieldLabelText}>
              Bridge address
            </label>
            <TextInput
              id="bridge-address"
              value={address}
              onChange={setAddress}
              placeholder="pi.local or 10.0.0.5:9177"
              maxLength={255}
            />
          </div>
          <div>
            <label htmlFor="bridge-cert" className={fieldLabelText}>
              Bridge certificate
            </label>
            <p className={helpText}>
              Paste the output of <code className="font-mono">show-cert</code> from the Pi. Public certificate only --
              never a private key.
            </p>
            <Textarea
              id="bridge-cert"
              value={cert}
              onChange={setCert}
              rows={6}
              placeholder="-----BEGIN CERTIFICATE-----"
              maxLength={8000}
            />
          </div>
          <div>
            <button
              type="button"
              onClick={handleSaveRemote}
              disabled={address.trim() === "" || cert.trim() === "" || mutation.isPending}
              className={primaryButtonClass}
            >
              Save remote printer
            </button>
          </div>
          <div>
            <span className={fieldLabelText}>This app&apos;s certificate</span>
            <p className={helpText}>
              Give this to the bridge: <code className="font-mono">bridge pair -</code>, then restart the bridge.
            </p>
            {identity.isPending ? (
              <Pending />
            ) : identity.isError || !identity.data ? (
              <p role="alert" className={errorText}>
                Could not load this app&apos;s certificate.
              </p>
            ) : (
              <>
                <pre
                  aria-label="App certificate"
                  className="mt-1 overflow-x-auto rounded-md border border-deck-600 bg-deck-800 p-2 font-mono text-[11px] text-deck-200"
                >
                  {identity.data.cert_pem}
                </pre>
                <p className={helpText}>
                  SHA-256 fingerprint: <span className="font-mono">{identity.data.fingerprint}</span>
                </p>
                <button
                  type="button"
                  onClick={() => void handleCopy(identity.data.cert_pem)}
                  className={`mt-2 ${SECONDARY_BUTTON_CLASS}`}
                >
                  Copy certificate
                </button>
                {copyMessage && <p className={helpText}>{copyMessage}</p>}
              </>
            )}
          </div>
        </div>
      )}
      <SettingErrorText mutation={mutation} />
    </div>
  );
}

function PrinterSection({ rows }: { rows: SettingRow[] }) {
  return (
    <section className={panel}>
      <h2 className={panelHeading}>Printer</h2>
      <p className={helpText}>
        Changing init strategy, bit order, or flip pins can produce garbage prints on the wrong hardware -- this
        printer&apos;s hardware-verified combination is Classic / MSB first / Flip pins on.
      </p>
      <div className="mt-3">
        <PrinterModeRow rows={rows} />
        <SelectSettingRow
          label="Init strategy"
          fieldKey="printer_init_strategy"
          rows={rows}
          options={INIT_STRATEGY_OPTIONS}
        />
        <SelectSettingRow label="Bit order" fieldKey="printer_bit_order" rows={rows} options={BIT_ORDER_OPTIONS} />
        <SwitchSettingRow label="Flip pins" fieldKey="printer_flip_pins" rows={rows} />
      </div>
      <div className="mt-3 border-t border-deck-800 pt-3">
        <SwitchSettingRow
          label="Keep printer awake"
          fieldKey="keep_printer_awake"
          rows={rows}
          resetLabel="Reset to default"
        />
        <KeepAwakeIntervalField rows={rows} />
        <p className={helpText}>
          Sends a status request every N minutes to stop the printer&apos;s auto power-off idle timer (USB or remote
          mode).
        </p>
      </div>
    </section>
  );
}

// --- HomeBox section: URL (buffered text + Save/Clear), API key --------
// (write-only: never populated from the server, only "set"/"not set" plus
// Save-to-replace/Clear), and the existing qr_base_url panel from before
// this task, unchanged in behavior.

function homeboxUrlError(raw: string): string | null {
  const trimmed = raw.trim();
  if (trimmed === "") return null; // blank means "clear on save", always valid to submit
  const value = trimmed.replace(/\/+$/, "");
  if (!/^https?:\/\//.test(value) || value === "http://" || value === "https://") {
    return "must be an http(s) URL, e.g. https://homebox.example.com";
  }
  if (/\s/.test(value)) return "must not contain whitespace";
  return null;
}

function HomeboxUrlField({ rows }: { rows: SettingRow[] }) {
  const row = findRow(rows, "homebox_url");
  const serverValue = typeof row?.value === "string" ? row.value : null;
  const mutation = useUpdateSettings();
  const [raw, setRaw] = useState(serverValue ?? "");

  // Resyncs FROM the server value only when it actually changes (a fresh
  // load, a successful save, or a "Reset to default"/Clear) -- never clobbers
  // an in-progress, not-yet-saved edit, same reasoning as ui/inputs.tsx's
  // NumberInput.
  useEffect(() => {
    setRaw(serverValue ?? "");
  }, [serverValue]);

  const validityError = homeboxUrlError(raw);

  function handleSave() {
    const trimmed = raw.trim();
    mutation.mutate({ homebox_url: trimmed === "" ? null : trimmed.replace(/\/+$/, "") });
  }

  function handleClear() {
    mutation.mutate({ homebox_url: null });
  }

  return (
    <div>
      <div className="mb-1 flex items-center justify-between">
        <label htmlFor="homebox-url" className={fieldLabelText}>
          HomeBox URL
        </label>
        {row && <ProvenanceBadge source={row.source} />}
      </div>
      <TextInput id="homebox-url" value={raw} onChange={setRaw} placeholder="https://homebox.example.com" maxLength={255} />
      {validityError && (
        <p role="alert" className={errorText}>
          {validityError}
        </p>
      )}
      <SettingErrorText mutation={mutation} />
      <div className="mt-2 flex gap-3">
        <button
          type="button"
          onClick={handleSave}
          disabled={!!validityError || mutation.isPending}
          className={primaryButtonClass}
        >
          Save
        </button>
        <button type="button" onClick={handleClear} disabled={mutation.isPending} className={SECONDARY_BUTTON_CLASS}>
          Clear
        </button>
      </div>
    </div>
  );
}

function SecretKeyField({
  rows,
  fieldKey,
  inputId,
  label,
  placeholder,
}: {
  rows: SettingRow[];
  fieldKey: string;
  inputId: string;
  label: string;
  placeholder: string;
}) {
  const row = findRow(rows, fieldKey);
  const isSet = row?.set === true;
  const mutation = useUpdateSettings();
  const [raw, setRaw] = useState("");

  function handleSave() {
    const trimmed = raw.trim();
    if (trimmed === "") return; // nothing typed -- Clear is the way to unset, not an empty Save
    mutation.mutate({ [fieldKey]: trimmed }, { onSuccess: () => setRaw("") });
  }

  function handleClear() {
    setRaw("");
    mutation.mutate({ [fieldKey]: null });
  }

  return (
    <div>
      <div className="mb-1 flex items-center justify-between">
        <label htmlFor={inputId} className={fieldLabelText}>
          {label}
        </label>
        {row && <ProvenanceBadge source={row.source} />}
      </div>
      <p className={helpText}>
        <strong className="text-deck-200">{isSet ? "Key set." : "Not set."}</strong> Never shown once saved -- type a
        new key to replace it.
      </p>
      <div className="mt-2 flex items-center gap-2">
        <TextInput
          id={inputId}
          value={raw}
          onChange={setRaw}
          placeholder={isSet ? "enter a new key to replace it" : placeholder}
          type="password"
          autoComplete="off"
          maxLength={500}
        />
        <button
          type="button"
          onClick={handleSave}
          disabled={raw.trim() === "" || mutation.isPending}
          className={primaryButtonClass}
        >
          Save
        </button>
        {isSet && (
          <button type="button" onClick={handleClear} disabled={mutation.isPending} className={SECONDARY_BUTTON_CLASS}>
            Clear
          </button>
        )}
      </div>
      <SettingErrorText mutation={mutation} />
    </div>
  );
}

function HomeboxApiKeyField({ rows }: { rows: SettingRow[] }) {
  return (
    <SecretKeyField
      rows={rows}
      fieldKey="homebox_api_key"
      inputId="homebox-api-key"
      label="HomeBox API key"
      placeholder="hb_..."
    />
  );
}

function QrBaseUrlPanel() {
  const queryClient = useQueryClient();
  const settingsQuery = useHomeboxSettingsQuery();

  const [qrBaseUrl, setQrBaseUrl] = useState("");
  const [initialized, setInitialized] = useState(false);

  useEffect(() => {
    if (settingsQuery.data && !initialized) {
      setQrBaseUrl(settingsQuery.data.qr_base_url ?? "");
      setInitialized(true);
    }
  }, [settingsQuery.data, initialized]);

  const saveMutation = useMutation({
    mutationFn: (value: string | null) => putHomeboxSettings({ qr_base_url: value }),
    onSuccess: (data) => {
      setQrBaseUrl(data.qr_base_url ?? "");
      queryClient.setQueryData(HOMEBOX_SETTINGS_QUERY_KEY, data);
    },
  });

  function handleSubmit(e: FormEvent) {
    e.preventDefault();
    const trimmed = qrBaseUrl.trim();
    saveMutation.mutate(trimmed === "" ? null : trimmed);
  }

  function handleClear() {
    setQrBaseUrl("");
    saveMutation.mutate(null);
  }

  return (
    <section className="border-t border-deck-800 pt-4">
      <h3 className={panelHeading}>QR base URL</h3>
      {settingsQuery.isPending ? (
        <Pending />
      ) : settingsQuery.isError || !settingsQuery.data ? (
        <p role="alert" className={errorText}>
          Could not load HomeBox settings.
        </p>
      ) : (
        <form className="flex flex-col gap-3" onSubmit={handleSubmit}>
          <p className={helpText}>
            The base URL embedded in printed QR codes for HomeBox labels (e.g. https://homebox.example.com/item or
            .../a/&lt;assetId&gt;). Leave blank to fall back to the HomeBox URL set above.
          </p>
          <div>
            <label htmlFor="qr-base-url" className={`${fieldLabelText} mb-1 block`}>
              QR base URL
            </label>
            <TextInput
              id="qr-base-url"
              value={qrBaseUrl}
              onChange={(value) => {
                setQrBaseUrl(value);
                saveMutation.reset();
              }}
              placeholder="https://homebox.example.com"
              maxLength={255}
            />
            <p className={helpText}>
              Effective value right now:{" "}
              <span className="font-mono text-deck-200">{settingsQuery.data.effective_qr_base_url ?? "none configured"}</span>
            </p>
          </div>

          {saveMutation.isError && (
            <p role="alert" className={errorText}>
              {saveMutation.error instanceof ApiError ? saveMutation.error.message : "Could not save settings."}
            </p>
          )}
          {saveMutation.isSuccess && (
            <p role="status" className="text-[13px] text-sage-400">
              Saved.
            </p>
          )}

          <div className="flex gap-3">
            <button type="submit" disabled={saveMutation.isPending} className={primaryButtonClass}>
              {saveMutation.isPending ? "Saving…" : "Save"}
            </button>
            <button type="button" onClick={handleClear} disabled={saveMutation.isPending} className={SECONDARY_BUTTON_CLASS}>
              Clear (use fallback)
            </button>
          </div>
        </form>
      )}
    </section>
  );
}

function HomeboxSection({ rows }: { rows: SettingRow[] }) {
  return (
    <section className={panel}>
      <h2 className={panelHeading}>HomeBox</h2>
      <div className="flex flex-col gap-4">
        <HomeboxUrlField rows={rows} />
        <HomeboxApiKeyField rows={rows} />
        <SwitchSettingRow
          label="Allow writes to HomeBox"
          fieldKey="homebox_writes_enabled"
          rows={rows}
          resetLabel="Reset to default"
          help="Lets this app create items and upload photos in HomeBox. Your HomeBox API key needs write access."
        />
        <QrBaseUrlPanel />
      </div>
    </section>
  );
}

// --- AI section: provider, write-only keys, URLs, model dropdown, Test -------

function AiUrlField({
  rows,
  fieldKey,
  inputId,
  label,
  placeholder,
}: {
  rows: SettingRow[];
  fieldKey: string;
  inputId: string;
  label: string;
  placeholder: string;
}) {
  const row = findRow(rows, fieldKey);
  const serverValue = typeof row?.value === "string" ? row.value : "";
  const mutation = useUpdateSettings();
  const [raw, setRaw] = useState(serverValue);
  useEffect(() => {
    setRaw(serverValue);
  }, [serverValue]);
  const validityError = homeboxUrlError(raw);
  const trimmed = raw.trim().replace(/\/+$/, "");

  return (
    <div>
      <div className="mb-1 flex items-center justify-between">
        <label htmlFor={inputId} className={fieldLabelText}>
          {label}
        </label>
        {row && <ProvenanceBadge source={row.source} />}
      </div>
      <div className="flex items-center gap-2">
        <TextInput id={inputId} value={raw} onChange={setRaw} placeholder={placeholder} maxLength={255} />
        <button
          type="button"
          onClick={() => mutation.mutate({ [fieldKey]: trimmed === "" ? null : trimmed })}
          disabled={!!validityError || mutation.isPending}
          className={primaryButtonClass}
        >
          Save
        </button>
      </div>
      {validityError && (
        <p role="alert" className={errorText}>
          {validityError}
        </p>
      )}
      <SettingErrorText mutation={mutation} />
    </div>
  );
}

function AiModelField({ rows, provider, ready }: { rows: SettingRow[]; provider: string; ready: boolean }) {
  const row = findRow(rows, "ai_model");
  const current = typeof row?.value === "string" ? row.value : "";
  const models = useAiModels(provider, ready);
  const mutation = useUpdateSettings();
  const [custom, setCustom] = useState("");
  const options = [
    { value: "", label: models.isPending && ready ? "Loading models..." : "Select a model" },
    ...(current && !models.data?.models.includes(current) ? [{ value: current, label: current }] : []),
    ...(models.data?.models ?? []).map((m) => ({ value: m, label: m })),
  ];

  return (
    <div>
      <div className="mb-1 flex items-center justify-between">
        <label htmlFor="ai-model" className={fieldLabelText}>
          Model
        </label>
        {row && <ProvenanceBadge source={row.source} />}
      </div>
      <div className="flex items-center gap-2">
        <Select
          value={current}
          onChange={(next) => next !== "" && mutation.mutate({ ai_model: next })}
          options={options}
          ariaLabel="AI model"
          disabled={mutation.isPending}
        />
        <button
          type="button"
          onClick={() => void models.refetch()}
          disabled={!ready || models.isFetching}
          className={SECONDARY_BUTTON_CLASS}
        >
          Refresh models
        </button>
      </div>
      {models.isError && (
        <p role="alert" className={errorText}>
          {models.error instanceof ApiError ? models.error.message : "Could not list models."}
        </p>
      )}
      <div className="mt-2 flex items-center gap-2">
        <TextInput id="ai-model" value={custom} onChange={setCustom} placeholder="or type a custom model name" maxLength={200} />
        <button
          type="button"
          onClick={() => mutation.mutate({ ai_model: custom.trim() }, { onSuccess: () => setCustom("") })}
          disabled={custom.trim() === "" || mutation.isPending}
          className={primaryButtonClass}
        >
          Use
        </button>
      </div>
      <SettingErrorText mutation={mutation} />
    </div>
  );
}

function AiPromptField({ rows }: { rows: SettingRow[] }) {
  const row = findRow(rows, "ai_prompt");
  const saved = typeof row?.value === "string" ? row.value : null;
  const defaultPrompt = useDefaultAiPrompt();
  const mutation = useUpdateSettings();
  const baseline = saved ?? defaultPrompt.data?.prompt ?? "";
  const [text, setText] = useState<string | null>(null);
  const shown = text ?? baseline;

  return (
    <div>
      <div className="mb-1 flex items-center justify-between">
        <label htmlFor="ai-prompt" className={fieldLabelText}>
          AI prompt
        </label>
        {row && <ProvenanceBadge source={row.source} />}
      </div>
      <Textarea id="ai-prompt" value={shown} onChange={setText} rows={7} maxLength={4000} ariaLabel="AI prompt" />
      <p className={helpText}>Your tag list and the item&apos;s current values are added automatically.</p>
      <div className="mt-2 flex items-center gap-2">
        <button
          type="button"
          onClick={() => mutation.mutate({ ai_prompt: shown.trim() }, { onSuccess: () => setText(null) })}
          disabled={mutation.isPending || shown.trim() === "" || shown === baseline}
          className={primaryButtonClass}
        >
          Save
        </button>
        <button
          type="button"
          onClick={() => mutation.mutate({ ai_prompt: null }, { onSuccess: () => setText(null) })}
          disabled={mutation.isPending || saved === null}
          className={SECONDARY_BUTTON_CLASS}
        >
          Reset to default
        </button>
      </div>
      <SettingErrorText mutation={mutation} />
    </div>
  );
}

function AiSection({ rows }: { rows: SettingRow[] }) {
  const providerRow = findRow(rows, "ai_provider");
  const provider = typeof providerRow?.value === "string" ? providerRow.value : "";
  const mutation = useUpdateSettings();
  const test = useAiTest();
  const def = AI_PROVIDERS.find((p) => p.value === provider);
  const configured = def
    ? def.keyField
      ? findRow(rows, def.keyField)?.set === true
      : provider === "ollama" || typeof findRow(rows, "openai_compat_base_url")?.value === "string"
    : false;

  return (
    <section className={panel}>
      <h2 className={panelHeading}>AI</h2>
      <div className="flex flex-col gap-4">
        <SwitchSettingRow
          label="AI-assisted item details"
          fieldKey="ai_enabled"
          rows={rows}
          help="Send photos from Capture to the model you choose; you review the suggestion before anything is saved."
        />
        <div>
          <div className="mb-1 flex items-center justify-between">
            <label htmlFor="ai-provider" className={fieldLabelText}>
              Provider
            </label>
            {providerRow && <ProvenanceBadge source={providerRow.source} />}
          </div>
          <Select
            value={provider}
            onChange={(next) => next !== "" && mutation.mutate({ ai_provider: next })}
            options={[{ value: "", label: "Select a provider" }, ...AI_PROVIDERS.map((p) => ({ value: p.value, label: p.label }))]}
            ariaLabel="AI provider"
            disabled={mutation.isPending}
          />
          <SettingErrorText mutation={mutation} />
        </div>
        {def?.keyField && (
          <SecretKeyField
            rows={rows}
            fieldKey={def.keyField}
            inputId={`ai-key-${provider}`}
            label={`${def.label} API key`}
            placeholder="paste key"
          />
        )}
        {provider === "ollama" && (
          <AiUrlField rows={rows} fieldKey="ollama_url" inputId="ollama-url" label="Ollama URL" placeholder="http://localhost:11434" />
        )}
        {provider === "openai_compat" && (
          <>
            <AiUrlField
              rows={rows}
              fieldKey="openai_compat_base_url"
              inputId="openai-compat-url"
              label="Server base URL"
              placeholder="http://localhost:1234/v1"
            />
            <SecretKeyField
              rows={rows}
              fieldKey="openai_compat_api_key"
              inputId="ai-key-openai-compat"
              label="API key (optional)"
              placeholder="only if the server needs one"
            />
          </>
        )}
        {def && <AiModelField rows={rows} provider={provider} ready={configured} />}
        <AiPromptField rows={rows} />
        {def && (
          <div>
            <button type="button" onClick={() => test.mutate()} disabled={!configured || test.isPending} className={SECONDARY_BUTTON_CLASS}>
              Test connection
            </button>
            {test.isSuccess && (
              <p role="status" className={helpText}>
                {test.data.message}
              </p>
            )}
            {test.isError && (
              <p role="alert" className={errorText}>
                {test.error instanceof ApiError ? test.error.message : "Test failed."}
              </p>
            )}
          </div>
        )}
      </div>
    </section>
  );
}

// --- ELS section: els_enabled (Switch, task 4.5 Track A -- moved here from
// the read-only Runtime section now that it's DB-editable) + els_tape_mm
// (buffered number + Save + Reset to default) ---

function ElsTapeMmField({ rows }: { rows: SettingRow[] }) {
  const row = findRow(rows, "els_tape_mm");
  const serverValue = typeof row?.value === "number" ? row.value : null;
  const mutation = useUpdateSettings();
  const [value, setValue] = useState<number | undefined>(serverValue ?? undefined);

  useEffect(() => {
    setValue(serverValue ?? undefined);
  }, [serverValue]);

  const outOfRange = value === undefined || value < ELS_TAPE_MM_MIN || value > ELS_TAPE_MM_MAX;

  function handleSave() {
    if (outOfRange || value === undefined) return;
    mutation.mutate({ els_tape_mm: value });
  }

  return (
    <div>
      <div className="mb-1 flex items-center justify-between">
        <span className="flex items-center text-deck-200">
          ELS tape width (mm)
          {row && <ProvenanceBadge source={row.source} />}
        </span>
        {row?.source === "db" && (
          <ResetButton onClick={() => mutation.mutate({ els_tape_mm: null })} disabled={mutation.isPending} />
        )}
      </div>
      <div className="flex items-center gap-2">
        <NumberInput
          value={value}
          onChange={setValue}
          min={ELS_TAPE_MM_MIN}
          max={ELS_TAPE_MM_MAX}
          ariaLabel="ELS tape width (mm)"
        />
        <button type="button" onClick={handleSave} disabled={outOfRange || mutation.isPending} className={primaryButtonClass}>
          Save
        </button>
      </div>
      {outOfRange && (
        <p role="alert" className={errorText}>
          must be between {ELS_TAPE_MM_MIN} and {ELS_TAPE_MM_MAX}
        </p>
      )}
      <SettingErrorText mutation={mutation} />
    </div>
  );
}

function ElsSection({ rows }: { rows: SettingRow[] }) {
  const elsEnabled = findRow(rows, "els_enabled")?.value === true;
  return (
    <section className={panel}>
      <h2 className={panelHeading}>ELS</h2>
      <p className={helpText}>
        HomeBox&apos;s External Label Service: turning this on registers an{" "}
        <strong className="text-deck-200">unauthenticated</strong> endpoint that renders label PNGs on request --
        HomeBox&apos;s label-service caller sends no credentials at all, so this only belongs on a trusted network.
      </p>
      <div className="mt-3">
        <SwitchSettingRow label="ELS enabled" fieldKey="els_enabled" rows={rows} />
      </div>
      <p className={helpText}>
        The tape width HomeBox&apos;s External Label Service renders labels at. Only takes effect while ELS is
        enabled -- currently <span className="font-mono text-deck-200">{elsEnabled ? "enabled" : "disabled"}</span>.
      </p>
      <div className="mt-3">
        <ElsTapeMmField rows={rows} />
      </div>
    </section>
  );
}

// --- Auth section ----------------------------------------------------------

const SESSION_MAX_AGE_MIN = 300;
const SESSION_MAX_AGE_MAX = 2592000;

function strValue(row: SettingRow | undefined): string {
  return typeof row?.value === "string" ? row.value : "";
}

function AuthSection({ rows }: { rows: SettingRow[] }) {
  const queryClient = useQueryClient();
  const [searchParams, setSearchParams] = useSearchParams();
  const [banner, setBanner] = useState<{ ok: boolean; text: string } | null>(null);

  // Return from the IdP test login: /settings?oidc_test=ok|error[&message=...]
  useEffect(() => {
    const result = searchParams.get("oidc_test");
    if (!result) return;
    if (result === "ok") {
      setBanner({ ok: true, text: "Test login succeeded. OIDC can now be enabled." });
      void queryClient.invalidateQueries({ queryKey: SETTINGS_QUERY_KEY });
    } else {
      setBanner({ ok: false, text: `Test login failed: ${searchParams.get("message") ?? "unknown error"}` });
    }
    const next = new URLSearchParams(searchParams);
    next.delete("oidc_test");
    next.delete("message");
    setSearchParams(next, { replace: true });
  }, [searchParams, setSearchParams, queryClient]);

  const modeRow = findRow(rows, "auth_mode");
  const mode = modeRow?.value === "oidc" ? "oidc" : "none";
  const verified = findRow(rows, "oidc_verified")?.value === true;
  const redirectUri = strValue(findRow(rows, "oidc_redirect_uri"));
  const secretRow = findRow(rows, "oidc_client_secret");
  const secretSet = secretRow?.set === true;

  const modeMutation = useUpdateSettings();
  const fieldsMutation = useUpdateSettings();
  const secretMutation = useUpdateSettings();
  const ageMutation = useUpdateSettings();

  const serverIssuer = strValue(findRow(rows, "oidc_issuer"));
  const serverClientId = strValue(findRow(rows, "oidc_client_id"));
  const serverScopes = strValue(findRow(rows, "oidc_scopes"));
  const serverAge = findRow(rows, "session_max_age_s")?.value;
  const [issuer, setIssuer] = useState(serverIssuer);
  const [clientId, setClientId] = useState(serverClientId);
  const [scopes, setScopes] = useState(serverScopes);
  const [secret, setSecret] = useState("");
  const [age, setAge] = useState<number | undefined>(typeof serverAge === "number" ? serverAge : undefined);
  const [copied, setCopied] = useState(false);
  const [confirmRotate, setConfirmRotate] = useState(false);

  useEffect(() => setIssuer(serverIssuer), [serverIssuer]);
  useEffect(() => setClientId(serverClientId), [serverClientId]);
  useEffect(() => setScopes(serverScopes), [serverScopes]);
  useEffect(() => setAge(typeof serverAge === "number" ? serverAge : undefined), [serverAge]);

  const testMutation = useMutation({
    mutationFn: () => {
      const trimmedSecret = secret.trim();
      return oidcTest({
        oidc_issuer: issuer.trim(),
        oidc_client_id: clientId.trim(),
        oidc_scopes: scopes.trim() || null,
        ...(trimmedSecret ? { oidc_client_secret: trimmedSecret } : {}),
      });
    },
    onSuccess: (data) => window.location.assign(data.authorize_url),
  });
  const rotateMutation = useMutation({
    mutationFn: rotateSessionSecret,
    onSuccess: () => {
      setConfirmRotate(false);
      window.location.reload();
    },
  });

  const oidcOn = mode === "oidc";
  const ageOutOfRange = age === undefined || age < SESSION_MAX_AGE_MIN || age > SESSION_MAX_AGE_MAX;
  const insecureHttp = window.location.protocol === "http:";
  const secureOn = findRow(rows, "session_cookie_secure")?.value === true;

  function saveFields() {
    fieldsMutation.mutate({
      oidc_issuer: issuer.trim() || null,
      oidc_client_id: clientId.trim() || null,
      oidc_scopes: scopes.trim() || null,
    });
  }

  function copyRedirect() {
    void navigator.clipboard?.writeText(redirectUri).then(() => setCopied(true));
  }

  return (
    <section className={panel}>
      <h2 className={panelHeading}>Authentication</h2>
      {banner && (
        <p role="status" className={banner.ok ? "mb-3 text-[13px] text-sage-400" : `mb-3 ${errorText}`}>
          {banner.text}
        </p>
      )}
      <div className="flex flex-col gap-4">
        <div>
          <div className="flex items-center justify-between gap-3">
            <span className="flex items-center text-[13px] text-deck-200">
              Mode
              {modeRow && <ProvenanceBadge source={modeRow.source} />}
            </span>
            <Select
              value={mode}
              onChange={(next) => modeMutation.mutate({ auth_mode: next })}
              options={[
                { value: "none", label: "None (open access)" },
                { value: "oidc", label: "OIDC", disabled: !verified && !oidcOn },
              ]}
              ariaLabel="Auth mode"
              disabled={modeMutation.isPending}
            />
          </div>
          {!verified && !oidcOn && (
            <p className={helpText}>
              OIDC stays disabled until a test login succeeds with the settings below (use Test login).
            </p>
          )}
          {oidcOn && (
            <p className={helpText}>
              OIDC fields are locked while OIDC is on. Switch the mode to None first to edit them; editing clears the
              verified state and you must test login again.
            </p>
          )}
          <SettingErrorText mutation={modeMutation} />
        </div>

        <div>
          <label htmlFor="oidc-issuer" className={`${fieldLabelText} mb-1 block`}>
            Issuer URL
          </label>
          <TextInput id="oidc-issuer" value={issuer} onChange={setIssuer} placeholder="https://idp.example.com" maxLength={255} />
        </div>
        <div>
          <label htmlFor="oidc-client-id" className={`${fieldLabelText} mb-1 block`}>
            Client ID
          </label>
          <TextInput id="oidc-client-id" value={clientId} onChange={setClientId} maxLength={255} />
        </div>
        <div>
          <label htmlFor="oidc-scopes" className={`${fieldLabelText} mb-1 block`}>
            Scopes
          </label>
          <TextInput id="oidc-scopes" value={scopes} onChange={setScopes} placeholder="openid profile email" maxLength={255} />
        </div>
        <div className="flex gap-3">
          <button type="button" onClick={saveFields} disabled={fieldsMutation.isPending} className={primaryButtonClass}>
            Save OIDC settings
          </button>
        </div>
        <SettingErrorText mutation={fieldsMutation} />

        <div>
          <label htmlFor="oidc-client-secret" className={`${fieldLabelText} mb-1 block`}>
            Client secret
          </label>
          <p className={helpText}>
            <strong className="text-deck-200">{secretSet ? "Secret set." : "Not set."}</strong> Never shown once saved --
            type a new secret to replace it.
          </p>
          <div className="mt-2 flex items-center gap-2">
            <TextInput
              id="oidc-client-secret"
              value={secret}
              onChange={setSecret}
              type="password"
              autoComplete="off"
              placeholder={secretSet ? "enter a new secret to replace it" : ""}
              maxLength={500}
            />
            <button
              type="button"
              onClick={() => secretMutation.mutate({ oidc_client_secret: secret.trim() }, { onSuccess: () => setSecret("") })}
              disabled={secret.trim() === "" || secretMutation.isPending}
              className={primaryButtonClass}
            >
              {secretSet ? "Replace" : "Save"}
            </button>
            {secretSet && (
              <button
                type="button"
                onClick={() => {
                  setSecret("");
                  secretMutation.mutate({ oidc_client_secret: null });
                }}
                disabled={secretMutation.isPending}
                className={SECONDARY_BUTTON_CLASS}
              >
                Clear
              </button>
            )}
          </div>
          <SettingErrorText mutation={secretMutation} />
        </div>

        <div>
          <span className={`${fieldLabelText} mb-1 block`}>Redirect URI</span>
          <p className={helpText}>Register this exact URI with your identity provider.</p>
          <div className="mt-1 flex items-center gap-2">
            <code className="break-all font-mono text-[12px] text-deck-200">{redirectUri || "unknown"}</code>
            <button type="button" onClick={copyRedirect} disabled={!redirectUri} className={SECONDARY_BUTTON_CLASS}>
              {copied ? "Copied" : "Copy"}
            </button>
          </div>
        </div>

        <div>
          <div className="flex items-center gap-3">
            <button
              type="button"
              onClick={() => testMutation.mutate()}
              disabled={testMutation.isPending || issuer.trim() === "" || clientId.trim() === ""}
              className={SECONDARY_BUTTON_CLASS}
            >
              Test login
            </button>
            <span className="text-[12px] text-deck-400">
              {verified ? "Verified." : "Not verified."} Saves nothing; signs in once at your IdP to confirm the settings.
            </span>
          </div>
          {testMutation.isError && (
            <p role="alert" className={errorText}>
              {testMutation.error instanceof ApiError ? testMutation.error.message : "Could not start the test login."}
            </p>
          )}
        </div>

        <div>
          <label htmlFor="session-max-age" className={`${fieldLabelText} mb-1 block`}>
            Session max age (seconds)
          </label>
          <div className="flex items-center gap-2">
            <NumberInput
              id="session-max-age"
              value={age}
              onChange={setAge}
              min={SESSION_MAX_AGE_MIN}
              max={SESSION_MAX_AGE_MAX}
              ariaLabel="Session max age (seconds)"
            />
            <button
              type="button"
              onClick={() => age !== undefined && ageMutation.mutate({ session_max_age_s: age })}
              disabled={ageOutOfRange || ageMutation.isPending}
              className={primaryButtonClass}
            >
              Save
            </button>
          </div>
          {ageOutOfRange && (
            <p role="alert" className={errorText}>
              must be between {SESSION_MAX_AGE_MIN} and {SESSION_MAX_AGE_MAX}
            </p>
          )}
          <SettingErrorText mutation={ageMutation} />
        </div>

        <SwitchSettingRow
          label="Secure session cookie"
          fieldKey="session_cookie_secure"
          rows={rows}
          help="Marks the session cookie HTTPS-only. Turn on when served over HTTPS."
        />
        {insecureHttp && secureOn && (
          <p role="alert" className={errorText}>
            You are on plain http: a secure cookie will not be sent back by the browser, so sign-in will fail. Use HTTPS
            or turn this off.
          </p>
        )}

        <div>
          {confirmRotate ? (
            <div className="flex flex-wrap items-center gap-3" role="group" aria-label="Confirm rotate session secret">
              <span className="text-[13px] text-deck-200">Sign out every session{oidcOn ? ", including yours" : ""}?</span>
              <button
                type="button"
                onClick={() => rotateMutation.mutate()}
                disabled={rotateMutation.isPending}
                className={primaryButtonClass}
              >
                Confirm rotate
              </button>
              <button type="button" onClick={() => setConfirmRotate(false)} className={SECONDARY_BUTTON_CLASS}>
                Cancel
              </button>
            </div>
          ) : (
            <button type="button" onClick={() => setConfirmRotate(true)} className={SECONDARY_BUTTON_CLASS}>
              Rotate session secret
            </button>
          )}
          {rotateMutation.isError && (
            <p role="alert" className={errorText}>
              {rotateMutation.error instanceof ApiError ? rotateMutation.error.message : "Could not rotate the secret."}
            </p>
          )}
        </div>
      </div>
    </section>
  );
}

// --- Runtime section: CORS origins editor + read-only paths ----------------

function ReadOnlyRow({ label, row }: { label: string; row: SettingRow | undefined }) {
  if (!row || row.value === null || row.value === undefined) return null;
  return (
    <div className="flex items-center justify-between gap-3 border-b border-deck-800 py-1.5 text-[13px] last:border-b-0">
      <span className="text-deck-400">{label}</span>
      <span className="font-mono text-deck-200">{String(row.value)}</span>
    </div>
  );
}

function CorsOriginsField({ rows }: { rows: SettingRow[] }) {
  const row = findRow(rows, "cors_origins");
  const server = Array.isArray(row?.value) ? row.value : [];
  const serverKey = server.join("\n");
  const [text, setText] = useState(serverKey);
  const mutation = useUpdateSettings();

  useEffect(() => setText(serverKey), [serverKey]);

  const origins = text
    .split("\n")
    .map((o) => o.trim())
    .filter(Boolean);

  return (
    <div>
      <div className="mb-1 flex items-center justify-between">
        <label htmlFor="cors-origins" className={fieldLabelText}>
          CORS origins
        </label>
        {row?.source === "db" && (
          <ResetButton onClick={() => mutation.mutate({ cors_origins: null })} disabled={mutation.isPending} />
        )}
      </div>
      <p className={helpText}>One origin per line (scheme://host[:port], no path, no *). Takes effect without a restart.</p>
      <Textarea id="cors-origins" value={text} onChange={setText} rows={3} ariaLabel="CORS origins" />
      <div className="mt-2">
        <button
          type="button"
          onClick={() => mutation.mutate({ cors_origins: origins })}
          disabled={mutation.isPending}
          className={primaryButtonClass}
        >
          Save
        </button>
      </div>
      <SettingErrorText mutation={mutation} />
    </div>
  );
}

function RuntimeSection({ rows }: { rows: SettingRow[] }) {
  return (
    <section className={panel}>
      <h2 className={panelHeading}>Runtime</h2>
      <div className="flex flex-col gap-4">
        <CorsOriginsField rows={rows} />
        <div>
          <ReadOnlyRow label="Data directory" row={findRow(rows, "data_dir")} />
          <ReadOnlyRow label="Static directory" row={findRow(rows, "static_dir")} />
        </div>
      </div>
    </section>
  );
}

/** The Settings page (task 4.5 rework): Appearance (device-local theme,
 * unchanged from before this task) plus a DB-backed overlay over this
 * app's runtime config -- Printer/HomeBox/ELS are genuinely editable, no
 * restart required, each row showing WHERE its current value comes from
 * (db/default) and a way back to the default when overridden. */
export function Settings() {
  const settingsQuery = useSettingsQuery();
  const rows = settingsQuery.data?.settings ?? [];

  return (
    <div className="mx-auto flex max-w-3xl flex-col gap-6">
      <h1 className={typeHeading}>Settings</h1>

      <section className={panel}>
        <h2 className={panelHeading}>Appearance</h2>
        <div className="flex flex-col gap-2">
          <ThemeToggle />
          <p className={helpText}>
            "System" follows this device's own light/dark setting. Stored on this device only -- it isn't a server setting,
            so it doesn't apply to other browsers or devices.
          </p>
        </div>
      </section>

      {settingsQuery.isPending ? (
        <section className={panel}>
          <Pending />
        </section>
      ) : settingsQuery.isError || !settingsQuery.data ? (
        <section className={panel}>
          <p role="alert" className={errorText}>
            Could not load settings.
          </p>
        </section>
      ) : (
        <>
          <PrinterSection rows={rows} />
          <HomeboxSection rows={rows} />
          <AiSection rows={rows} />
          <ElsSection rows={rows} />
          <AuthSection rows={rows} />
          <ApiKeysSection />
          <RuntimeSection rows={rows} />
        </>
      )}
    </div>
  );
}
