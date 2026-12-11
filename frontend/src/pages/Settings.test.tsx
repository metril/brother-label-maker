import { describe, expect, it, vi } from "vitest";
import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { http, HttpResponse } from "msw";
import { Settings } from "./Settings";
import { renderWithProviders } from "../test/utils";
import { server } from "../test/msw/server";
import { defaultSettingsBody } from "../test/msw/handlers";

function section(heading: string): HTMLElement {
  const el = screen.getByRole("heading", { name: heading }).closest("section");
  if (!el) throw new Error(`no <section> ancestor for heading "${heading}"`);
  return el as HTMLElement;
}

/** Every section past Appearance is gated behind ONE GET /api/v1/settings
 * query at the top of the page (see pages/Settings.tsx) -- none of their
 * headings exist in the DOM until that resolves, so locating one needs an
 * async find, not the synchronous `section()` above (which Appearance
 * itself, rendered unconditionally, doesn't need). */
async function findSection(heading: string): Promise<HTMLElement> {
  const heading_el = await screen.findByRole("heading", { name: heading });
  const el = heading_el.closest("section");
  if (!el) throw new Error(`no <section> ancestor for heading "${heading}"`);
  return el as HTMLElement;
}

/** Scopes to a field's own wrapping element (its labeled control's nearest
 * ancestor <div>) -- several fields on this page have their own visually
 * identical "Save"/"Clear" buttons, so a bare `screen.getByRole("button",
 * {name: "Save"})` would be ambiguous; this narrows to just the one field
 * under test. */
function fieldContainer(labelText: string): HTMLElement {
  const control = screen.getByLabelText(labelText);
  const el = control.closest("div");
  if (!el) throw new Error(`no wrapping <div> for "${labelText}"`);
  return el as HTMLElement;
}

/** A GET /api/v1/settings override with one row patched -- the rest of
 * defaultSettingsBody's rows pass through unchanged. */
function settingsWith(overrides: Record<string, Partial<(typeof defaultSettingsBody)["settings"][number]>>) {
  return {
    settings: defaultSettingsBody.settings.map((row) => (row.key in overrides ? { ...row, ...overrides[row.key] } : row)),
  };
}

