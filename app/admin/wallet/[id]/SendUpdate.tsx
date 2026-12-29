"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";

type LinkRow = { action: string; label: string | null; destination: string };
export type UpdateItem = {
  id: string;
  label: string;
  status: "draft" | "standby" | "sending" | "sent";
  message: string;
  placement: "back" | "front";
  linkAction: string | null;
  linkDestination: string | null;
  tested: boolean;
  staged: boolean; // carries its own copy of the pass design
  stale: boolean; // the live pass changed after that copy was taken
  noBanner: boolean; // its message is already what the live pass says: no banner would show
  when: string; // last edited, or sent
  audience: number | null;
  pushOk: number | null;
  pushFailed: number | null;
  pushGone: number | null;
};
type TestPass = {
  serial: string;
  url: string;
  qr: string | null;
  status: "created" | "added" | "removed";
  devices: number;
  showing: string | null;
  daysLeft: number; // a test pass stops working after a set number of days
};
type Device = { device: string; status: number | null; reason: string | null };
type Outcome = { ok: number; gone: number; failed: number; devices?: Device[] | number; noBanner?: boolean; passes?: number; audience?: number };
type Note = { kind: "ok" | "warn" | "err"; text: string };

const tone = { ok: "border-emerald-200 bg-emerald-50 text-emerald-800", warn: "border-gold bg-gold/15 text-ink", err: "border-red-200 bg-red-50 text-red-800" };
const inputCls = "h-10 w-full rounded-lg border border-line bg-white px-3 text-sm text-ink outline-none placeholder:text-muted/60 focus:border-ink/40";
const smallBtn = "rounded-full border border-line px-3 py-1.5 text-xs font-medium text-ink/80 hover:border-ink/30 disabled:opacity-40";
const STATUS = {
  draft: ["Draft", "bg-fill text-ink"],
  standby: ["Standby", "bg-gold/30 text-ink"],
  sending: ["Sending…", "bg-sky-50 text-sky-800"],
  sent: ["Sent", "bg-emerald-50 text-emerald-700"],
} as const;

/**
 * The "Send update" button and its panel: a campaign's queue of updates. Each one can
 * carry a banner message and its own staged copy of the pass; can be sent to the
 * operator's test pass; and can be locked into Standby, ready to push.
 *
 * While `liveSending` is false (Test mode) nothing here can reach a pass holder or
 * change the live pass: pushing is switched off in the server's code, not just hidden.
 */
