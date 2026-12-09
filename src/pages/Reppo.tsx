import { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { api, money, type ReppoFeed, type ReppoFeedEval } from "../api";
import { GraphRuns } from "../components/GraphRuns";
import { Mascot } from "../components/Mascot";
import { DECISION_WORD, EFFECT_WORD, ReppoMark, ROUTE_WORD, RubricBars, ScoreStamp, scoreTone, TrustShift } from "../components/Reppo";

const LABEL_WORD: Record<string, string> = { fair: "Fair price", high: "Too high", low: "Suspiciously low", uncertain: "No prices yet" };

function when(iso: string): string {
  return new Date(iso).toLocaleString(undefined, { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });
}

/** Every completed score in order, with the 60 and 85 lines that drive the trust rule. */
function ScoreChart({ evals }: { evals: ReppoFeedEval[] }) {
  const done = evals.filter((e) => e.status === "COMPLETED" && e.score != null).slice().reverse();
  if (done.length === 0) return null;
  // Narrow charts for a few bars keep labels readable on a phone.
  const w = Math.max(360, Math.min(640, done.length * 80 + 60));
  const h = 240;
  const pad = { l: 38, r: 10, t: 22, b: 30 };
  const iw = w - pad.l - pad.r;
  const ih = h - pad.t - pad.b;
  const slot = iw / done.length;
  const bw = Math.min(46, slot * 0.62);
  const y = (v: number) => pad.t + ih - (v / 100) * ih;
  return (
    <figure className="score-chart">
      <svg viewBox={`0 0 ${w} ${h}`} role="img" aria-label={`Reppo scores in order: ${done.map((e) => Math.round(e.score!)).join(", ")}`}>
        {[0, 60, 85, 100].map((v) => (
          <g key={v}>
            <line x1={pad.l} x2={w - pad.r} y1={y(v)} y2={y(v)} className={v === 60 || v === 85 ? `chart-rule chart-rule-${v}` : "chart-grid"} />
            <text x={pad.l - 6} y={y(v) + 4} textAnchor="end" className="chart-axis">
              {v}
            </text>
          </g>
        ))}
        {done.map((e, i) => {
          const x = pad.l + slot * i + (slot - bw) / 2;
          return (
            <g key={e.evalId}>
              <rect x={x} y={y(e.score!)} width={bw} height={pad.t + ih - y(e.score!)} rx="6" className={`chart-bar score-${scoreTone(e.score, e.decision)}`} />
              <text x={x + bw / 2} y={y(e.score!) - 5} textAnchor="middle" className="chart-val">
                {Math.round(e.score!)}
              </text>
              <text x={x + bw / 2} y={h - 9} textAnchor="middle" className="chart-axis">
                {e.check?.country ?? ""}
              </text>
            </g>
          );
        })}
      </svg>
      <figcaption className="chart-legend">
        <span>
          <i className="legend-key score-good" aria-hidden="true" /> 85 or more: counts 15% more
        </span>
        <span>
          <i className="legend-key score-mid" aria-hidden="true" /> 60 to 84 and accepted: weight kept
        </span>
        <span>
          <i className="legend-key score-low" aria-hidden="true" /> Under 60 or not accepted: weight halved
        </span>
      </figcaption>
    </figure>
  );
}

function FeedRow({ e }: { e: ReppoFeedEval }) {
  const c = e.check;
  const m = (n: number) => (c ? money(n, c.currency, c.locale) : String(n));
  const done = e.status === "COMPLETED";
  return (
    <li className={`feed-row ${done ? `reppo-${scoreTone(e.score, e.decision)}` : "feed-pending"}`} id={e.evalId}>
      <div className="feed-main">
        {done ? (
          <ScoreStamp score={e.score} decision={e.decision} size="sm" />
        ) : (
          <div className="score-stamp score-sm score-wait" role="img" aria-label="Scoring">
            <span className="dot-spinner" aria-hidden="true" />
          </div>
        )}
        <div className="feed-body">
          <p className="feed-title">
            {c ? (
              <>
                {c.itemName} in {c.areaName === c.countryName ? c.countryName : `${c.areaName}, ${c.countryName}`}
              </>
            ) : (
              "A confirmed check"
            )}
          </p>
          {c ? (
            <p className="muted small">
              Quoted <span className="figure">{m(c.quote)}</span> · Ada said {LABEL_WORD[c.label] ?? c.label}
              {c.paid != null ? (
                <>
                  {" "}
                  · Buyer paid <span className="figure">{m(c.paid)}</span>
                </>
              ) : null}
            </p>
          ) : null}
          <p className="reppo-chips">
            {done && e.decision ? <span className={`chip chip-${e.decision}`}>{DECISION_WORD[e.decision] ?? e.decision}</span> : null}
            {done && e.route ? <span className="chip">{ROUTE_WORD[e.route] ?? e.route}</span> : null}
            {done && e.confidence ? <span className="chip">Agreement: {e.confidence}</span> : null}
            {done && e.trustEffect ? <span className={`chip chip-effect-${e.trustEffect}`}>{EFFECT_WORD[e.trustEffect]}</span> : null}
            {!done ? <span className="chip">{e.status === "FAILED" ? "Failed, not charged" : "Scoring now"}</span> : null}
          </p>
          {e.impact ? <p className="feed-impact">{e.impact}</p> : null}
          {e.midBefore != null && e.midAfter != null && Math.abs(e.midBefore - e.midAfter) > 1e-9 ? (
            <p className="small">
              Range middle for this item and place: <span className="figure">{m(e.midBefore)}</span> without this score,{" "}
              <span className="figure">{m(e.midAfter)}</span> with it
            </p>
          ) : null}
        </div>
      </div>
      {done ? (
        <details className="feed-detail">
          <summary>Rubric, weights and Reppo's reason</summary>
          <RubricBars rubric={e.rubric} />
          <TrustShift before={e.trustBefore} after={e.trustAfter} effect={e.trustEffect} />
          {e.reason ? <p className="small">{e.reason}</p> : null}
        </details>
      ) : null}
      <p className="feed-foot muted small">
        <span className="mono">{e.evalId}</span>
        <span> · {when(e.createdAt)}</span>
        {e.latencyMs ? <span> · scored in {Math.round(e.latencyMs / 1000)} s</span> : null}
        {e.creditsCharged ? <span> · {e.creditsCharged} credits</span> : null}
      </p>
    </li>
  );
}

export function ReppoPage() {
  const [feed, setFeed] = useState<ReppoFeed | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [nonce, setNonce] = useState(0);

  useEffect(() => {
    setError(null);
    api.reppoFeed().then(setFeed).catch((err: Error) => setError(err.message));
  }, [nonce]);

  // While any eval is still scoring, refresh every 10 seconds.
  useEffect(() => {
    if (!feed || feed.totals.pending === 0) return;
    const t = window.setTimeout(() => setNonce((n) => n + 1), 10_000);
    return () => window.clearTimeout(t);
  }, [feed]);

  const t = feed?.totals;
  return (
    <>
      <section className="page-head reppo-head">
        <div>
          <p className="reppo-kicker">
            <ReppoMark size={22} /> Powered by Reppo's Eval Router
          </p>
          <h1>Reppo, the independent judge</h1>
          <p className="muted">
            Every price confirmed on a live check goes to Reppo with its evidence. A panel of independent evaluators scores the whole check
            from 0 to 100, and that score decides how much the price counts for the next buyer. These are all the live scores, unedited
          </p>
        </div>
        <Mascot mood="fair" size={112} label="Ada with a checked price tag" />
      </section>

      {feed ? <GraphRuns runs={feed.graphRuns} /> : null}

      {error ? (
        <div className="card state-card" role="alert">
          <p className="state-title">The Reppo feed did not load</p>
          <p className="muted">{error}</p>
          <button type="button" className="btn btn-ghost" onClick={() => setNonce((n) => n + 1)}>
            Try again
          </button>
        </div>
      ) : !feed || !t ? (
        <div className="card" aria-busy="true" aria-label="Loading the Reppo feed">
          <span className="skeleton skeleton-line wide" />
          <span className="skeleton skeleton-ruler" />
        </div>
      ) : (
        <>
          <ul className="stat-tiles" aria-label="Reppo totals">
            <li className="stat-tile">
              <span className="stat-num figure">{t.completed}</span>
              <span className="stat-label">
                checks judged in {t.countries} {t.countries === 1 ? "country" : "countries"}
              </span>
            </li>
            <li className="stat-tile">
              <span className="stat-num figure">{t.averageScore ?? "n/a"}</span>
              <span className="stat-label">average score, best {t.bestScore ?? "n/a"}</span>
            </li>
            <li className="stat-tile">
              <span className="stat-num figure">
                {t.accepted}/{t.completed}
              </span>
              <span className="stat-label">accepted by the panel</span>
            </li>
            <li className="stat-tile">
              <span className="stat-num figure">{t.creditsCharged.toLocaleString()}</span>
              <span className="stat-label">Reppo credits spent on live checks</span>
            </li>
          </ul>

          <article className="card" aria-labelledby="r-changed">
            <h2 id="r-changed" className="section-title">
              What the scores changed
            </h2>
            <ul className="effect-tiles">
              <li className="effect-tile effect-boosted">
                <span className="stat-num figure">{t.boosted}</span>
                <span>confirmations count 15% more, scored 85 or higher</span>
              </li>
              <li className="effect-tile effect-unchanged">
                <span className="stat-num figure">{t.unchanged}</span>
                <span>kept their normal weight, accepted with 60 to 84</span>
              </li>
              <li className="effect-tile effect-reduced">
                <span className="stat-num figure">{t.reduced}</span>
                <span>count half as much, not accepted or under 60</span>
              </li>
            </ul>
            <p className="muted small">
              The weight is what the Fair Price engine uses when it takes the weighted middle of local prices, so a price Reppo doubts cannot drag
              the range for everyone else
            </p>
            <ScoreChart evals={feed.evals} />
          </article>

          <article className="card" aria-labelledby="r-feed">
            <div className="how-head">
              <h2 id="r-feed" className="section-title">
                Live feed
              </h2>
              {t.pending ? (
                <span className="muted small" role="status">
                  {t.pending} scoring now, refreshing
                </span>
              ) : null}
            </div>
            {feed.evals.length === 0 ? (
              <p className="empty-line">No live checks judged yet. Check a price with Demo off and tap I paid this to send the first one</p>
            ) : (
              <ol className="feed-list">
                {feed.evals.map((e) => (
                  <FeedRow key={e.evalId} e={e} />
                ))}
              </ol>
            )}
          </article>

          <article className="card how-flow" aria-labelledby="r-how">
            <h2 id="r-how" className="section-title">
              How Reppo plugs in
            </h2>
            <ol className="flow">
              <li>
                <strong>You confirm</strong> what you paid after a live check. Duplicate and outlier checks run first; refused prices are never sent.
              </li>
              <li>
                <strong>Fair Price sends a judgment pack</strong> to Reppo's Eval Router: the item, place, currency, the dated evidence, the range,
                the verdict, SERV's reasons and tip, and what you paid. No names, phone numbers, photos or exact locations.
              </li>
              <li>
                <strong>Reppo's panel scores it</strong> for accuracy, evidence and precision, and returns a score, a decision and a route.
              </li>
              <li>
                <strong>The score sets the weight</strong> of your confirmation: 85 or more counts 15% more, a rejection or under 60 counts half,
                anything else stays the same. The next person's range uses that weight.
              </li>
            </ol>
            <p className="muted small">
              The held-out accuracy on the <Link to="/metrics">Metrics page</Link> uses simulated confirmations to test the feedback loop; the
              Reppo weights on this page come from real live checks
            </p>
          </article>
        </>
      )}
    </>
  );
}
