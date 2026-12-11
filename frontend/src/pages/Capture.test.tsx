import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { http, HttpResponse } from "msw";
import { Route, Routes } from "react-router-dom";
import { Capture } from "./Capture";
import { renderWithProviders } from "../test/utils";
import { server } from "../test/msw/server";
import { defaultSettingsBody } from "../test/msw/handlers";

const item = {
  id: "item-1",
  name: "Impact Driver",
  description: "",
  asset_id: "000-123",
  archived: false,
  quantity: null,
  entity_type: "item",
  parent: null,
  tags: [],
  thumbnail_id: null,
  image_id: null,
};

const AI_ROWS: Record<string, unknown> = { ai_enabled: true, ai_provider: "ollama", ai_model: "llava" };

function useHomebox(
  opts: { matches?: unknown[]; writes?: boolean; ai?: boolean; attach?: () => Response | Promise<Response> } = {},
) {
  server.use(
    http.get("/api/v1/settings", () =>
      HttpResponse.json({
        settings: defaultSettingsBody.settings.map((row) =>
          row.key === "homebox_writes_enabled"
            ? { ...row, value: opts.writes ?? true }
            : opts.ai && row.key in AI_ROWS
              ? { ...row, value: AI_ROWS[row.key] }
              : row,
        ),
      }),
    ),
    http.get("/api/v1/homebox/settings", () =>
      HttpResponse.json({ qr_base_url: null, effective_qr_base_url: "http://hb.local" }),
    ),
    http.get("/api/v1/homebox/assets/:assetId", () => HttpResponse.json(opts.matches ?? [item])),
    http.get("/api/v1/homebox/entities/:id/path", () =>
      HttpResponse.json([
        { id: "loc", name: "Garage", type: "location" },
        { id: "item-1", name: "Impact Driver", type: "item" },
      ]),
    ),
    http.post("/api/v1/homebox/entities/:id/attachments", async () =>
      opts.attach ? opts.attach() : HttpResponse.json({ entity_id: "item-1", attachment_id: "att-1", primary: true }),
    ),
  );
}

async function openItem(user: ReturnType<typeof userEvent.setup>) {
  await user.type(screen.getByLabelText("Find item"), "123{Enter}");
  await screen.findByText("Impact Driver");
}

function takePhoto() {
  const input = screen.getByTestId("photo-input");
  fireEvent.change(input, { target: { files: [new File(["x"], "p.jpg", { type: "image/jpeg" })] } });
}

/** jsdom's XHR + MSW never completes a multipart (FormData) upload on some
 * Node/jsdom combos (the request body stream stalls), so route uploads through
 * fetch without the body; the MSW handlers still decide the response. */
class FetchXhr {
  status = 0;
  responseText = "";
  upload: Record<string, unknown> = {};
  onload: (() => void) | null = null;
  onerror: (() => void) | null = null;
  ontimeout: (() => void) | null = null;
  private method = "GET";
  private url = "";
  open(method: string, url: string) {
    this.method = method;
    this.url = url;
  }
  send() {
    fetch(new URL(this.url, window.location.href).href, { method: this.method }).then(
      async (res) => {
        this.status = res.status;
        this.responseText = await res.text();
        this.onload?.();
      },
      () => this.onerror?.(),
    );
  }
}