export default function SendUpdate({
  campaignId,
  links,
  updates,
  testPasses,
  canTest,
  footerText,
  targetLength,
  maxLength,
  liveSending,
  audience,
  initialUpdateId,
}: {
  campaignId: string;
  links: LinkRow[];
  updates: UpdateItem[];
  testPasses: TestPass[];
  canTest: boolean;
  footerText: string;
  targetLength: number;
  maxLength: number;
  liveSending: boolean;
  audience: number;
  initialUpdateId: string | null;
}) {
  const router = useRouter();
  const startOn = updates.some((u) => u.id === initialUpdateId) ? initialUpdateId : null;
  const [open, setOpen] = useState(Boolean(startOn));
  const [selectedId, setSelectedId] = useState<string | null>(startOn);
  const [busy, setBusy] = useState<string | null>(null);
  const [note, setNote] = useState<Note | null>(null);

  const selected = updates.find((u) => u.id === selectedId) ?? null;
  // The pass you'd test on: the newest one that hasn't been removed from Wallet.
  const testPass = testPasses.find((p) => p.status !== "removed") ?? null;
  // Every test pass that is on a phone right now — yours and, say, a teammate's.
  const onPhones = testPasses.filter((p) => p.status !== "removed" && p.devices > 0).length;

  async function call(path: string, method: string, body?: unknown) {
    const res = await fetch(`/api/admin/wallet/campaigns/${campaignId}/${path}`, {
      method,
      headers: body ? { "Content-Type": "application/json" } : undefined,
      body: body ? JSON.stringify(body) : undefined,
    });
    const json = (await res.json().catch(() => ({}))) as { ok?: boolean; error?: string; code?: string; id?: string; result?: Outcome };
    return { ok: res.ok && json.ok === true, error: json.error, code: json.code, id: json.id, result: json.result };
  }

  /** Run one action with the busy line shown, then reload what the server knows. */
  async function run(label: string, action: () => Promise<Note | null>) {
    if (busy) return;
    setBusy(label);
    setNote(null);
    try {
      setNote(await action());
    } catch {
      setNote({ kind: "err", text: "Something went wrong. Nothing was sent." });
    }
    router.refresh();
    setBusy(null);
  }

  const newUpdate = () =>
    run("Starting a new update…", async () => {
      const res = await call("updates", "POST", {});
      if (!res.ok || !res.id) return { kind: "err", text: res.error ?? "Couldn't start a new update." };
      setSelectedId(res.id);
      return null;
    });

  const makeTestPass = () =>
    run("Making a test pass…", async () => {
      const res = await call("test-pass", "POST");
      return res.ok ? null : { kind: "err", text: res.error ?? "Couldn't make a test pass." };
    });

  function describeTest(outcome: Outcome, sent: boolean): Note {
    const devices = Array.isArray(outcome.devices) ? outcome.devices : [];
    const problems = devices
      .filter((d) => d.status !== 200)
      .map((d) => `…${d.device}: ${d.reason ?? (d.status ? `Apple answered ${d.status}` : "no answer")}`)
      .join(" · ");
    if (outcome.ok === 0) return { kind: "err", text: `Apple didn't accept the push, so the phone wasn't told. ${problems}` };
    const phones = `${outcome.ok} phone${outcome.ok === 1 ? "" : "s"}`;
    if (!sent) return { kind: "ok", text: `Taken back off — the test pass returns to the live pass. Apple accepted it for ${phones}.${problems ? ` ${problems}` : ""}` };
    if (outcome.noBanner) {
      return {
        kind: "warn",
        text: `Apple accepted it for ${phones}, but the test pass already said exactly this in the same place, so no banner will show. To see the banner, take it back off first, then send again.`,
      };
    }
    const where = (outcome.passes ?? 1) > 1 ? ` across ${outcome.passes} test passes` : "";
    return { kind: "ok", text: `Apple accepted it for ${phones}${where}. Check the lock screen, then open the pass: front, back and links.${problems ? ` ${problems}` : ""}` };
  }

  const sendTest = (updateId: string, action: "send" | "send-all" | "reset", before?: () => Promise<boolean>) =>
    run(action === "send" ? "Sending to your phone…" : action === "send-all" ? "Sending to every test pass…" : "Taking it back off…", async () => {
      if (!testPass) return null;
      if (before && !(await before())) return { kind: "err", text: "Couldn't save your changes, so nothing was sent." };
      const res = await call(`updates/${updateId}/test`, "POST", action === "send-all" ? { action } : { serial: testPass.serial, action });
      return res.ok && res.result ? describeTest(res.result, action !== "reset") : { kind: "err", text: res.error ?? "Something went wrong. Nothing was sent." };
    });

  const setState = (
    updateId: string,
    action: "lock" | "unlock" | "discard" | "clear-pass",
    done: string,
    after?: () => void,
    allowNoBanner?: boolean,
  ) =>
    run("Working…", async () => {
      const res = await call(`updates/${updateId}/state`, "POST", allowNoBanner ? { action, allowNoBanner: true } : { action });
      if (!res.ok) return { kind: "err", text: res.error ?? "That didn't work." };
      after?.();
      return { kind: "ok", text: done };
    });

  const push = (updateId: string, allowNoBanner: boolean) =>
    run("Pushing to pass holders…", async () => {
      const res = await call(`updates/${updateId}/push`, "POST", allowNoBanner ? { allowNoBanner: true } : {});
      if (!res.ok || !res.result) return { kind: "err", text: res.error ?? "The push didn't go out." };
      const r = res.result;
      return {
        kind: r.failed ? "warn" : "ok",
        text: `Pushed to ${r.audience ?? 0} ${r.audience === 1 ? "person" : "people"}. Apple accepted ${r.ok} device${r.ok === 1 ? "" : "s"}${r.gone ? `, ${r.gone} no longer valid` : ""}${r.failed ? `, ${r.failed} failed` : ""}.`,
      };
    });

  const testBlock = (update: UpdateItem, before?: () => Promise<boolean>, blocked?: string | null) => (
    <section className="rounded-2xl border border-line bg-white p-4">
      <h3 className="text-sm font-semibold text-ink">Send to my phone</h3>
      {!canTest ? (
        <p className="mt-1.5 text-xs leading-relaxed text-muted">Apple Wallet signing isn&apos;t configured on this server, so a test pass can&apos;t be made here.</p>
      ) : !testPass ? (
        <>
          <p className="mt-1.5 text-xs leading-relaxed text-muted">
            Make a test pass and add it to your own iPhone. It looks like the real pass, but it is never counted in results and is the only
            pass a test can reach.
          </p>
          <button type="button" onClick={makeTestPass} disabled={Boolean(busy)} className="mt-3 h-10 w-full rounded-full bg-ink text-sm font-semibold text-white hover:bg-ink-deep disabled:opacity-40">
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
              <p className="mt-2">
                {testPass.showing
                  ? `Showing now: ${testPass.showing === update.id ? "this update" : `“${updates.find((u) => u.id === testPass.showing)?.label ?? "another update"}”`}.`
                  : "Showing now: the live pass."}
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={() => sendTest(update.id, "send", before)}
            disabled={Boolean(busy) || Boolean(blocked) || testPass.devices === 0}
            className="mt-3 h-10 w-full rounded-full bg-gold text-sm font-bold text-ink-deep hover:bg-gold-deep disabled:opacity-40"
          >
            Send this update to my phone
          </button>
          {blocked && <p className="mt-1.5 text-[11px] leading-snug text-muted">{blocked}</p>}
          <div className="mt-2 flex flex-wrap gap-2">
            {testPass.showing && (
              <button type="button" onClick={() => sendTest(update.id, "reset")} disabled={Boolean(busy) || testPass.devices === 0} className={smallBtn}>
                Take it back off
              </button>
            )}
            {onPhones > 1 && (
              <button type="button" onClick={() => sendTest(update.id, "send-all", before)} disabled={Boolean(busy) || Boolean(blocked)} className={smallBtn}>
                Send test push to all {onPhones} test passes
              </button>
            )}
            <button type="button" onClick={makeTestPass} disabled={Boolean(busy)} className={smallBtn}>
              Make another test pass
            </button>
          </div>
          <p className="mt-3 text-[11px] leading-snug text-muted">
            Your test pass changes to exactly this update: its pass design, links and banner. Apple shows a banner only when the message
            changes — to see the same one again, take it back off first. A test push only ever goes to test passes.{" "}
            {testPass.daysLeft > 1 ? `This test pass works for ${testPass.daysLeft} more days.` : "This test pass stops working within a day — make another."}
          </p>
        </>
      )}
    </section>
  );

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
            <div className="sticky top-0 z-10 flex items-center justify-between gap-2 border-b border-line bg-white px-5 py-4">
              <div className="flex min-w-0 items-center gap-2">
                {selected && (
                  <button type="button" onClick={() => { setSelectedId(null); setNote(null); }} className="rounded-full border border-line px-2.5 py-1 text-xs font-medium text-ink/70 hover:border-ink/30 hover:text-ink">
                    ← All updates
                  </button>
                )}
                <h2 className="truncate font-display text-lg font-bold text-ink">{selected ? selected.label : "Send update"}</h2>
              </div>
              <button type="button" onClick={() => setOpen(false)} className="rounded-full border border-line px-3 py-1 text-xs font-medium text-ink/70 hover:border-ink/30 hover:text-ink">
                Close
              </button>
            </div>

            <div className="space-y-4 p-5">
              {liveSending && (
                <p className="rounded-2xl border border-gold bg-gold/10 px-4 py-3 text-xs leading-relaxed text-ink">
                  <span className="font-semibold">Live.</span>{" "}
                  Drafts, tests and Standby still reach no one. Pushing an update from Standby sends it to everyone holding this pass and
                  makes it the live pass — once, and it can&apos;t be undone.
                </p>
              )}
              {!liveSending && (
                <p className="rounded-2xl border border-line bg-white px-4 py-3 text-xs leading-relaxed text-ink">
                  <span className="font-semibold">Test mode.</span>{" "}
                  Write updates, stage pass changes, try them on your own phone and line them up in Standby. Sending to pass holders isn&apos;t
                  switched on — nothing here can reach them or change the live pass.
                </p>
              )}

              {!selected && (
                <>
                  <button type="button" onClick={newUpdate} disabled={Boolean(busy)} className="h-10 w-full rounded-full bg-ink text-sm font-semibold text-white hover:bg-ink-deep disabled:opacity-40">
                    + New update
                  </button>
                  {updates.length === 0 ? (
                    <p className="rounded-2xl border border-dashed border-line bg-white px-4 py-8 text-center text-sm text-muted">No updates yet.</p>
                  ) : (
                    (["standby", "sending", "draft", "sent"] as const).map((status) => {
                      const group = updates.filter((u) => u.status === status);
                      if (group.length === 0) return null;
                      return (
                        <section key={status}>
                          <h3 className="mb-2 text-xs font-semibold text-muted">
                            {status === "standby" ? "Standby — locked and ready to push" : status === "draft" ? "Drafts" : status === "sent" ? "Sent" : "Sending"}
                          </h3>
                          <ul className="space-y-2">
                            {group.map((u) => (
                              <li key={u.id}>
                                <button type="button" onClick={() => { setSelectedId(u.id); setNote(null); }} className="block w-full rounded-2xl border border-line bg-white p-3 text-left hover:border-ink/30">
                                  <div className="flex items-center justify-between gap-2">
                                    <span className="truncate text-sm font-semibold text-ink">{u.label}</span>
                                    <span className={`shrink-0 rounded-full px-2 py-0.5 text-[10px] font-semibold ${STATUS[u.status][1]}`}>{STATUS[u.status][0]}</span>
                                  </div>
                                  <p className="mt-1 truncate text-xs text-ink/80">{u.message ? `“${u.message}”` : "No banner — pass changes only"}</p>
                                  <p className="mt-1 text-[11px] text-muted">
                                    {[
                                      u.staged ? "own pass design" : null,
                                      u.linkAction ? "link change" : null,
                                      u.status === "sent" ? `sent ${u.when} to ${u.audience ?? 0}` : u.tested ? "tested on a phone" : "not tested yet",
                                    ]
                                      .filter(Boolean)
                                      .join(" · ")}
                                  </p>
                                </button>
                              </li>
                            ))}
                          </ul>
                        </section>
                      );
                    })
                  )}
                </>
              )}

              {selected?.status === "draft" && (
                <DraftEditor
                  key={selected.id}
                  campaignId={campaignId}
                  update={selected}
                  links={links}
                  footerText={footerText}
                  targetLength={targetLength}
                  maxLength={maxLength}
                  busy={Boolean(busy)}
                  save={async (body) => {
                    const res = await call(`updates/${selected.id}`, "PATCH", body);
                    if (!res.ok) setNote({ kind: "err", text: res.error ? `Couldn't save: ${res.error}.` : "Couldn't save." });
                    return res.ok;
                  }}
                  onSaved={() => run("Saving…", async () => ({ kind: "ok", text: "Saved. Nothing has been sent to anyone." }))}
                  onLock={(allowNoBanner) => setState(selected.id, "lock", "Locked into Standby. It's ready to push; nothing has been sent.", undefined, allowNoBanner)}
                  onDiscard={() => {
                    if (!window.confirm(`Discard “${selected.label}”? This can't be undone.`)) return;
                    setState(selected.id, "discard", "Discarded.", () => setSelectedId(null));
                  }}
                  onClearPass={() => {
                    if (!window.confirm("Remove this update's pass changes? Its banner message is kept.")) return;
                    setState(selected.id, "clear-pass", "Pass changes removed. This update now changes only the banner.");
                  }}
                  renderTest={testBlock}
                />
              )}

              {selected && selected.status !== "draft" && (
                <>
                  <section className="rounded-2xl border border-line bg-white p-4 text-sm text-ink">
                    <div className="flex items-center justify-between gap-2">
                      <span className={`rounded-full px-2 py-0.5 text-[10px] font-semibold ${STATUS[selected.status][1]}`}>{STATUS[selected.status][0]}</span>
                      <span className="text-[11px] text-muted">{selected.status === "sent" ? `sent ${selected.when}` : `locked · last changed ${selected.when}`}</span>
                    </div>
                    <dl className="mt-3 space-y-2 text-xs">
                      <Row label="Banner">{selected.message ? `“${selected.message}”` : "None — a silent update"}</Row>
                      {selected.message && <Row label="Shows on">{selected.placement === "front" ? "Front of the pass (replaces the footer line)" : "Back of the pass (new line at the top)"}</Row>}
                      <Row label="Pass design">{selected.staged ? "Its own staged pass replaces the live pass" : "Unchanged"}</Row>
                      {selected.linkAction && (
                        <Row label="Link">
                          {links.find((l) => l.action === selected.linkAction)?.label ?? selected.linkAction} → <code className="break-all font-mono">{selected.linkDestination}</code>
                        </Row>
                      )}
                      {selected.status === "sent" && (
                        <Row label="Went to">
                          {selected.audience ?? 0} {selected.audience === 1 ? "person" : "people"} · Apple accepted {selected.pushOk ?? 0} device{selected.pushOk === 1 ? "" : "s"}
                          {selected.pushGone ? ` · ${selected.pushGone} no longer valid` : ""}
                          {selected.pushFailed ? ` · ${selected.pushFailed} failed` : ""}
                        </Row>
                      )}
                    </dl>
                    {selected.status === "standby" && selected.noBanner && (
                      <p className="mt-3 rounded-xl bg-gold/15 px-3 py-2 text-[11px] leading-snug text-ink">
                        The live pass already says exactly this, in the same place. Pushing it would update passes with no lock-screen banner.
                        Unlock it to change the wording.
                      </p>
                    )}
                    {selected.status === "standby" && selected.staged && selected.stale && (
                      <p className="mt-3 rounded-xl bg-gold/15 px-3 py-2 text-[11px] leading-snug text-ink">
                        The live pass has changed since this update&apos;s pass was staged. Pushing it would replace the live pass with this staged
                        version.
                      </p>
                    )}
                  </section>

                  {selected.status === "standby" && (
                    <>
                      {testBlock(selected)}
                      <section className="rounded-2xl border border-line bg-white p-4">
                        <h3 className="text-sm font-semibold text-ink">Push to pass holders</h3>
                        {liveSending ? (
                          <PushConfirm audience={audience} update={selected} busy={Boolean(busy)} onPush={(allowNoBanner) => push(selected.id, allowNoBanner)} />
                        ) : (
                          <>
                            <p className="mt-1.5 text-xs leading-relaxed text-muted">
                              Not switched on yet (Test mode). When it is, one press here makes this update&apos;s pass the live pass and notifies{" "}
                              <span className="font-semibold text-ink">{audience}</span> {audience === 1 ? "person" : "people"}.
                            </p>
                            <button type="button" disabled className="mt-3 h-10 w-full cursor-not-allowed rounded-full bg-line text-sm font-semibold text-muted">
                              Push now — not switched on
                            </button>
                          </>
                        )}
                      </section>
                      <div className="flex flex-wrap gap-2">
                        <button type="button" disabled={Boolean(busy)} onClick={() => setState(selected.id, "unlock", "Unlocked. It's a draft again and needs testing on a phone before it can go back to Standby.")} className={smallBtn}>
                          Unlock to edit
                        </button>
                        <button
                          type="button"
                          disabled={Boolean(busy)}
                          onClick={() => {
                            if (!window.confirm(`Discard “${selected.label}”? This can't be undone.`)) return;
                            setState(selected.id, "discard", "Discarded.", () => setSelectedId(null));
                          }}
                          className={smallBtn}
                        >
                          Discard
                        </button>
                      </div>
                    </>
                  )}
                </>
              )}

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

function Row({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="flex gap-3">
      <dt className="w-20 shrink-0 font-semibold text-muted">{label}</dt>
      <dd className="min-w-0 flex-1 text-ink">{children}</dd>
    </div>
  );
}

/**
 * Shown when an update's banner message is already what the live pass says. Apple only
 * announces a change, so the update would arrive silently — the operator has to say
 * that is what they want before it can be locked or pushed.
 */
function NoBannerWarning({ checked, onChange, verb }: { checked: boolean; onChange: (v: boolean) => void; verb: string }) {
  return (
    <div className="mt-3 rounded-xl bg-gold/15 px-3 py-2 text-[11px] leading-snug text-ink">
      <p>
        <span className="font-semibold">No banner would show.</span>{" "}
        The live pass already says exactly this, in the same place, and Apple only shows a banner when the text changes. Change the
        wording to get a banner.
      </p>
      <label className="mt-2 flex cursor-pointer items-start gap-2">
        <input type="checkbox" checked={checked} onChange={(e) => onChange(e.target.checked)} className="mt-0.5" />
        <span>{verb} anyway, without a banner.</span>
      </label>
    </div>
  );
}

/** The final confirmation. Only reachable when live sending is switched on. */
function PushConfirm({ audience, update, busy, onPush }: { audience: number; update: UpdateItem; busy: boolean; onPush: (allowNoBanner: boolean) => void }) {
  const [confirming, setConfirming] = useState(false);
  const [allowNoBanner, setAllowNoBanner] = useState(false);
  if (!confirming) {
    return (
      <button type="button" disabled={busy} onClick={() => setConfirming(true)} className="mt-3 h-10 w-full rounded-full bg-gold text-sm font-bold text-ink-deep hover:bg-gold-deep disabled:opacity-40">
        Push now…
      </button>
    );
  }
  return (
    <div className="mt-3 rounded-xl border border-ink p-3">
      <p className="text-sm font-semibold text-ink">
        {update.noBanner || !update.message
          ? `This will update the pass for ${audience} ${audience === 1 ? "person" : "people"}, with no banner.`
          : `This will notify ${audience} ${audience === 1 ? "person" : "people"}.`}
      </p>
      {update.noBanner && <NoBannerWarning checked={allowNoBanner} onChange={setAllowNoBanner} verb="Push it" />}
      <p className="mt-1 text-xs leading-relaxed text-muted">
        {update.message ? `Banner: “${update.message}”. ` : "No banner — a silent update. "}
        {update.staged ? "The staged pass becomes the live pass. " : ""}
        It can&apos;t be undone or sent twice.
      </p>
      <div className="mt-3 flex gap-2">
        <button
          type="button"
          disabled={busy || (update.noBanner && !allowNoBanner)}
          onClick={() => onPush(allowNoBanner)}
          className="h-9 flex-1 rounded-full bg-gold text-sm font-bold text-ink-deep hover:bg-gold-deep disabled:opacity-40"
        >
          Send
        </button>
        <button type="button" disabled={busy} onClick={() => setConfirming(false)} className="h-9 flex-1 rounded-full border border-line text-sm font-medium text-ink">
          Cancel
        </button>
      </div>
    </div>
  );
}

/** Editing one draft: name, banner, placement, pass design, quick link swap. */
function DraftEditor({
  campaignId,
  update,
  links,
  footerText,
  targetLength,
  maxLength,
  busy,
  save,
  onSaved,
  onLock,
  onDiscard,
  onClearPass,
  renderTest,
}: {
  campaignId: string;
  update: UpdateItem;
  links: LinkRow[];
  footerText: string;
  targetLength: number;
  maxLength: number;
  busy: boolean;
  save: (body: unknown) => Promise<boolean>;
  onSaved: () => void;
  onLock: (allowNoBanner: boolean) => void;
  onDiscard: () => void;
  onClearPass: () => void;
  renderTest: (update: UpdateItem, before?: () => Promise<boolean>, blocked?: string | null) => React.ReactNode;
}) {
  const router = useRouter();
  const [label, setLabel] = useState(update.label);
  const [message, setMessage] = useState(update.message);
  const [placement, setPlacement] = useState<"back" | "front">(update.placement);
  const [linkAction, setLinkAction] = useState(update.linkAction ?? "");
  const [linkDestination, setLinkDestination] = useState(update.linkDestination ?? "");
  const [allowNoBanner, setAllowNoBanner] = useState(false);

  const text = message.replace(/\s+/g, " ").trim();
  const dirty =
    label.trim() !== update.label ||
    text !== update.message ||
    placement !== update.placement ||
    linkAction !== (update.linkAction ?? "") ||
    linkDestination.trim() !== (update.linkDestination ?? "");
  const linkHalfDone = Boolean(linkAction) !== Boolean(linkDestination.trim());
  const valid = text.length <= maxLength && !linkHalfDone && label.trim().length > 0;
  const hasContent = text.length > 0 || update.staged || Boolean(linkAction && linkDestination.trim());
  const currentLink = links.find((l) => l.action === linkAction);

  const body = () => ({
    label: label.trim(),
    message: text,
    placement,
    linkAction: update.staged ? null : linkAction || null,
    linkDestination: update.staged ? null : linkDestination.trim() || null,
  });
  /** Save if anything changed. Resolves false if the save failed. */
  const saveIfDirty = async () => (dirty ? save(body()) : true);

  return (
    <>
      <section className="rounded-2xl border border-line bg-white p-4">
        <label className="block">
          <span className="mb-1 block text-xs font-semibold text-ink">Name (only you see this)</span>
          <input value={label} onChange={(e) => setLabel(e.target.value)} maxLength={60} placeholder="Instagram post" className={inputCls} />
        </label>

        <label className="mt-4 block">
          <span className="mb-1 flex items-baseline justify-between text-xs font-semibold text-ink">
            Banner message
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
        ) : text.length === 0 ? (
          <p className="mt-1.5 text-[11px] leading-snug text-muted">The lock-screen banner. Leave it empty for a silent update that only changes the pass.</p>
        ) : (
          <p className="mt-1.5 text-[11px] leading-snug text-muted">The lock-screen banner. Short reads best; aim for {targetLength} characters or fewer.</p>
        )}

        {text.length > 0 && (
          <fieldset className="mt-4">
            <legend className="mb-1.5 text-xs font-semibold text-ink">Where the message shows on the pass</legend>
            {(
              [
                ["back", "Back of the pass", "A new line at the top of the back. Nothing on the front changes."],
                ["front", "Front of the pass", `Replaces the footer line${!update.staged && footerText ? ` (“${footerText}”)` : ""}.`],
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
        )}
      </section>

      <section className="rounded-2xl border border-line bg-white p-4">
        <h3 className="text-xs font-semibold text-ink">The pass itself</h3>
        {update.staged ? (
          <>
            <p className="mt-1 text-[11px] leading-snug text-muted">
              This update has its own staged copy of the pass — artwork, colours, wording, terms and links. The live pass is untouched until
              this update is pushed.
            </p>
            {update.stale && (
              <p className="mt-2 rounded-xl bg-gold/15 px-3 py-2 text-[11px] leading-snug text-ink">
                The live pass has changed since this copy was taken. Pushing this update would replace the live pass with this staged version.
              </p>
            )}
          </>
        ) : (
          <p className="mt-1 text-[11px] leading-snug text-muted">
            Unchanged for now. Open the designer to stage changes to the artwork, colours, wording, terms or links as part of this update —
            the live pass stays as it is.
          </p>
        )}
        <div className="mt-3 flex flex-wrap gap-2">
          <button
            type="button"
            disabled={busy || !valid}
            onClick={async () => {
              if (await saveIfDirty()) router.push(`/admin/wallet/${campaignId}/updates/${update.id}/design`);
            }}
            className="rounded-full bg-ink px-4 py-2 text-xs font-semibold text-white hover:bg-ink-deep disabled:opacity-40"
          >
            {update.staged ? "Edit the staged pass" : "Edit the pass for this update"}
          </button>
          {update.staged && (
            <button type="button" disabled={busy} onClick={onClearPass} className={smallBtn}>
              Remove pass changes
            </button>
          )}
        </div>
      </section>

      {!update.staged && (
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
              <p className="mt-1.5 text-[11px] leading-snug text-muted">Only your test pass follows the new address until the update is pushed.</p>
            </>
          )}
        </section>
      )}

      <button
        type="button"
        onClick={async () => {
          if (await save(body())) onSaved();
        }}
        disabled={busy || !valid || !dirty}
        className="h-10 w-full rounded-full border border-ink bg-white text-sm font-semibold text-ink hover:bg-fill disabled:border-line disabled:text-muted"
      >
        {dirty ? "Save" : "Saved"}
      </button>

      {renderTest(update, saveIfDirty, !valid ? "Fix the fields above first." : !hasContent ? "Add a banner message or pass changes first." : null)}

      <section className="rounded-2xl border border-line bg-white p-4">
        <h3 className="text-sm font-semibold text-ink">Lock into Standby</h3>
        <p className="mt-1.5 text-xs leading-relaxed text-muted">
          Standby is read-only: the update sits ready to push, exactly as you tested it. Editing it later means unlocking and testing again.
        </p>
        {update.noBanner && !dirty && <NoBannerWarning checked={allowNoBanner} onChange={setAllowNoBanner} verb="Lock it" />}
        <button
          type="button"
          onClick={() => onLock(allowNoBanner)}
          disabled={busy || dirty || !update.tested || !hasContent || (update.noBanner && !allowNoBanner)}
          className="mt-3 h-10 w-full rounded-full bg-ink text-sm font-semibold text-white hover:bg-ink-deep disabled:opacity-40"
        >
          Lock into Standby
        </button>
        <p className="mt-1.5 text-[11px] leading-snug text-muted">
          {dirty
            ? "Save and test your changes first."
            : update.tested
              ? "✓ Tested on a phone in this exact form."
              : "Send it to your phone first — only a tested update can be locked."}
        </p>
      </section>

      <button type="button" disabled={busy} onClick={onDiscard} className={smallBtn}>
        Discard this update
      </button>
    </>
  );
}
