import { motion, useReducedMotion } from "motion/react";
import { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import type { ReppoBadge } from "../api";

export const DECISION_WORD: Record<string, string> = { accept: "Accepted", reject: "Not accepted" };
export const ROUTE_WORD: Record<string, string> = { ship: "Ship: good to use", review: "Review: worth a human look", block: "Block: do not use" };
export const EFFECT_WORD: Record<string, string> = { boosted: "Counts 15% more", unchanged: "Normal weight kept", reduced: "Counts half as much" };

export function ReppoMark({ size = 18 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round">
      <path d="M12 3l7 3v6c0 4-3 7-7 9c-4-2-7-5-7-9V6z" />
      <path d="M8.5 12l2.5 2.5l4.5-5" />
    </svg>
  );
}

export function scoreTone(score: number | null, decision?: string | null): "good" | "mid" | "low" {
  if (decision === "reject" || (score != null && score < 60)) return "low";
  if (score != null && score >= 85) return "good";
  return "mid";
}

/** Big round score sticker, the visual anchor of every Reppo result. */
export function ScoreStamp({ score, decision, size = "lg" }: { score: number | null; decision?: string | null; size?: "lg" | "sm" }) {
  const reduce = useReducedMotion();
  const tone = scoreTone(score, decision);
  return (
    <motion.div
      className={`score-stamp score-${tone} score-${size}`}
      role="img"
      aria-label={score != null ? `Reppo score ${Math.round(score)} out of 100` : "Reppo score pending"}
      initial={reduce ? false : { scale: 0.4, rotate: -20, opacity: 0 }}
      animate={{ scale: 1, rotate: -4, opacity: 1 }}
      transition={reduce ? { duration: 0 } : { type: "spring", stiffness: 420, damping: 16 }}
    >
      <span className="score-num figure">{score != null ? Math.round(score) : "?"}</span>
      <span className="score-of">/100</span>
    </motion.div>
  );
}

export function RubricBars({ rubric }: { rubric: Record<string, number> | null }) {
  if (!rubric || Object.keys(rubric).length === 0) return null;
  return (
    <ul className="rubric" aria-label="Reppo rubric scores">
      {Object.entries(rubric).map(([k, v]) => (
        <li key={k}>
          <span className="rubric-name">{k.replace(/_/g, " ")}</span>
          <span className="rubric-bar" aria-hidden="true">
            <span className={`rubric-fill score-${scoreTone(v)}`} style={{ width: `${Math.max(0, Math.min(100, v))}%` }} />
          </span>
          <span className="rubric-val figure">{v}</span>
        </li>
      ))}
    </ul>
  );
}

/** Before and after weight of the confirmation Reppo scored, drawn as two bars. */
export function TrustShift({ before, after, effect }: { before: number | null; after: number | null; effect: string | null }) {
  if (before == null || after == null) return null;
  const max = Math.max(1.2, before, after);
  const pct = (n: number) => `${Math.round((n / max) * 100)}%`;
  const fmt = (n: number) => n.toFixed(2);
  return (
    <div className="trust-shift" aria-label={`Weight of this confirmation: ${fmt(before)} before Reppo, ${fmt(after)} after`}>
      <div className="trust-row">
        <span className="trust-label">Before Reppo</span>
        <span className="trust-bar" aria-hidden="true">
          <span className="trust-fill trust-before" style={{ width: pct(before) }} />
        </span>
        <span className="figure">{fmt(before)}</span>
      </div>
      <div className="trust-row">
        <span className="trust-label">After Reppo</span>
        <span className="trust-bar" aria-hidden="true">
          <span className={`trust-fill trust-${effect ?? "unchanged"}`} style={{ width: pct(after) }} />
        </span>
        <span className="figure">{fmt(after)}</span>
      </div>
    </div>
  );
}

function useElapsed(since: string | null, running: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!running) return;
    const t = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(t);
  }, [running]);
  if (!since) return 0;
  return Math.max(0, Math.round((now - Date.parse(since)) / 1000));
}