describe("Capture", () => {
  beforeEach(() => {
    vi.stubGlobal("XMLHttpRequest", FetchXhr);
    URL.createObjectURL = vi.fn(() => "blob:preview");
    URL.revokeObjectURL = vi.fn();
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("without camera support shows manual entry and a hint", () => {
    useHomebox();
    renderWithProviders(<Capture />, { route: "/capture" });
    expect(screen.getByLabelText("Find item")).toHaveAttribute("placeholder", "Asset # or item name");
    expect(screen.getByRole("button", { name: "Scan from photo" })).toBeInTheDocument();
    expect(screen.getByText(/needs camera access over HTTPS/)).toBeInTheDocument();
  });

  it("resolves a typed asset number, uploads a photo and returns to scanning", async () => {
    useHomebox();
    const user = userEvent.setup();
    renderWithProviders(<Capture />, { route: "/capture" });
    await openItem(user);
    expect(await screen.findByText("Garage")).toBeInTheDocument();
    expect(screen.getByRole("switch", { name: /Set as primary/ })).toHaveAttribute("aria-checked", "true");

    takePhoto();
    await user.click(await screen.findByRole("button", { name: "Upload" }));
    expect(await screen.findByText(/Saved to Impact Driver/)).toBeInTheDocument();
    expect(await screen.findByLabelText("Find item", undefined, { timeout: 3000 })).toBeInTheDocument();
  });

  it("shows Not found for zero matches", async () => {
    useHomebox({ matches: [] });
    const user = userEvent.setup();
    renderWithProviders(<Capture />, { route: "/capture" });
    await user.type(screen.getByLabelText("Find item"), "9{Enter}");
    expect(await screen.findByText(/Not found: asset 000-009/)).toBeInTheDocument();
  });

  it("maps a 403 upload to the Settings hint and keeps the photo for retry", async () => {
    useHomebox({ attach: () => HttpResponse.json({ error: { code: "error", message: "writes disabled" } }, { status: 403 }) });
    const user = userEvent.setup();
    renderWithProviders(<Capture />, { route: "/capture" });
    await openItem(user);
    takePhoto();
    await user.click(await screen.findByRole("button", { name: "Upload" }));
    expect(await screen.findByText("Enable HomeBox writes in Settings.")).toBeInTheDocument();
    await waitFor(() => expect(screen.getByRole("button", { name: "Upload" })).toBeInTheDocument());
  });

  it("disables Take photo with a Settings hint when HomeBox writes are off", async () => {
    useHomebox({ writes: false });
    const user = userEvent.setup();
    renderWithProviders(<Capture />, { route: "/capture" });
    await openItem(user);
    expect(await screen.findByRole("link", { name: "Open Settings" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Take photo" })).toBeDisabled();
  });

  it("links to sign-in on a 401 lookup", async () => {
    server.use(http.get("/api/v1/homebox/assets/:assetId", () => HttpResponse.json({ error: { code: "error", message: "no" } }, { status: 401 })));
    const user = userEvent.setup();
    renderWithProviders(<Capture />, { route: "/capture" });
    await user.type(screen.getByLabelText("Find item"), "5{Enter}");
    expect(await screen.findByRole("link", { name: "Sign in" })).toHaveAttribute("href", "/api/v1/auth/login?next=/capture");
  });

  it("close button leaves the capture page", async () => {
    useHomebox();
    const user = userEvent.setup();
    renderWithProviders(
      <Routes>
        <Route path="/capture" element={<Capture />} />
        <Route path="/homebox" element={<p>Browse page</p>} />
      </Routes>,
      { route: "/capture" },
    );
    await user.click(screen.getByRole("button", { name: "Close capture" }));
    expect(await screen.findByText("Browse page")).toBeInTheDocument();
  });

  it("searches by item name and opens the chosen result", async () => {
    useHomebox();
    server.use(
      http.get("/api/v1/homebox/entities", ({ request }) => {
        const q = new URL(request.url).searchParams.get("q");
        return HttpResponse.json({ items: q === "impact" ? [item] : [], page: 1, page_size: 20, total: q === "impact" ? 1 : 0 });
      }),
    );
    const user = userEvent.setup();
    renderWithProviders(<Capture />, { route: "/capture" });
    await user.type(screen.getByLabelText("Find item"), "impact");
    await user.click(await screen.findByRole("button", { name: /Impact Driver/ }));
    expect(await screen.findByRole("switch", { name: /Set as primary/ })).toBeInTheDocument();
  });

  it("clears search text and results after scanning another", async () => {
    useHomebox();
    server.use(
      http.get("/api/v1/homebox/entities", () => HttpResponse.json({ items: [item], page: 1, page_size: 20, total: 1 })),
    );
    const user = userEvent.setup();
    renderWithProviders(<Capture />, { route: "/capture" });
    await user.type(screen.getByLabelText("Find item"), "impact");
    await user.click(await screen.findByRole("button", { name: /Impact Driver/ }));
    await user.click(await screen.findByRole("button", { name: "Scan another" }));
    expect(screen.getByLabelText("Find item")).toHaveValue("");
    expect(screen.queryByRole("button", { name: /Impact Driver/ })).not.toBeInTheDocument();
  });

  const suggestion = {
    name: "Cordless drill",
    description: "A yellow drill.",
    manufacturer: "DeWalt",
    model_number: "DCD771",
    tag_ids: ["t1"],
    quantity: 1,
    notes: "",
  };

  it("hides the AI buttons when AI is not configured", async () => {
    useHomebox();
    renderWithProviders(<Capture />, { route: "/capture" });
    await screen.findByLabelText("Find item");
    expect(screen.queryByRole("button", { name: "Snap new item" })).not.toBeInTheDocument();
  });

  it("new item: pre-fills the form from the suggestion, then creates and uploads photos", async () => {
    useHomebox({ ai: true });
    const calls: string[] = [];
    let createBody: Record<string, unknown> = {};
    server.use(
      http.post("/api/v1/ai/describe", () => {
        calls.push("describe");
        return HttpResponse.json(suggestion);
      }),
      http.get("/api/v1/homebox/tags", () => HttpResponse.json([{ id: "t1", name: "Tools" }])),
      http.get("/api/v1/homebox/entities/tree", () =>
        HttpResponse.json([{ id: "loc-1", name: "Garage", type: "location", children: [] }]),
      ),
      http.post("/api/v1/homebox/entities/bulk", async ({ request }) => {
        calls.push("create");
        createBody = (await request.json()) as Record<string, unknown>;
        return HttpResponse.json({
          results: [{ index: 0, ok: true, entity: { id: "new-1", name: "Cordless drill", asset_id: "000-9" }, error: null }],
        });
      }),
      http.post("/api/v1/homebox/entities/:id/attachments", () => {
        calls.push("upload");
        return HttpResponse.json({ entity_id: "new-1", attachment_id: "a", primary: true });
      }),
    );
    const user = userEvent.setup();
    renderWithProviders(<Capture />, { route: "/capture" });
    await user.click(await screen.findByRole("button", { name: "Snap new item" }));
    fireEvent.change(screen.getByTestId("new-photo-input"), {
      target: { files: [new File(["x"], "p.jpg", { type: "image/jpeg" })] },
    });
    await user.click(await screen.findByRole("button", { name: "Analyze" }));
    expect(await screen.findByLabelText("Name")).toHaveValue("Cordless drill");
    expect(screen.getByLabelText("Manufacturer")).toHaveValue("DeWalt");
    expect(await screen.findByRole("checkbox", { name: "Tools" })).toHaveAttribute("aria-checked", "true");
    expect(screen.getByRole("button", { name: "Save" })).toBeDisabled(); // no location yet
    await user.click(await screen.findByRole("button", { name: "Garage" }));
    await user.click(screen.getByRole("button", { name: "Save" }));
    expect(await screen.findByText(/Saved to Cordless drill/)).toBeInTheDocument();
    expect(calls).toEqual(["describe", "create", "upload"]);
    expect(createBody).toMatchObject({
      parent_id: "loc-1",
      names: ["Cordless drill"],
      manufacturer: "DeWalt",
      model_number: "DCD771",
      tag_ids: ["t1"],
    });
  });

  it("AI fill on an existing item keeps filled fields and fills the empty ones", async () => {
    useHomebox({ ai: true });
    let putBody: Record<string, unknown> | null = null;
    server.use(
      http.get("/api/v1/homebox/entities/:id", () =>
        HttpResponse.json({
          ...item,
          description: "My own words",
          manufacturer: "",
          model_number: "",
          notes: "",
          serial_number: "",
          children: [],
        }),
      ),
      http.post("/api/v1/ai/describe", () => HttpResponse.json(suggestion)),
      http.get("/api/v1/homebox/tags", () => HttpResponse.json([{ id: "t1", name: "Tools" }])),
      http.put("/api/v1/homebox/entities/:id", async ({ request }) => {
        putBody = (await request.json()) as Record<string, unknown>;
        return HttpResponse.json({ ...item });
      }),
    );
    const user = userEvent.setup();
    renderWithProviders(<Capture />, { route: "/capture" });
    await openItem(user);
    takePhoto();
    await user.click(await screen.findByRole("button", { name: "Upload" }));
    await user.click(await screen.findByRole("button", { name: "AI fill" }));
    expect(await screen.findByLabelText("Description")).toHaveValue("My own words");
    expect(screen.getByLabelText("Manufacturer")).toHaveValue("DeWalt");
    expect(screen.getByRole("button", { name: "Use suggested description" })).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(putBody).not.toBeNull());
    expect(putBody).toMatchObject({ manufacturer: "DeWalt", model_number: "DCD771", tag_ids: ["t1"] });
    expect(putBody).not.toHaveProperty("description");
  });
});
