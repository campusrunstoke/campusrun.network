import { X509Certificate } from "node:crypto";
import { walletConfig } from "./config";

/**
 * What the Pass Type ID certificate says about itself. The same certificate signs every
 * pass and authenticates every pass-update push, so when it expires both stop at once —
 * the console shows the date so that is never a surprise. Server-only (node:crypto).
 */
export type SignerCertInfo = {
  passTypeId: string | null; // the UID in the certificate's subject
  validTo: Date;
  daysLeft: number; // negative once expired
};

export function signerCertInfo(
  pem: Buffer | null = walletConfig.signerCert,
  now: number = Date.now(),
): SignerCertInfo | null {
  if (!pem) return null;
  try {
    const cert = new X509Certificate(pem);
    const validTo = new Date(cert.validTo);
    if (Number.isNaN(validTo.getTime())) return null;
    const uid = /^UID=(.+)$/m.exec(cert.subject)?.[1]?.trim() ?? null;
    return { passTypeId: uid, validTo, daysLeft: Math.floor((validTo.getTime() - now) / 86_400_000) };
  } catch {
    // An unreadable certificate is a signing problem, reported where passes are built —
    // it must never take the console page down with it.
    return null;
  }
}

/** Start warning this many days before the certificate expires. */
export const CERT_WARN_DAYS = 45;
