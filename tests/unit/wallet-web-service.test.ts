import { describe, it, expect } from "vitest";
import { notModifiedSince, parseUpdatedSince, passLastModified } from "@/lib/wallet/web-service";

describe("parseUpdatedSince", () => {
  it("reads our own tag: epoch milliseconds", () => {
    expect(parseUpdatedSince("1797982103280")).toBe(1797982103280);
    expect(parseUpdatedSince("0")).toBe(0);
  });

  it("treats a missing or foreign tag as no tag", () => {
    for (const tag of [null, undefined, "", "abc", "12.5", "-1", "1e9", "2026-12-22T00:00:00Z", "9".repeat(16)]) {
      expect(parseUpdatedSince(tag)).toBeNull();
    }
  });
});

describe("passLastModified", () => {
  const createdAt = new Date("2026-10-14T20:00:00Z");
  const addedAt = new Date("2026-10-14T20:01:00Z");
  const contentUpdatedAt = new Date("2026-12-22T18:00:00Z");

  it("is when the pass was issued, until an update is sent to it", () => {
    expect(passLastModified({ createdAt, addedAt: null, contentUpdatedAt: null })).toBe(createdAt);
    expect(passLastModified({ createdAt, addedAt, contentUpdatedAt: null })).toBe(addedAt);
  });

  it("is the last sent update after that", () => {
    expect(passLastModified({ createdAt, addedAt, contentUpdatedAt })).toBe(contentUpdatedAt);
  });
});

describe("notModifiedSince", () => {
  const lastModified = new Date("2026-10-14T20:01:00.750Z");

  it("is true when the device's copy is as new as ours (to the second)", () => {
    expect(notModifiedSince(lastModified.toUTCString(), lastModified)).toBe(true);
    expect(notModifiedSince("Thu, 15 Oct 2026 00:00:00 GMT", lastModified)).toBe(true);
  });

  it("is false when the pass changed after the device's copy", () => {
    expect(notModifiedSince("Wed, 14 Oct 2026 20:00:59 GMT", lastModified)).toBe(false);
    const afterUpdate = new Date("2026-12-22T18:00:00Z");
    expect(notModifiedSince(lastModified.toUTCString(), afterUpdate)).toBe(false);
  });

  it("is false with no header or one we can't read, so the pass is still served", () => {
    expect(notModifiedSince(null, lastModified)).toBe(false);
    expect(notModifiedSince("", lastModified)).toBe(false);
    expect(notModifiedSince("not a date", lastModified)).toBe(false);
  });
});
