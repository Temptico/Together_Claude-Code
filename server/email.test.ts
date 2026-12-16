import { afterEach, describe, expect, it, vi } from "vitest";
import { sendConnectReminderEmail } from "./email.js";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

// Sends through a stubbed Resend call and returns the email body it posted.
async function capture(send: () => Promise<void>): Promise<{ subject: string; html: string }> {
  vi.stubEnv("RESEND_API_KEY", "test-key");
  const fetchMock = vi.fn().mockResolvedValue(new Response("{}", { status: 200 }));
  vi.stubGlobal("fetch", fetchMock);
  await send();
  return JSON.parse(fetchMock.mock.calls[0][1].body);
}

describe("connect reminder email", () => {
  it("leads with the partner invite link and a WhatsApp share, keeping the code as fallback", async () => {
    const { html } = await capture(() => sendConnectReminderEmail("a@example.com", "Ana", "AB12CD34", "sl"));
    expect(html).toContain("https://together.temptico.com/invite/AB12CD34");
    expect(html).toContain("https://wa.me/?text=");
    expect(html).toContain(encodeURIComponent("Ana te vabi na Together"));
    expect(html).toContain("AB12CD34");
    expect(html.indexOf("wa.me")).toBeLessThan(html.indexOf("Ali pa naj partner"));
  });

  it("is localized", async () => {
    const { html } = await capture(() => sendConnectReminderEmail("a@example.com", "Ivo", "AB12CD34", "hr"));
    expect(html).toContain("Pošalji pozivnicu na WhatsApp");
  });
});
