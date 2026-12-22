import { describe, it, expect } from "vitest";
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { signerCertInfo } from "@/lib/wallet/cert";
import { organizationNameFor, walletConfig } from "@/lib/wallet/config";

// A throwaway self-signed certificate shaped like a Pass Type ID certificate
// (subject UID = the pass type). Valid 2026-12-22 → 2027-12-22. No private key here.
const TEST_CERT = `-----BEGIN CERTIFICATE-----
MIIDeDCCAmACCQDRuU7woZEyMDANBgkqhkiG9w0BAQsFADB+MSEwHwYKCZImiZPy
LGQBAQwRcGFzcy50ZXN0LmV4YW1wbGUxKDAmBgNVBAMMH1Bhc3MgVHlwZSBJRDog
cGFzcy50ZXN0LmV4YW1wbGUxEzARBgNVBAsMClRFQU0xMjM0NTYxDTALBgNVBAoM
BFRlc3QxCzAJBgNVBAYTAlVTMB4XDTI2MTIyMjIyMTczN1oXDTI3MTIyMjIyMTcz
N1owfjEhMB8GCgmSJomT8ixkAQEMEXBhc3MudGVzdC5leGFtcGxlMSgwJgYDVQQD
DB9QYXNzIFR5cGUgSUQ6IHBhc3MudGVzdC5leGFtcGxlMRMwEQYDVQQLDApURUFN
MTIzNDU2MQ0wCwYDVQQKDARUZXN0MQswCQYDVQQGEwJVUzCCASIwDQYJKoZIhvcN
AQEBBQADggEPADCCAQoCggEBAKgOiphS6vCQPLgWSdD2JLs510nYqkt/f86wBrY9
EJ6QoVQpIueNrEF0IjliaaKMKdpjx6PXDf80RLmStlWDlDlkcsYlrVT9Dxc9ILhW
uRgQ7p2aIkaxrBMli7fdeuQeS5dnzl0w7cRNhz4O2RsRHzvrjKrKweAnrFfBDUKi
Y5McD+trcNbeSwwDdMUa2RMhe8xGXhCNgg/ek5wXZjIxXmDgNx+m/pQgHj9A3tvS
d5+E+ICrSZfPm+28tp0SxOVFCeK8YzUfQzxTqKhcDVsHOMJq7PAdJSlYcezX0s34
DXedQzT3pSO+UjiJlaqmx5ufG9rNfNF/DpypTEoeKXeLpUcCAwEAATANBgkqhkiG
9w0BAQsFAAOCAQEAN9kNQn6THUtJE+A+PxqOUjsXPqaeDyaeT56UxwUAHLa2lFeU
hwGPlhXiK8Vq7LjVuCgR0wijFIIxLx76GyA4BxNy28+xYaV7qvAaBQK6SJSVhFR0
CD2jyLr3uRidLul7wVAmuEIwtdkNEYx71y3jQcRT/ZKXj6JPQlC5Q8O5yy9MCRuN
t1zc3aKHZ/lTF/mIl0KUBnBRFVxCmu1Xvc7zCJcWzory03B8qDL8Bipfsou4rDKm
nSTn7DbgIcgRiCeFX+UC/a59QearG/QFspph+8B99yeawdrMUqJ5iTCFlcpg7v5U
T6jXZq1H1X30DkGUBpEWjjJPFIUMtANpiBhFFQ==
-----END CERTIFICATE-----
`;

describe("signerCertInfo", () => {
  const pem = Buffer.from(TEST_CERT);

  it("reads the expiry date and the pass type from the certificate", () => {
    const info = signerCertInfo(pem, Date.UTC(2027, 0, 1));
    expect(info?.passTypeId).toBe("pass.test.example");
    expect(info?.validTo.toISOString()).toBe("2027-12-22T22:17:37.000Z");
  });

  it("counts whole days left, and goes negative once expired", () => {
    expect(signerCertInfo(pem, Date.UTC(2027, 11, 12, 22, 17, 37))?.daysLeft).toBe(10);
    expect(signerCertInfo(pem, Date.UTC(2027, 11, 22, 22, 17, 36))?.daysLeft).toBe(0);
    expect(signerCertInfo(pem, Date.UTC(2027, 11, 23))?.daysLeft).toBeLessThan(0);
  });

  it("is null when signing isn't configured or the certificate is unreadable", () => {
    expect(signerCertInfo(null)).toBeNull();
    expect(signerCertInfo(Buffer.from("not a certificate"))).toBeNull();
  });
});

/**
 * scripts/neon/*.sql are generated copies of Drizzle migrations for the Neon SQL editor.
 * Each one records the hash Drizzle expects; if the migration is edited without
 * regenerating, a later `npm run db:migrate` would try to run it a second time.
 */
describe("Neon-ready migration scripts", () => {
  const root = join(__dirname, "../..");
  const dir = join(root, "scripts/neon");
  const files = existsSync(dir) ? readdirSync(dir).filter((f) => f.endsWith(".sql")) : [];
  const journal = JSON.parse(readFileSync(join(root, "drizzle/meta/_journal.json"), "utf8")) as {
    entries: { tag: string; when: number }[];
  };

  it.each(files)("%s matches its Drizzle migration", (file) => {
    const tag = file.replace(/\.sql$/, "");
    const entry = journal.entries.find((e) => e.tag === tag);
    expect(entry, `${tag} is in the journal`).toBeTruthy();
    const hash = createHash("sha256").update(readFileSync(join(root, `drizzle/${tag}.sql`), "utf8")).digest("hex");
    const script = readFileSync(join(dir, file), "utf8");
    expect(script).toContain(`VALUES ('${hash}', ${entry!.when});`);
  });
});

describe("organizationNameFor", () => {
  it("uses the campaign's sender name when it has one", () => {
    expect(organizationNameFor("Pocari Sweat")).toBe("Pocari Sweat");
    expect(organizationNameFor("  Pocari Sweat  ")).toBe("Pocari Sweat");
  });

  it("falls back to the site-wide name when blank, so untouched campaigns sign exactly as before", () => {
    for (const blank of [null, undefined, "", "   "]) {
      expect(organizationNameFor(blank)).toBe(walletConfig.organizationName);
    }
    expect(walletConfig.organizationName).toBe(process.env.WALLET_ORG_NAME?.trim() || "Campus Run");
  });
});
