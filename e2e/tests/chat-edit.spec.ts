import { expect, test, type Page } from "@playwright/test";
import { startStub } from "../stub-model/stub";

// Prompt editing (rewind & resend / fork & resend) against a STUB model.
// Requires a running web + API (DRIVER=local) whose OPENCODE_BIN is OpenCode 2.4.1:
//   E2E_BASE_URL=http://localhost:5173 bunx playwright test chat-edit
const base = process.env.E2E_BASE_URL;
test.skip(!base, "set E2E_BASE_URL to a running web+api");
test.describe.configure({ mode: "serial" });

const DUMMY_KEY = "dummy-key-DO-NOT-LEAK-7f3a";
let stub: Awaited<ReturnType<typeof startStub>>;
test.beforeAll(async () => { stub = await startStub(0); });
test.afterAll(async () => { await stub?.stop(); });

let wsId = "";

async function openChat(page: Page) {
  const res = await page.request.post(`${base}/api/playgrounds`, { data: {} });
  expect(res.status()).toBe(201);
  wsId = (await res.json()).id;
  const cfg = {
    $schema: "https://opencode.ai/config.json",
    provider: {
      stub: {
        npm: "@ai-sdk/openai-compatible",
        name: "Stub",
        options: { baseURL: stub.url, apiKey: DUMMY_KEY },
        models: { "stub-1": { name: "Stub 1", tools: true } },
      },
    },
    model: "stub/stub-1",
  };
  const put = await page.request.put(`${base}/api/playgrounds/${wsId}/files/content`, {
    data: { path: "opencode.json", content: JSON.stringify(cfg) },
  });
  expect(put.ok()).toBe(true);
  await page.goto(`${base}/lab/${wsId}`);
  await expect(page.getByRole("textbox", { name: "Message the agent" })).toBeEnabled({ timeout: 45_000 });
}

test.afterEach(async ({ page }) => {
  if (wsId) await page.request.delete(`${base}/api/playgrounds/${wsId}`).catch(() => {});
  wsId = "";
});

const input = (p: Page) => p.getByRole("textbox", { name: "Message the agent" });
async function say(p: Page, text: string) { await input(p).fill(text); await input(p).press("Enter"); }

test.describe("edit previously sent chat prompts", () => {
  test.setTimeout(90_000);

  test("inline edit pre-fills original text and cancels without side effects", async ({ page }) => {
    await openChat(page);
    await say(page, "Original prompt");
    await expect(page.locator(".msg.assistant")).toContainText("Hello from the stub model", { timeout: 30_000 });

    const userMsg = page.locator(".msg.user").first();
    await userMsg.hover();
    await userMsg.getByRole("button", { name: "Edit prompt" }).click();

    const editor = page.getByRole("textbox", { name: "Edit prompt" });
    await expect(editor).toHaveValue("Original prompt");
    await editor.fill("Changed but canceled");
    await page.getByRole("button", { name: "Cancel" }).click();

    await expect(editor).toHaveCount(0);
    await expect(page.locator(".msg.user").first()).toContainText("Original prompt");
  });

  test("rewind & resend reverts file edits, refreshes file tree, and sends updated prompt", async ({ page }) => {
    await openChat(page);
    await say(page, "First turn");
    await expect(page.locator(".msg.assistant").first()).toContainText("Hello from the stub model", { timeout: 30_000 });

    await say(page, "Create hello [[tool]]");
    await expect(page.locator(".msg.assistant").nth(1)).toContainText("I created hello.txt for you.", { timeout: 30_000 });
    await expect(page.locator('[aria-label="explorer"]')).toContainText("hello.txt", { timeout: 15_000 });

    const secondUser = page.locator(".msg.user").nth(1);
    await secondUser.hover();
    await secondUser.getByRole("button", { name: "Edit prompt" }).click();
    await page.getByRole("textbox", { name: "Edit prompt" }).fill("Rewound prompt");
    await page.getByRole("button", { name: "Rewind & resend" }).click();

    await expect(page.locator(".msg.user")).toHaveCount(2, { timeout: 30_000 });
    await expect(page.locator(".msg.user").nth(1)).toContainText("Rewound prompt");
    await expect(page.locator(".msg.assistant").nth(1)).toContainText("Hello from the stub model", { timeout: 30_000 });
    await expect(page.locator('[aria-label="explorer"]')).not.toContainText("hello.txt", { timeout: 15_000 });
  });

  test("fork & resend branches a new session and sends edited prompt there", async ({ page }) => {
    await openChat(page);
    await say(page, "Initial prompt");
    await expect(page.locator(".msg.assistant").first()).toContainText("Hello from the stub model", { timeout: 30_000 });

    const originalSession = await page.evaluate((id) => localStorage.getItem(`rfy_chat_session:${id}`), wsId);
    expect(originalSession).toBeTruthy();

    const firstUser = page.locator(".msg.user").first();
    await firstUser.hover();
    await firstUser.getByRole("button", { name: "Edit prompt" }).click();
    await page.getByRole("textbox", { name: "Edit prompt" }).fill("Forked prompt");
    await page.getByRole("button", { name: "Fork & resend" }).click();

    await expect(page.locator(".msg.user").first()).toContainText("Forked prompt", { timeout: 30_000 });
    await expect(page.locator(".msg.assistant").first()).toContainText("Hello from the stub model", { timeout: 30_000 });

    const forkedSession = await page.evaluate((id) => localStorage.getItem(`rfy_chat_session:${id}`), wsId);
    expect(forkedSession).toBeTruthy();
    expect(forkedSession).not.toBe(originalSession);
  });
});
