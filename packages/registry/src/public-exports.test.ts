import { describe, expect, it } from "vitest";
import {
  Scheduler, UnsafeWebhookUrlError, assertSafeWebhookUrl,
  resolveSafeWebhookUrl, validateWebhookUrl,
  type SchedulerOptions, type ResolvedWebhookAddress,
  type ResolvedWebhookTarget, type ValidatedWebhookUrl, type WebhookResolver,
} from "@hypercrawl/registry";

const addresses: ResolvedWebhookAddress[] = [{ address: "8.8.8.8", family: 4 }];
const resolver: WebhookResolver = async () => addresses;

describe("registry package-root public exports", () => {
  it("exposes the scheduler class and its options contract", async () => {
    const now = new Date("2026-01-01T00:00:00Z");
    const options: SchedulerOptions = {
      scheduleStore: { fireDue: async (date) => { expect(date).toBe(now); return 3; } },
    };
    const scheduler = new Scheduler(options);
    expect(await scheduler.tick(now)).toBe(3);
    await scheduler.stopAndWait();
  });

  it("resolves and validates webhook destinations through the package API", async () => {
    const url = "https://public.example/callback";
    const target: ResolvedWebhookTarget = await resolveSafeWebhookUrl(url, resolver);
    expect(target).toEqual({ hostname: "public.example", addresses });
    await expect(assertSafeWebhookUrl(url, resolver)).resolves.toBeUndefined();
    const validated: ValidatedWebhookUrl = await validateWebhookUrl(url, resolver);
    expect(validated).toBe(url);
  });

  it("exposes the error class used to reject unsafe destinations", async () => {
    await expect(resolveSafeWebhookUrl("https://127.0.0.1/callback"))
      .rejects.toBeInstanceOf(UnsafeWebhookUrlError);
    await expect(assertSafeWebhookUrl("http://public.example/callback", resolver))
      .rejects.toBeInstanceOf(UnsafeWebhookUrlError);
  });
});
