import { motion, useReducedMotion } from "motion/react";
import { useEffect, useId, useRef, useState } from "react";
import { api, money, type PublicVerdict } from "../api";
import { currencySymbol } from "../catalog";
import { perUnit } from "../../shared/geo";
import { getDeviceId } from "../device";
import { ConfidenceBadge, ServLine } from "./Confidence";
import { Mascot } from "./Mascot";
import { ReppoCard } from "./Reppo";

const STAMP: Record<PublicVerdict["label"], string> = {
  fair: "Fair price",
  high: "Too high",
  low: "Suspiciously low",
  uncertain: "Needs more prices",
};

/** With no prices at all the stamp says so; with a few that SERV would not call, it asks for more. */
function stampFor(v: PublicVerdict): string {
  return v.label === "uncertain" && v.confidence === "none" ? "No prices yet" : STAMP[v.label];
}

// One short line per verdict on what each part of the stack did.
const STACK_LINE: Record<PublicVerdict["label"], string> = {
  fair: "Inside the usual range",
  high: "Above the usual range",
  low: "Below the usual range",
  uncertain: "Needs more prices to call it",
};

const FALLBACK_NOTE: Record<string, string> = {
  local: "local figures",
  region: "the regional average",
  zone: "the regional average",
  national: "the national average",
  none: "no figures yet",
};

function RangeRuler({ v, onReport }: { v: PublicVerdict; onReport: () => void }) {
  const reduce = useReducedMotion();
  const fmt = (n: number) => money(n, v.currency, v.locale);
  const thinBand = v.label === "uncertain" && v.low != null && v.high != null && v.mid != null;
  if (v.low == null || v.high == null || v.mid == null) {
    return (
      <div className="range-empty">
        <p className="range-empty-title">No prices yet for this item here; be the first to report one</p>
        <p>No prices were found to compare with, and Ada does not guess one.</p>
        <p className="muted small">Report what you pay and the next person nearby gets a real range.</p>
        <button type="button" className="btn btn-leaf" onClick={onReport}>
          Report a price
        </button>
      </div>
    );
  }
  const lo = Math.min(v.low, v.quote) * 0.9;
  const hi = Math.max(v.high, v.quote) * 1.1;
  const pos = (n: number) => `${((n - lo) / (hi - lo)) * 100}%`;
  return (
    <figure className="ruler" aria-label={`Usual range ${fmt(v.low)} to ${fmt(v.high)}, middle ${fmt(v.mid)}. Your quote ${fmt(v.quote)}.`}>
      <div className="ruler-track" aria-hidden="true">
        <span className="ruler-band" style={{ left: pos(v.low), width: `calc(${pos(v.high)} - ${pos(v.low)})` }} />
        <span className="ruler-mid" style={{ left: pos(v.mid) }} />
        <motion.span
          className={`ruler-needle ${v.label}`}
          initial={reduce ? false : { left: pos(v.mid) }}
          animate={{ left: pos(v.quote) }}
          transition={reduce ? { duration: 0 } : { type: "spring", stiffness: 160, damping: 14, delay: 0.15 }}
        >
          <span className="ruler-needle-label">You</span>
        </motion.span>
      </div>
      <figcaption className="ruler-legend">
        <span>
          <i className="ruler-key ruler-key-band" aria-hidden="true" />
          {thinBand ? "Prices found" : "Usual"} {fmt(v.low)} to {fmt(v.high)}
        </span>
        <span>
          <i className={`ruler-key ruler-key-you ${v.label}`} aria-hidden="true" />
          You {fmt(v.quote)}
        </span>
      </figcaption>
      {thinBand ? (
        <p className="muted small">
          Based on {v.comparables} {v.comparables === 1 ? "price" : "prices"}, too few for SERV to call it. Confirm what you pay to firm this up.
        </p>
      ) : null}
    </figure>
  );
}

export function VerdictSkeleton() {
  return (
    <motion.article className="verdict verdict-loading card" aria-busy="true" initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }}>
      <div className="verdict-head">
        <span className="skeleton skeleton-stamp" />
      </div>
      <span className="skeleton skeleton-line wide" />
      <span className="skeleton skeleton-line" />
      <span className="skeleton skeleton-ruler" />
      <p className="muted">Comparing your quote with dated averages and recent confirmed payments</p>
    </motion.article>
  );
}