describe("Settings page", () => {
  // -- Appearance (unchanged since before this task) -----------------------

  it("shows an Appearance section with the theme toggle, Dark selected by default", async () => {
    renderWithProviders(<Settings />, { route: "/settings" });

    const appearance = section("Appearance");
    const group = within(appearance).getByRole("radiogroup", { name: "Theme" });
    expect(within(group).getByRole("radio", { name: "Dark" })).toHaveAttribute("aria-checked", "true");
    expect(within(group).getByRole("radio", { name: "Light" })).toBeInTheDocument();
    expect(within(group).getByRole("radio", { name: "System" })).toBeInTheDocument();
  });

  it("switching to Light in the Appearance section updates <html data-theme> immediately", async () => {
    const user = userEvent.setup();
    renderWithProviders(<Settings />, { route: "/settings" });

    const appearance = section("Appearance");
    await user.click(within(appearance).getByRole("radio", { name: "Light" }));

    expect(document.documentElement.dataset.theme).toBe("light");
  });

  // -- Printer section ------------------------------------------------------

  describe("Printer section", () => {
    it("shows current values and provenance badges from GET /api/v1/settings", async () => {
      server.use(
        http.get("/api/v1/settings", () =>
          HttpResponse.json(settingsWith({ printer_bit_order: { value: "lsb_first", source: "db" } })),
        ),
      );
      renderWithProviders(<Settings />, { route: "/settings" });

      const printer = await findSection("Printer");
      expect(await within(printer).findByLabelText("Printer mode")).toHaveValue("mock");
      expect(within(printer).getByLabelText("Init strategy")).toHaveValue("classic");
      expect(within(printer).getByLabelText("Bit order")).toHaveValue("lsb_first");
      expect(within(printer).getByRole("switch", { name: "Flip pins" })).toHaveAttribute("aria-checked", "true");
      // "db" provenance shows a Reset to default affordance; the other rows,
      // still at their default provenance, do not.
      expect(within(printer).getByRole("button", { name: "Reset to default" })).toBeInTheDocument();
    });

    it("choosing Remote shows the bridge fields and saves mode, address and cert in one PUT", async () => {
      const user = userEvent.setup();
      let capturedBody: unknown;
      server.use(
        http.put("/api/v1/settings", async ({ request }) => {
          capturedBody = await request.json();
          return HttpResponse.json(defaultSettingsBody);
        }),
      );
      renderWithProviders(<Settings />, { route: "/settings" });

      const printer = await findSection("Printer");
      await user.selectOptions(await within(printer).findByLabelText("Printer mode"), "remote");

      // No PUT yet: the backend refuses remote mode without address + cert.
      expect(capturedBody).toBeUndefined();
      expect(await within(printer).findByLabelText("App certificate")).toHaveTextContent("APPCERT");
      expect(within(printer).getByText("ab12cd34")).toBeInTheDocument();
      const save = within(printer).getByRole("button", { name: "Save remote printer" });
      expect(save).toBeDisabled();

      await user.type(within(printer).getByLabelText("Bridge address"), "pi.local");
      await user.click(within(printer).getByLabelText("Bridge certificate"));
      await user.paste("-----BEGIN CERTIFICATE-----\nBRIDGE\n-----END CERTIFICATE-----");
      await user.click(save);

      await waitFor(() =>
        expect(capturedBody).toEqual({
          printer_mode: "remote",
          printer_bridge_address: "pi.local",
          printer_bridge_cert: "-----BEGIN CERTIFICATE-----\nBRIDGE\n-----END CERTIFICATE-----",
        }),
      );
    });

    it("shows a backend validation error for the remote config", async () => {
      const user = userEvent.setup();
      server.use(
        http.put("/api/v1/settings", () =>
          HttpResponse.json({ error: { code: "error", message: "printer_bridge_cert: not a valid PEM X.509 certificate" } }, { status: 422 }),
        ),
      );
      renderWithProviders(<Settings />, { route: "/settings" });

      const printer = await findSection("Printer");
      await user.selectOptions(await within(printer).findByLabelText("Printer mode"), "remote");
      await user.type(within(printer).getByLabelText("Bridge address"), "pi.local");
      await user.click(within(printer).getByLabelText("Bridge certificate"));
      await user.paste("junk");
      await user.click(within(printer).getByRole("button", { name: "Save remote printer" }));

      expect(await within(printer).findByRole("alert")).toHaveTextContent("not a valid PEM");
    });

    it("changing a Select immediately PUTs the new value", async () => {
      const user = userEvent.setup();
      let capturedBody: unknown;
      server.use(
        http.put("/api/v1/settings", async ({ request }) => {
          capturedBody = await request.json();
          return HttpResponse.json(defaultSettingsBody);
        }),
      );
      renderWithProviders(<Settings />, { route: "/settings" });

      const printer = await findSection("Printer");
      const select = await within(printer).findByLabelText("Bit order");
      await user.selectOptions(select, "lsb_first");

      await waitFor(() => expect(capturedBody).toEqual({ printer_bit_order: "lsb_first" }));
    });

    it("toggling the Flip pins switch immediately PUTs the new value", async () => {
      const user = userEvent.setup();
      let capturedBody: unknown;
      server.use(
        http.put("/api/v1/settings", async ({ request }) => {
          capturedBody = await request.json();
          return HttpResponse.json(defaultSettingsBody);
        }),
      );
      renderWithProviders(<Settings />, { route: "/settings" });

      const printer = await findSection("Printer");
      await user.click(await within(printer).findByRole("switch", { name: "Flip pins" }));

      await waitFor(() => expect(capturedBody).toEqual({ printer_flip_pins: false }));
    });

    it("the HomeBox writes switch shows its helper text and PUTs homebox_writes_enabled", async () => {
      const user = userEvent.setup();
      let capturedBody: unknown;
      server.use(
        http.put("/api/v1/settings", async ({ request }) => {
          capturedBody = await request.json();
          return HttpResponse.json(defaultSettingsBody);
        }),
      );
      renderWithProviders(<Settings />, { route: "/settings" });

      const homebox = await findSection("HomeBox");
      const toggle = await within(homebox).findByRole("switch", { name: "Allow writes to HomeBox" });
      expect(toggle).toHaveAttribute("aria-checked", "false");
      expect(
        within(homebox).getByText(
          "Lets this app create items and upload photos in HomeBox. Your HomeBox API key needs write access.",
        ),
      ).toBeInTheDocument();
      await user.click(toggle);

      await waitFor(() => expect(capturedBody).toEqual({ homebox_writes_enabled: true }));
    });

    it("clicking Reset to default PUTs null for that field", async () => {
      const user = userEvent.setup();
      server.use(
        http.get("/api/v1/settings", () =>
          HttpResponse.json(settingsWith({ printer_bit_order: { value: "lsb_first", source: "db" } })),
        ),
      );
      let capturedBody: unknown;
      server.use(
        http.put("/api/v1/settings", async ({ request }) => {
          capturedBody = await request.json();
          return HttpResponse.json(defaultSettingsBody);
        }),
      );
      renderWithProviders(<Settings />, { route: "/settings" });

      const printer = await findSection("Printer");
      await within(printer).findByLabelText("Bit order");
      await user.click(within(printer).getByRole("button", { name: "Reset to default" }));

      await waitFor(() => expect(capturedBody).toEqual({ printer_bit_order: null }));
    });
  });

  // -- Keep-awake poller (commit 6) ------------------------------------------

  describe("Keep-awake fields", () => {
    it("shows the current switch state, interval, and provenance", async () => {
      server.use(
        http.get("/api/v1/settings", () =>
          HttpResponse.json(
            settingsWith({
              keep_printer_awake: { value: true, source: "db" },
              keep_awake_interval_min: { value: 10, source: "db" },
            }),
          ),
        ),
      );
      renderWithProviders(<Settings />, { route: "/settings" });

      const printer = await findSection("Printer");
      expect(await within(printer).findByRole("switch", { name: "Keep printer awake" })).toHaveAttribute(
        "aria-checked",
        "true",
      );
      expect(within(printer).getByLabelText("Keep-awake interval (minutes)")).toHaveValue(10);
      expect(within(printer).getByText(/Sends a status request every N minutes/)).toBeInTheDocument();
    });

    it("toggling Keep printer awake immediately PUTs the new value", async () => {
      const user = userEvent.setup();
      let capturedBody: unknown;
      server.use(
        http.put("/api/v1/settings", async ({ request }) => {
          capturedBody = await request.json();
          return HttpResponse.json(defaultSettingsBody);
        }),
      );
      renderWithProviders(<Settings />, { route: "/settings" });

      const printer = await findSection("Printer");
      await user.click(await within(printer).findByRole("switch", { name: "Keep printer awake" }));

      await waitFor(() => expect(capturedBody).toEqual({ keep_printer_awake: true }));
    });

    it("resetting the keep-awake switch to default (no env tier) PUTs null", async () => {
      const user = userEvent.setup();
      server.use(
        http.get("/api/v1/settings", () =>
          HttpResponse.json(settingsWith({ keep_printer_awake: { value: true, source: "db" } })),
        ),
      );
      let capturedBody: unknown;
      server.use(
        http.put("/api/v1/settings", async ({ request }) => {
          capturedBody = await request.json();
          return HttpResponse.json(defaultSettingsBody);
        }),
      );
      renderWithProviders(<Settings />, { route: "/settings" });

      const printer = await findSection("Printer");
      await within(printer).findByRole("switch", { name: "Keep printer awake" });
      await user.click(within(printer).getByRole("button", { name: "Reset to default" }));

      await waitFor(() => expect(capturedBody).toEqual({ keep_printer_awake: null }));
    });

    it("disables Save and shows an inline error for an out-of-range interval", async () => {
      const user = userEvent.setup();
      renderWithProviders(<Settings />, { route: "/settings" });

      const printer = await findSection("Printer");
      const input = await within(printer).findByLabelText("Keep-awake interval (minutes)");
      await user.clear(input);
      await user.type(input, "100");

      expect(within(printer).getByRole("alert")).toHaveTextContent("must be between 1 and 60");
      expect(within(printer).getByRole("button", { name: "Save" })).toBeDisabled();
    });

    it("saves a valid keep-awake interval", async () => {
      const user = userEvent.setup();
      let capturedBody: unknown;
      server.use(
        http.put("/api/v1/settings", async ({ request }) => {
          capturedBody = await request.json();
          return HttpResponse.json(defaultSettingsBody);
        }),
      );
      renderWithProviders(<Settings />, { route: "/settings" });

      const printer = await findSection("Printer");
      const input = await within(printer).findByLabelText("Keep-awake interval (minutes)");
      await user.clear(input);
      await user.type(input, "15");
      await user.click(within(printer).getByRole("button", { name: "Save" }));

      await waitFor(() => expect(capturedBody).toEqual({ keep_awake_interval_min: 15 }));
    });
  });

  // -- HomeBox section -------------------------------------------------------

  describe("HomeBox section", () => {
    it("saves an edited HomeBox URL", async () => {
      const user = userEvent.setup();
      let capturedBody: unknown;
      server.use(
        http.put("/api/v1/settings", async ({ request }) => {
          capturedBody = await request.json();
          return HttpResponse.json(defaultSettingsBody);
        }),
      );
      renderWithProviders(<Settings />, { route: "/settings" });

      const input = await screen.findByLabelText("HomeBox URL");
      await user.type(input, "https://hb.example.com");
      await user.click(within(fieldContainer("HomeBox URL")).getByRole("button", { name: "Save" }));

      await waitFor(() => expect(capturedBody).toEqual({ homebox_url: "https://hb.example.com" }));
    });

    it("disables Save for a bad URL scheme and shows an inline error", async () => {
      const user = userEvent.setup();
      renderWithProviders(<Settings />, { route: "/settings" });

      const input = await screen.findByLabelText("HomeBox URL");
      await user.clear(input);
      await user.type(input, "ftp://x");

      const container = fieldContainer("HomeBox URL");
      expect(within(container).getByRole("alert")).toHaveTextContent("http(s)");
      expect(within(container).getByRole("button", { name: "Save" })).toBeDisabled();
    });

    it("Clear on the HomeBox URL field PUTs null", async () => {
      const user = userEvent.setup();
      let capturedBody: unknown;
      server.use(
        http.put("/api/v1/settings", async ({ request }) => {
          capturedBody = await request.json();
          return HttpResponse.json(defaultSettingsBody);
        }),
      );
      renderWithProviders(<Settings />, { route: "/settings" });

      await screen.findByLabelText("HomeBox URL");
      await user.click(within(fieldContainer("HomeBox URL")).getByRole("button", { name: "Clear" }));

      await waitFor(() => expect(capturedBody).toEqual({ homebox_url: null }));
    });

    it("shows Not set and no Clear button when the API key is unset, and never pre-fills the input", async () => {
      renderWithProviders(<Settings />, { route: "/settings" });

      const input = await screen.findByLabelText("HomeBox API key");
      expect(input).toHaveValue("");
      const container = fieldContainer("HomeBox API key");
      expect(within(container).queryByRole("button", { name: "Clear" })).not.toBeInTheDocument();
      expect(within(container.parentElement as HTMLElement).getByText("Not set.")).toBeInTheDocument();
    });

    it("shows Key set and a Clear button when the API key is set, still starting blank", async () => {
      server.use(
        http.get("/api/v1/settings", () => HttpResponse.json(settingsWith({ homebox_api_key: { set: true, source: "db" } }))),
      );
      renderWithProviders(<Settings />, { route: "/settings" });

      const input = await screen.findByLabelText("HomeBox API key");
      expect(input).toHaveValue("");
      expect(await screen.findByText("Key set.")).toBeInTheDocument();
      expect(within(fieldContainer("HomeBox API key")).getByRole("button", { name: "Clear" })).toBeInTheDocument();
    });

    it("saving a new API key sends it and clears the input afterward, never echoing it anywhere", async () => {
      const user = userEvent.setup();
      let capturedBody: unknown;
      server.use(
        http.put("/api/v1/settings", async ({ request }) => {
          capturedBody = await request.json();
          return HttpResponse.json(settingsWith({ homebox_api_key: { set: true, source: "db" } }));
        }),
      );
      renderWithProviders(<Settings />, { route: "/settings" });

      const input = await screen.findByLabelText("HomeBox API key");
      await user.type(input, "hb_super_secret_plant");
      await user.click(within(fieldContainer("HomeBox API key")).getByRole("button", { name: "Save" }));

      await waitFor(() => expect(capturedBody).toEqual({ homebox_api_key: "hb_super_secret_plant" }));
      await waitFor(() => expect(screen.getByLabelText("HomeBox API key")).toHaveValue(""));
      expect(document.body.textContent).not.toContain("hb_super_secret_plant");
    });

    // -- QR base URL (unchanged behavior from before this task) -------------

    it("shows the effective qr_base_url from GET /api/v1/homebox/settings", async () => {
      server.use(
        http.get("/api/v1/homebox/settings", () =>
          HttpResponse.json({ qr_base_url: null, effective_qr_base_url: "https://homebox.example.com" }),
        ),
      );

      renderWithProviders(<Settings />, { route: "/settings" });

      const qrSection = await findSection("QR base URL");
      expect(await within(qrSection).findByText("https://homebox.example.com")).toBeInTheDocument();
      expect(within(qrSection).getByLabelText("QR base URL")).toHaveValue("");
    });

    it("saves the entered value via PUT /api/v1/homebox/settings", async () => {
      const user = userEvent.setup();
      let capturedBody: unknown;
      server.use(
        http.put("/api/v1/homebox/settings", async ({ request }) => {
          capturedBody = await request.json();
          return HttpResponse.json({
            qr_base_url: "https://public.example.com",
            effective_qr_base_url: "https://public.example.com",
          });
        }),
      );

      renderWithProviders(<Settings />, { route: "/settings" });

      const qrSection = await findSection("QR base URL");
      const input = await within(qrSection).findByLabelText("QR base URL");
      await user.type(input, "https://public.example.com");
      await user.click(within(qrSection).getByRole("button", { name: "Save" }));

      await waitFor(() => expect(capturedBody).toEqual({ qr_base_url: "https://public.example.com" }));
      expect(await within(qrSection).findByRole("status")).toHaveTextContent("Saved.");
    });

    it("shows a 422 validation error readably", async () => {
      const user = userEvent.setup();
      server.use(
        http.put("/api/v1/homebox/settings", () =>
          HttpResponse.json(
            {
              error: {
                code: "validation_error",
                message: "request validation failed",
                details: [
                {
                  loc: ["body", "qr_base_url"],
                  msg: "Value error, qr_base_url must be an http(s) URL, e.g. https://homebox.example.com",
                  type: "value_error",
                },
                ],
              },
            },
            { status: 422 },
          ),
        ),
      );

      renderWithProviders(<Settings />, { route: "/settings" });

      const qrSection = await findSection("QR base URL");
      const input = await within(qrSection).findByLabelText("QR base URL");
      await user.type(input, "not-a-url");
      await user.click(within(qrSection).getByRole("button", { name: "Save" }));

      expect(await within(qrSection).findByRole("alert")).toHaveTextContent(
        "qr_base_url: qr_base_url must be an http(s) URL, e.g. https://homebox.example.com",
      );
    });
  });

  // -- ELS section -----------------------------------------------------------

  describe("ELS section", () => {
    it("shows the current tape width and whether ELS is enabled", async () => {
      server.use(
        http.get("/api/v1/settings", () =>
          HttpResponse.json(settingsWith({ els_enabled: { value: true, source: "db", editable: true } })),
        ),
      );
      renderWithProviders(<Settings />, { route: "/settings" });

      const els = await findSection("ELS");
      expect(await within(els).findByRole("switch", { name: "ELS enabled" })).toHaveAttribute("aria-checked", "true");
      expect(within(els).getByLabelText("ELS tape width (mm)")).toHaveValue(24);
      expect(within(els).getByText("enabled")).toBeInTheDocument();
    });

    it("toggling ELS enabled immediately PUTs the new value", async () => {
      const user = userEvent.setup();
      let capturedBody: unknown;
      server.use(
        http.put("/api/v1/settings", async ({ request }) => {
          capturedBody = await request.json();
          return HttpResponse.json(defaultSettingsBody);
        }),
      );
      renderWithProviders(<Settings />, { route: "/settings" });

      const els = await findSection("ELS");
      await user.click(await within(els).findByRole("switch", { name: "ELS enabled" }));

      await waitFor(() => expect(capturedBody).toEqual({ els_enabled: true }));
    });

    it("clicking Reset to default on ELS enabled PUTs null for that field", async () => {
      const user = userEvent.setup();
      server.use(
        http.get("/api/v1/settings", () =>
          HttpResponse.json(settingsWith({ els_enabled: { value: true, source: "db", editable: true } })),
        ),
      );
      let capturedBody: unknown;
      server.use(
        http.put("/api/v1/settings", async ({ request }) => {
          capturedBody = await request.json();
          return HttpResponse.json(defaultSettingsBody);
        }),
      );
      renderWithProviders(<Settings />, { route: "/settings" });

      const els = await findSection("ELS");
      await within(els).findByRole("switch", { name: "ELS enabled" });
      await user.click(within(els).getByRole("button", { name: "Reset to default" }));

      await waitFor(() => expect(capturedBody).toEqual({ els_enabled: null }));
    });

    it("disables Save and shows an inline error for an out-of-range tape width", async () => {
      const user = userEvent.setup();
      renderWithProviders(<Settings />, { route: "/settings" });

      const els = await findSection("ELS");
      const input = await within(els).findByLabelText("ELS tape width (mm)");
      await user.clear(input);
      await user.type(input, "100");

      expect(within(els).getByRole("alert")).toHaveTextContent("must be between 3.5 and 36");
      expect(within(els).getByRole("button", { name: "Save" })).toBeDisabled();
    });

    it("saves a valid tape width", async () => {
      const user = userEvent.setup();
      let capturedBody: unknown;
      server.use(
        http.put("/api/v1/settings", async ({ request }) => {
          capturedBody = await request.json();
          return HttpResponse.json(defaultSettingsBody);
        }),
      );
      renderWithProviders(<Settings />, { route: "/settings" });

      const els = await findSection("ELS");
      const input = await within(els).findByLabelText("ELS tape width (mm)");
      await user.clear(input);
      await user.type(input, "12");
      await user.click(within(els).getByRole("button", { name: "Save" }));

      await waitFor(() => expect(capturedBody).toEqual({ els_tape_mm: 12 }));
    });
  });

  // -- Authentication section -------------------------------------------------

  describe("Authentication section", () => {
    it("disables the OIDC mode option until a test login verified the settings", async () => {
      renderWithProviders(<Settings />, { route: "/settings" });
      const auth = await findSection("Authentication");
      const option = within(auth).getByRole("option", { name: "OIDC" });
      expect(option).toBeDisabled();
      expect(within(auth).getByText(/stays disabled until a test login succeeds/)).toBeInTheDocument();
    });

    it("enables the OIDC option once oidc_verified is true", async () => {
      server.use(http.get("/api/v1/settings", () => HttpResponse.json(settingsWith({ oidc_verified: { value: true } }))));
      renderWithProviders(<Settings />, { route: "/settings" });
      const auth = await findSection("Authentication");
      await waitFor(() => expect(within(auth).getByRole("option", { name: "OIDC" })).not.toBeDisabled());
    });

    it("never shows the client secret; Replace sends it and clears the input, Clear sends null", async () => {
      const user = userEvent.setup();
      server.use(
        http.get("/api/v1/settings", () =>
          HttpResponse.json(settingsWith({ oidc_client_secret: { set: true, source: "db" } as never })),
        ),
      );
      const bodies: unknown[] = [];
      server.use(
        http.put("/api/v1/settings", async ({ request }) => {
          bodies.push(await request.json());
          return HttpResponse.json(settingsWith({ oidc_client_secret: { set: true, source: "db" } as never }));
        }),
      );
      renderWithProviders(<Settings />, { route: "/settings" });
      const auth = await findSection("Authentication");
      const input = await within(auth).findByLabelText("Client secret");
      expect(input).toHaveValue("");
      expect(input).toHaveAttribute("type", "password");
      expect(within(auth).getByText("Secret set.")).toBeInTheDocument();

      await user.type(input, "s3cret");
      await user.click(within(auth).getByRole("button", { name: "Replace" }));
      await waitFor(() => expect(bodies[0]).toEqual({ oidc_client_secret: "s3cret" }));
      await waitFor(() => expect(input).toHaveValue(""));

      await user.click(within(auth).getByRole("button", { name: "Clear" }));
      await waitFor(() => expect(bodies[1]).toEqual({ oidc_client_secret: null }));
    });

    it("Test login posts the form values then redirects to authorize_url", async () => {
      const user = userEvent.setup();
      let posted: unknown;
      server.use(
        http.post("/api/v1/auth/oidc-test", async ({ request }) => {
          posted = await request.json();
          return HttpResponse.json({ authorize_url: "https://idp.example.com/auth?x=1", redirect_uri: "r" });
        }),
      );
      const assign = vi.fn();
      const original = window.location;
      Object.defineProperty(window, "location", { configurable: true, value: { ...original, assign, protocol: "https:" } });
      try {
        renderWithProviders(<Settings />, { route: "/settings" });
        const auth = await findSection("Authentication");
        await user.type(await within(auth).findByLabelText("Issuer URL"), "https://idp.example.com");
        await user.type(within(auth).getByLabelText("Client ID"), "cid");
        await user.click(within(auth).getByRole("button", { name: "Test login" }));
        await waitFor(() => expect(assign).toHaveBeenCalledWith("https://idp.example.com/auth?x=1"));
        expect(posted).toMatchObject({ oidc_issuer: "https://idp.example.com", oidc_client_id: "cid" });
      } finally {
        Object.defineProperty(window, "location", { configurable: true, value: original });
      }
    });

    it("shows the 409 oidc_not_verified message from a failed mode change", async () => {
      const user = userEvent.setup();
      server.use(
        http.get("/api/v1/settings", () => HttpResponse.json(settingsWith({ oidc_verified: { value: true } }))),
        http.put("/api/v1/settings", () =>
          HttpResponse.json(
            { error: { code: "oidc_not_verified", message: "Run a successful test login first." } },
            { status: 409 },
          ),
        ),
      );
      renderWithProviders(<Settings />, { route: "/settings" });
      const auth = await findSection("Authentication");
      await waitFor(() => expect(within(auth).getByRole("option", { name: "OIDC" })).not.toBeDisabled());
      await user.selectOptions(within(auth).getByLabelText("Auth mode"), "oidc");
      expect(await within(auth).findByText(/successful test login first/)).toBeInTheDocument();
    });

    it("shows a banner on return from the test login and strips the query", async () => {
      renderWithProviders(<Settings />, { route: "/settings?oidc_test=error&message=bad%20issuer" });
      expect(await screen.findByText(/Test login failed: bad issuer/)).toBeInTheDocument();
    });

    it("rotate session secret needs an inline confirm", async () => {
      const user = userEvent.setup();
      let called = false;
      server.use(
        http.post("/api/v1/auth/rotate-session-secret", () => {
          called = true;
          return new HttpResponse(null, { status: 204 });
        }),
      );
      const reload = vi.fn();
      const original = window.location;
      Object.defineProperty(window, "location", { configurable: true, value: { ...original, reload } });
      try {
        renderWithProviders(<Settings />, { route: "/settings" });
        const auth = await findSection("Authentication");
        await user.click(within(auth).getByRole("button", { name: "Rotate session secret" }));
        expect(called).toBe(false);
        await user.click(within(auth).getByRole("button", { name: "Confirm rotate" }));
        await waitFor(() => expect(called).toBe(true));
      } finally {
        Object.defineProperty(window, "location", { configurable: true, value: original });
      }
    });
  });

  // -- Runtime section ---------------------------------------------------------

  it("Runtime shows an editable CORS list and read-only data/static dirs, no env wording", async () => {
    const user = userEvent.setup();
    const bodies: unknown[] = [];
    server.use(
      http.get("/api/v1/settings", () => HttpResponse.json(settingsWith({ static_dir: { value: "/app/static" } }))),
      http.put("/api/v1/settings", async ({ request }) => {
        bodies.push(await request.json());
        return HttpResponse.json(defaultSettingsBody);
      }),
    );
    renderWithProviders(<Settings />, { route: "/settings" });
    const runtime = await findSection("Runtime");
    expect(await within(runtime).findByText("./data")).toBeInTheDocument();
    expect(within(runtime).getByText("/app/static")).toBeInTheDocument();
    expect(within(runtime).queryByText(/environment/i)).not.toBeInTheDocument();
    const box = within(runtime).getByLabelText("CORS origins");
    expect(box).toHaveValue("http://localhost:5173");
    await user.type(box, "{enter}https://a.example.com");
    await user.click(within(runtime).getByRole("button", { name: "Save" }));
    await waitFor(() => expect(bodies[0]).toEqual({ cors_origins: ["http://localhost:5173", "https://a.example.com"] }));
  });

  it("ELS enabled no longer appears in the read-only Runtime section (task 4.5 Track A: it moved to ELS)", async () => {
    renderWithProviders(<Settings />, { route: "/settings" });

    const runtime = await findSection("Runtime");
    expect(within(runtime).queryByText("ELS enabled")).not.toBeInTheDocument();
  });

  it("AI keys are write-only: never shown, and Save sends only the typed key", async () => {
    let body: Record<string, unknown> | null = null;
    server.use(
      http.get("/api/v1/settings", () =>
        HttpResponse.json(
          settingsWith({
            ai_provider: { value: "anthropic", source: "db" },
            anthropic_api_key: { set: true, source: "db" },
          }),
        ),
      ),
      http.put("/api/v1/settings", async ({ request }) => {
        body = (await request.json()) as Record<string, unknown>;
        return HttpResponse.json(defaultSettingsBody);
      }),
    );
    const user = userEvent.setup();
    renderWithProviders(<Settings />, { route: "/settings" });
    const ai = await findSection("AI");
    expect(within(ai).getByText("Key set.")).toBeInTheDocument();
    const input = within(ai).getByLabelText("Claude (Anthropic) API key");
    expect(input).toHaveValue("");
    expect(input).toHaveAttribute("type", "password");
    expect(within(ai).queryByLabelText("OpenAI API key")).not.toBeInTheDocument();
    await user.type(input, "sk-ant-new");
    await user.click(within(fieldContainer("Claude (Anthropic) API key")).getByRole("button", { name: "Save" }));
    await waitFor(() => expect(body).toEqual({ anthropic_api_key: "sk-ant-new" }));
  });

  it("AI prompt: shows default, saves an edit, and resets to default", async () => {
    const bodies: Record<string, unknown>[] = [];
    server.use(
      http.get("/api/v1/settings", () =>
        HttpResponse.json(settingsWith({ ai_prompt: { value: "custom text", source: "db" } })),
      ),
      http.put("/api/v1/settings", async ({ request }) => {
        bodies.push((await request.json()) as Record<string, unknown>);
        return HttpResponse.json(settingsWith({ ai_prompt: { value: "custom text", source: "db" } }));
      }),
    );
    const user = userEvent.setup();
    renderWithProviders(<Settings />, { route: "/settings" });
    const ai = await findSection("AI");
    const box = within(ai).getByLabelText("AI prompt");
    await waitFor(() => expect(box).toHaveValue("custom text"));
    await user.clear(box);
    await user.type(box, "new prompt");
    await user.click(within(fieldContainer("AI prompt")).getByRole("button", { name: "Save" }));
    await waitFor(() => expect(bodies[0]).toEqual({ ai_prompt: "new prompt" }));
    const reset = within(ai).getByRole("button", { name: "Reset to default" });
    await waitFor(() => expect(reset).toBeEnabled());
    await user.click(reset);
    await waitFor(() => expect(bodies[1]).toEqual({ ai_prompt: null }));
  });

  it("AI prompt: prefills the built-in default when nothing is saved", async () => {
    renderWithProviders(<Settings />, { route: "/settings" });
    const ai = await findSection("AI");
    await waitFor(() => expect(within(ai).getByLabelText("AI prompt")).toHaveValue("DEFAULT PROMPT"));
    expect(within(ai).getByRole("button", { name: "Reset to default" })).toBeDisabled();
  });
});

