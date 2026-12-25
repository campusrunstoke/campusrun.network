"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";

type LinkRow = { action: string; label: string | null; destination: string };
type Draft = {
  message: string;
  placement: "back" | "front";
  linkAction: string | null;
  linkDestination: string | null;
  tested: boolean;
};
type TestPass = {
  serial: string;
  url: string;
  qr: string | null;
  status: "created" | "added" | "removed";
  devices: number;
  showingUpdate: boolean;
};
type Device = { device: string; status: number | null; reason: string | null };
type Outcome = { ok: number; gone: number; failed: number; devices: Device[]; repeat?: boolean };
type Note = { kind: "ok" | "warn" | "err"; text: string };

/**
 * The "Send update" button and its panel. For now the panel can only do two things: save
 * the wording of an update, and try it on the operator's own test pass. It has no way to
 * reach real pass holders — that send is a separate, later step.
 */
export default function SendUpdate({
  campaignId,
  links,
  draft,
  testPasses,
  canTest,
  footerText,
  targetLength,
  maxLength,
}: {
  campaignId: string;
  links: LinkRow[];
  draft: Draft | null;
  testPasses: TestPass[];
  canTest: boolean;
  footerText: string;
  targetLength: number;
  maxLength: number;
}) {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [note, setNote] = useState<Note | null>(null);
  const [message, setMessage] = useState(draft?.message ?? "");
  const [placement, setPlacement] = useState<"back" | "front">(draft?.placement ?? "back");
  const [linkAction, setLinkAction] = useState(draft?.linkAction ?? "");
  const [linkDestination, setLinkDestination] = useState(draft?.linkDestination ?? "");

  const text = message.replace(/\s+/g, " ").trim();
  const dirty =
    text !== (draft?.message ?? "") ||
    placement !== (draft?.placement ?? "back") ||
    linkAction !== (draft?.linkAction ?? "") ||
    linkDestination.trim() !== (draft?.linkDestination ?? "");
  const linkHalfDone = Boolean(linkAction) !== Boolean(linkDestination.trim());
  const canSave = text.length > 0 && text.length <= maxLength && !linkHalfDone;
  const currentLink = links.find((l) => l.action === linkAction);
  // The pass you'd test on: the newest one that hasn't been removed from Wallet.
  const testPass = testPasses.find((p) => p.status !== "removed") ?? null;

  async function call(path: string, method: string, body?: unknown) {
    const res = await fetch(`/api/admin/wallet/campaigns/${campaignId}/${path}`, {
      method,
      headers: body ? { "Content-Type": "application/json" } : undefined,
      body: body ? JSON.stringify(body) : undefined,
    });
    const json = (await res.json().catch(() => ({}))) as { ok?: boolean; error?: string; result?: Outcome };
    return { ok: res.ok && json.ok === true, error: json.error, result: json.result };
  }

  async function save(): Promise<boolean> {
    const res = await call("update", "PUT", {
      message: text,
      placement,
      linkAction: linkAction || null,
      linkDestination: linkDestination.trim() || null,
    });
    if (!res.ok) setNote({ kind: "err", text: res.error ? `Couldn't save: ${res.error}.` : "Couldn't save." });
    return res.ok;
  }

  async function onSave() {
    setBusy("Saving…");
    setNote(null);
    if (await save()) setNote({ kind: "ok", text: "Saved. Nothing has been sent to anyone." });
    router.refresh();
    setBusy(null);
  }

  async function onMakeTestPass() {
    setBusy("Making a test pass…");
    setNote(null);
    const res = await call("test-pass", "POST");
    if (!res.ok) setNote({ kind: "err", text: res.error ?? "Couldn't make a test pass." });
    router.refresh();
    setBusy(null);
  }

  function describe(outcome: Outcome, sent: boolean): Note {
    const problems = outcome.devices
      .filter((d) => d.status !== 200)
      .map((d) => `…${d.device}: ${d.reason ?? (d.status ? `Apple answered ${d.status}` : "no answer")}`)
      .join(" · ");
    if (outcome.ok === 0) {
      return { kind: "err", text: `Apple didn't accept the push, so the phone wasn't told. ${problems}` };
    }
    const phones = `${outcome.ok} phone${outcome.ok === 1 ? "" : "s"}`;
    if (!sent) return { kind: "ok", text: `Taken back off. Apple accepted it for ${phones}; no banner is expected.${problems ? ` ${problems}` : ""}` };
    if (outcome.repeat) {
      return {
        kind: "warn",
        text: `Apple accepted it for ${phones}, but this phone already had exactly this wording, so no new banner will show. To see the banner again, take it back off first or change the wording.`,
      };
    }
    return { kind: "ok", text: `Apple accepted it for ${phones}. Check the lock screen, then open the pass and try the link.${problems ? ` ${problems}` : ""}` };
  }

  async function onTest(action: "send" | "reset") {
    if (!testPass) return;
    setBusy(action === "send" ? "Sending to your phone…" : "Taking it back off…");
    setNote(null);
    // What reaches the phone is always the saved wording, so save first if it changed.
    if (action === "send" && dirty && !(await save())) {
      setBusy(null);
      return;
    }
    const res = await call("update/test", "POST", { serial: testPass.serial, action });
    setNote(res.ok && res.result ? describe(res.result, action === "send") : { kind: "err", text: res.error ?? "Something went wrong. Nothing was sent." });
    router.refresh();
    setBusy(null);
  }

  const tone = { ok: "border-emerald-200 bg-emerald-50 text-emerald-800", warn: "border-gold bg-gold/15 text-ink", err: "border-red-200 bg-red-50 text-red-800" };
  const inputCls = "h-10 w-full rounded-lg border border-line bg-white px-3 text-sm text-ink outline-none placeholder:text-muted/60 focus:border-ink/40";

  return (
    <>
      <button
        type="button"
        onClick={() => setOpen(true)}
        className="rounded-full bg-gold px-4 py-2 text-sm font-bold text-ink ring-1 ring-inset ring-ink/15 hover:bg-gold-deep"
      >
        Send update
      </button>

      {open && (
        <div className="fixed inset-0 z-50 flex justify-end bg-ink-deep/40" role="dialog" aria-modal="true" aria-label="Send update">
          <button type="button" aria-label="Close" className="flex-1 cursor-default" onClick={() => setOpen(false)} />
          <div className="flex h-full w-full max-w-md flex-col overflow-y-auto bg-fill shadow-2xl">
            <div className="sticky top-0 z-10 flex items-center justify-between border-b border-line bg-white px-5 py-4">
              <h2 className="font-display text-lg font-bold text-ink">Send update</h2>
              <button type="button" onClick={() => setOpen(false)} className="rounded-full border border-line px-3 py-1 text-xs font-medium text-ink/70 hover:border-ink/30 hover:text-ink">
                Close
              </button>
            </div>

            <div className="space-y-4 p-5">
              <p className="rounded-2xl border border-line bg-white px-4 py-3 text-xs leading-relaxed text-ink">
                <span className="font-semibold">Test mode.</span>{" "}
                Write an update and try it on your own phone. Sending to pass holders
                isn&apos;t switched on yet — nothing here can reach them.
              </p>

              <section className="rounded-2xl border border-line bg-white p-4">
                <label className="block">
                  <span className="mb-1 flex items-baseline justify-between text-xs font-semibold text-ink">
                    Message
                    <span className={`font-mono font-normal ${text.length > maxLength ? "text-red-700" : text.length > targetLength ? "text-ink" : "text-muted"}`}>
                      {text.length} / {targetLength}
                    </span>
                  </span>
                  <input value={message} onChange={(e) => setMessage(e.target.value)} maxLength={maxLength + 40} placeholder="Pocari is in your wallet" className={inputCls} />
                </label>
                {text.length > maxLength ? (
                  <p className="mt-1.5 text-[11px] leading-snug text-red-700">Too long to send — keep it under {maxLength} characters.</p>
                ) : text.length > targetLength ? (
                  <p className="mt-1.5 text-[11px] leading-snug text-ink">Getting long. A lock screen may cut it off — check it on your phone.</p>
                ) : (
                  <p className="mt-1.5 text-[11px] leading-snug text-muted">This is the lock-screen banner. Short reads best; aim for {targetLength} characters or fewer.</p>
                )}

                <fieldset className="mt-4">
                  <legend className="mb-1.5 text-xs font-semibold text-ink">Where it shows on the pass</legend>
                  {(
                    [
                      ["back", "Back of the pass", "A new line at the top of the back. Nothing on the front changes."],
                      ["front", "Front of the pass", `Replaces the footer line${footerText ? ` (“${footerText}”)` : ""}.`],
                    ] as const
                  ).map(([value, title, hint]) => (
                    <label key={value} className={`mb-2 flex cursor-pointer gap-2.5 rounded-xl border p-3 ${placement === value ? "border-ink" : "border-line"}`}>
                      <input type="radio" name="placement" checked={placement === value} onChange={() => setPlacement(value)} className="mt-0.5" />
                      <span>
                        <span className="block text-sm font-semibold text-ink">{title}</span>
                        <span className="block text-[11px] leading-snug text-muted">{hint}</span>
                      </span>
                    </label>
                  ))}
                </fieldset>
              </section>

              <section className="rounded-2xl border border-line bg-white p-4">
                <h3 className="text-xs font-semibold text-ink">Change where a pass button goes (optional)</h3>
                <p className="mt-0.5 text-[11px] leading-snug text-muted">Taps still go through Campus Run first, so they keep being counted.</p>
                <select value={linkAction} onChange={(e) => setLinkAction(e.target.value)} className={`${inputCls} mt-3`} aria-label="Pass link to change">
                  <option value="">Leave the links as they are</option>
                  {links.map((l) => (
                    <option key={l.action} value={l.action}>
                      {l.label || l.action}
                    </option>
                  ))}
                </select>
                {linkAction && (
                  <>
                    <p className="mt-3 text-[11px] text-muted">
                      Goes to now: <code className="break-all font-mono text-ink/80">{currentLink?.destination ?? "—"}</code>
                    </p>
                    <label className="mt-2 block">
                      <span className="mb-1 block text-[11px] font-semibold text-muted">New address</span>
                      <input value={linkDestination} onChange={(e) => setLinkDestination(e.target.value)} placeholder="https://www.instagram.com/p/…" className={`${inputCls} font-mono text-xs`} />
                    </label>
                    <p className="mt-1.5 text-[11px] leading-snug text-muted">Only your test pass follows the new address until the update is really sent.</p>
                  </>
                )}
              </section>

              <button
                type="button"
                onClick={onSave}
                disabled={Boolean(busy) || !canSave || !dirty}
                className="h-10 w-full rounded-full border border-ink bg-white text-sm font-semibold text-ink hover:bg-fill disabled:border-line disabled:text-muted"
              >
                {dirty ? "Save" : draft ? "Saved" : "Save"}
              </button>

              <section className="rounded-2xl border border-line bg-white p-4">
                <h3 className="text-sm font-semibold text-ink">Send to my phone first</h3>
                {!canTest ? (
                  <p className="mt-1.5 text-xs leading-relaxed text-muted">Apple Wallet signing isn&apos;t configured on this server, so a test pass can&apos;t be made here.</p>
                ) : !testPass ? (
                  <>
                    <p className="mt-1.5 text-xs leading-relaxed text-muted">
                      Make a test pass and add it to your own iPhone. It looks like the real pass, but it is never counted in results and is
                      the only pass a test can reach.
                    </p>
                    <button type="button" onClick={onMakeTestPass} disabled={Boolean(busy)} className="mt-3 h-10 w-full rounded-full bg-ink text-sm font-semibold text-white hover:bg-ink-deep disabled:opacity-40">
                      Make a test pass
                    </button>
                  </>
                ) : (
                  <>
                    <div className="mt-3 flex items-start gap-3">
                      {testPass.qr && (
                        // eslint-disable-next-line @next/next/no-img-element
                        <img src={testPass.qr} alt="QR code for your test pass" className="h-28 w-28 shrink-0 rounded-lg border border-line bg-white p-1" />
                      )}
                      <div className="min-w-0 flex-1 text-xs leading-relaxed text-muted">
                        {testPass.devices > 0 ? (
                          <p className="font-semibold text-emerald-700">
                            ✓ On {testPass.devices} device{testPass.devices === 1 ? "" : "s"} — ready to test.
                          </p>
                        ) : (
                          <>
                            <p className="font-semibold text-ink">Not on a phone yet.</p>
                            <p className="mt-1">Point your iPhone camera at the QR, tap the link, then tap Add.</p>
                          </>
                        )}
                        <button type="button" onClick={() => router.refresh()} className="mt-2 rounded-full border border-line px-2.5 py-1 text-[11px] font-medium text-ink/70 hover:border-ink/30 hover:text-ink">
                          Check again
                        </button>
                        {testPass.showingUpdate && <p className="mt-2">An unsent update is on this pass now.</p>}
                      </div>
                    </div>
                    <button
                      type="button"
                      onClick={() => onTest("send")}
                      disabled={Boolean(busy) || !canSave || testPass.devices === 0}
                      className="mt-3 h-10 w-full rounded-full bg-gold text-sm font-bold text-ink-deep hover:bg-gold-deep disabled:opacity-40"
                    >
                      Send to my phone
                    </button>
                    <div className="mt-2 flex flex-wrap gap-2">
                      {testPass.showingUpdate && (
                        <button type="button" onClick={() => onTest("reset")} disabled={Boolean(busy) || testPass.devices === 0} className="rounded-full border border-line px-3 py-1.5 text-xs font-medium text-ink/80 hover:border-ink/30 disabled:opacity-40">
                          Take it back off
                        </button>
                      )}
                      <button type="button" onClick={onMakeTestPass} disabled={Boolean(busy)} className="rounded-full border border-line px-3 py-1.5 text-xs font-medium text-ink/80 hover:border-ink/30 disabled:opacity-40">
                        Make another test pass
                      </button>
                    </div>
                    <p className="mt-3 text-[11px] leading-snug text-muted">
                      Apple shows a banner only when the wording changes. To see the same wording again, take it back off first.
                      {draft?.tested && !dirty ? " This wording has been sent to a test phone." : ""}
                    </p>
                  </>
                )}
              </section>

              {(busy || note) && (
                <p className={`rounded-2xl border px-4 py-3 text-xs leading-relaxed ${busy ? "border-line bg-white text-ink" : tone[note!.kind]}`} role="status">
                  {busy ?? note!.text}
                </p>
              )}
            </div>
          </div>
        </div>
      )}
    </>
  );
}