export function ReppoCard({ reppo, confirmed, demo }: { reppo: ReppoBadge | null; confirmed: boolean; demo: boolean }) {
  const elapsed = useElapsed(reppo?.submittedAt ?? null, reppo?.state === "pending");

  if (!reppo) {
    if (demo) return null;
    return (
      <aside className="reppo-card reppo-card-idle" aria-label="Reppo">
        <p className="reppo-kicker">
          <ReppoMark /> Reppo, the independent judge
        </p>
        <p>
          {confirmed
            ? "Your confirmation is saved. Reppo scores live checks once they pass the duplicate and outlier checks."
            : "Confirm what you paid above and Reppo's panel of evaluators scores this whole check from 0 to 100. That score decides how much your price counts for the next buyer."}
        </p>
      </aside>
    );
  }

  if (reppo.state === "pending") {
    return (
      <aside className="reppo-card reppo-card-pending" aria-label="Reppo" role="status">
        <p className="reppo-kicker">
          <ReppoMark /> Reppo is judging this check
        </p>
        <ol className="reppo-steps">
          <li className="done">Sent to Reppo's Eval Router with the evidence, the verdict and what you paid. No names or contact details</li>
          <li className="active">
            <span className="dot-spinner" aria-hidden="true" /> A panel of independent evaluators is scoring it
            {elapsed ? <span className="muted figure"> · {elapsed} s</span> : null}
          </li>
          <li>Your confirmation's weight is updated from the score</li>
        </ol>
        <p className="muted small">This usually takes about a minute. You can keep this page open, the result appears here</p>
      </aside>
    );
  }

  if (reppo.state === "failed") {
    return (
      <aside className="reppo-card reppo-card-failed" aria-label="Reppo">
        <p className="reppo-kicker">
          <ReppoMark /> Reppo could not score this check
        </p>
        <p className="muted small">Your confirmation is still saved at its normal weight. Failed evals cost no credits</p>
      </aside>
    );
  }

  const tone = scoreTone(reppo.score, reppo.decision);
  return (
    <motion.aside className={`reppo-card reppo-card-checked reppo-${tone}`} aria-label="Reppo verified" initial={false}>
      <div className="reppo-card-head">
        <div>
          <p className="reppo-kicker">
            <ReppoMark /> {reppo.decision === "accept" ? "Reppo verified" : "Reppo checked"}
            {demo ? <span className="tag tag-demo">Saved demo result</span> : null}
          </p>
          <p className="reppo-chips">
            {reppo.decision ? <span className={`chip chip-${reppo.decision}`}>{DECISION_WORD[reppo.decision] ?? reppo.decision}</span> : null}
            {reppo.route ? <span className="chip">{ROUTE_WORD[reppo.route] ?? reppo.route}</span> : null}
            {reppo.confidence ? <span className="chip">Evaluator agreement: {reppo.confidence}</span> : null}
          </p>
        </div>
        <ScoreStamp score={reppo.score} decision={reppo.decision} />
      </div>
      {reppo.impact ? (
        <p className="reppo-impact">
          <strong>What it changed:</strong> {reppo.impact}
        </p>
      ) : null}
      <TrustShift before={reppo.trustBefore} after={reppo.trustAfter} effect={reppo.trustEffect} />
      <RubricBars rubric={reppo.rubric} />
      {reppo.reason ? (
        <details className="reppo-why">
          <summary>Why Reppo scored it this way</summary>
          <p>{reppo.reason}</p>
        </details>
      ) : null}
      <p className="reppo-foot muted small">
        <span className="mono">Eval {reppo.evalId}</span>
        {reppo.latencyMs ? <span> · scored in {Math.round(reppo.latencyMs / 1000)} s</span> : null}
        <span> · </span>
        <Link to="/reppo">See every Reppo score</Link>
      </p>
    </motion.aside>
  );
}