export function VerdictCard({
  verdict,
  demo,
  onUpdated,
  showMascot = true,
}: {
  verdict: PublicVerdict;
  demo: boolean;
  onUpdated?: (v: PublicVerdict) => void;
  showMascot?: boolean;
}) {
  const reduce = useReducedMotion();
  const fmt = (n: number) => money(n, verdict.currency, verdict.locale);
  const symbol = currencySymbol(verdict.currency, verdict.locale);
  const ids = useId();
  const [paid, setPaid] = useState(String(verdict.quote));
  const paidRef = useRef<HTMLInputElement | null>(null);
  const [note, setNote] = useState<{ tone: "ok" | "warn"; text: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [confirmed, setConfirmed] = useState(false);
  const pollTimer = useRef<number | null>(null);

  // After a live confirmation, poll the verdict until Reppo finishes (about a minute).
  useEffect(() => {
    if (!confirmed || verdict.demo || verdict.reppo?.state !== "pending") return;
    let tries = 0;
    const tick = async () => {
      tries += 1;
      try {
        const { verdict: next } = await api.verdict(verdict.id);
        onUpdated?.(next);
        if (next.reppo && next.reppo.state !== "pending") return;
      } catch {
        // keep trying quietly
      }
      if (tries < 40) pollTimer.current = window.setTimeout(tick, 5000);
    };
    pollTimer.current = window.setTimeout(tick, 3000);
    return () => {
      if (pollTimer.current) window.clearTimeout(pollTimer.current);
    };
  }, [confirmed, verdict.id, verdict.demo, verdict.reppo?.state, onUpdated]);

  async function send(kind: "paid" | "fair" | "not-fair") {
    const t = paid.replace(/[^\d.,]/g, "");
    const amount = Number(t.replace(/[.,](?=\d{3}(?:\D|$))/g, "").replace(",", "."));
    if (kind === "paid" && (!Number.isFinite(amount) || amount <= 0)) {
      setNote({ tone: "warn", text: `Type the amount you paid, in ${verdict.currency}` });
      return;
    }
    setBusy(true);
    setNote(null);
    try {
      const result = await api.feedback({ verdictId: verdict.id, kind, paid: kind === "paid" ? amount : undefined, deviceId: getDeviceId(), demo });
      const status = result.observation?.status;
      if (status === "rejected" && result.message) setNote({ tone: "warn", text: result.message });
      else if (status === "rejected") setNote({ tone: "warn", text: "This one was not counted: you already confirmed this item here today, or the trust graph rejected it" });
      else if (status === "quarantine") setNote({ tone: "warn", text: "That amount is far from what others paid, so it is on hold until more prices agree" });
      else
        setNote({
          tone: "ok",
          text:
            kind === "paid"
              ? result.reppo?.state === "pending"
                ? "Saved and sent to Reppo. The next person in your area gets a better range"
                : "Saved. The next person in your area gets a better range"
              : "Thanks for the feedback",
        });
      if (kind === "paid") {
        setConfirmed(true);
        if (result.reppo?.state === "pending") {
          const { verdict: next } = await api.verdict(verdict.id);
          onUpdated?.(next);
        }
      }
    } catch (err) {
      setNote({ tone: "warn", text: err instanceof Error ? err.message : "That did not save. Try again" });
    } finally {
      setBusy(false);
    }
  }

  return (
    <motion.article
      className={`verdict card verdict-${verdict.label}`}
      initial={reduce ? false : { y: 24, opacity: 0 }}
      animate={{ y: 0, opacity: 1 }}
      exit={{ opacity: 0 }}
      transition={reduce ? { duration: 0 } : { type: "spring", stiffness: 320, damping: 24 }}
      aria-labelledby={`${ids}-title`}
    >
      <div className="verdict-head">
        <div>
          <motion.p
            className={`stamp stamp-${verdict.label}`}
            initial={reduce ? false : { scale: 1.6, rotate: -14, opacity: 0 }}
            animate={{ scale: 1, rotate: -3, opacity: 1 }}
            transition={reduce ? { duration: 0 } : { type: "spring", stiffness: 500, damping: 18, delay: 0.1 }}
          >
            {stampFor(verdict)}
          </motion.p>
          <ConfidenceBadge confidence={verdict.confidence} reason={verdict.confidenceReason} />
          <h2 id={`${ids}-title`} className="verdict-title">
            <span className="figure">{fmt(verdict.quote)}</span> for {verdict.itemName.toLowerCase()}
          </h2>
          <p className="muted">
            {verdict.areaName === verdict.countryName ? verdict.countryName : `${verdict.areaName}, ${verdict.countryName}`}, {perUnit(verdict.unit)}
          </p>
        </div>
        {showMascot ? <Mascot mood={verdict.label} size={104} label={`Ada reacts: ${stampFor(verdict)}`} /> : null}
      </div>

      <RangeRuler
        v={verdict}
        onReport={() => {
          paidRef.current?.scrollIntoView({ behavior: reduce ? "auto" : "smooth", block: "center" });
          paidRef.current?.focus();
        }}
      />

      <ul className="reasons">
        {verdict.reasons.map((r) => (
          <li key={r}>{r}</li>
        ))}
      </ul>

      <div className="tip">
        <p className="tip-title">Ada's tip</p>
        <p>{verdict.tip}</p>
      </div>

      {verdict.note ? (
        <aside className="ada-note" aria-label="Ada's note">
          <p className="tip-title">Ada's note</p>
          <p>{verdict.note}</p>
          <p className="ada-note-foot">The verdict above still follows the price range.</p>
        </aside>
      ) : null}

      <p className="stack-line">
        <span>{verdict.label === "uncertain" && verdict.confidence === "none" ? "No prices to compare with" : STACK_LINE[verdict.label]}</span>
        <span aria-hidden="true">·</span>
        <span>Prices gathered by Fair Price engine</span>
        <span aria-hidden="true">·</span>
        <span>{verdict.reppo?.state === "checked" ? `Judged by Reppo, ${Math.round(verdict.reppo.score ?? 0)}/100` : "Reppo judges it once you confirm"}</span>
      </p>

      <ServLine executor={verdict.executor} runId={verdict.graphRunId} demo={verdict.demo} />

      <details className="evidence">
        <summary>Where this range comes from</summary>
        <ul>
          <li>
            Based on {verdict.officialCount} official figure{verdict.officialCount === 1 ? "" : "s"} and {verdict.observationCount} confirmed payment
            {verdict.observationCount === 1 ? "" : "s"}, using {FALLBACK_NOTE[verdict.fallback] ?? verdict.fallback}
          </li>
          {verdict.quotes.map((q) => (
            <li key={q}>{q}</li>
          ))}
          <li>
            {verdict.executor === "serv"
              ? "Verdict, confidence, explanation and tip come from the hosted SERV graph. The Fair Price engine only gathers the prices it reads"
              : verdict.demo
                ? "Demo mode: the local graph answered from seeded data, with no SERV call"
                : "SERV graph was unavailable, so the local fallback answered from the Fair Price engine's range"}
          </li>
        </ul>
      </details>

      <section className="confirm" aria-labelledby={`${ids}-confirm`}>
        <h3 id={`${ids}-confirm`}>Did you buy it</h3>
        <div className="confirm-row">
          <div className="money-input">
            <span aria-hidden="true">{symbol}</span>
            <input
              aria-label={`Amount you paid, in ${verdict.currency}`}
              ref={paidRef}
              inputMode="decimal"
              value={paid}
              onChange={(e) => setPaid(e.target.value)}
              disabled={busy || confirmed}
            />
          </div>
          <button type="button" className="btn btn-leaf" disabled={busy || confirmed} onClick={() => void send("paid")}>
            I paid this
          </button>
        </div>
        {!confirmed ? (
          <div className="quiet-actions">
            <span className="muted">Or just tell Ada:</span>
            <button type="button" className="link-btn" disabled={busy} onClick={() => void send("fair")}>
              Looks fair
            </button>
            <button type="button" className="link-btn" disabled={busy} onClick={() => void send("not-fair")}>
              Looks off
            </button>
          </div>
        ) : null}
        {note ? (
          <p className={`note note-${note.tone}`} role="status">
            {note.text}
          </p>
        ) : null}
      </section>

      <ReppoCard reppo={verdict.reppo} confirmed={confirmed} demo={verdict.demo} />
    </motion.article>
  );
}
