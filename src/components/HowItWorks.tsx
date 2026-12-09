import { motion, useReducedMotion } from "motion/react";
import { Link } from "react-router-dom";

const INK = "#1a1a1a";

function EngineArt() {
  return (
    <svg viewBox="0 0 120 90" width="120" height="90" aria-hidden="true">
      <rect x="8" y="34" width="104" height="24" rx="12" fill="#fff" stroke={INK} strokeWidth="4" />
      <rect x="38" y="34" width="44" height="24" fill="#f5c518" stroke={INK} strokeWidth="4" />
      <line x1="60" y1="38" x2="60" y2="54" stroke={INK} strokeWidth="4" strokeLinecap="round" />
      {[18, 28, 92, 102].map((x) => (
        <line key={x} x1={x} y1="64" x2={x} y2="72" stroke={INK} strokeWidth="3" strokeLinecap="round" />
      ))}
      <circle cx="30" cy="18" r="9" fill="#1f7a32" stroke={INK} strokeWidth="3.5" />
      <circle cx="56" cy="14" r="9" fill="#1f7a32" stroke={INK} strokeWidth="3.5" />
      <circle cx="84" cy="20" r="9" fill="#f08c2e" stroke={INK} strokeWidth="3.5" />
      <path d="M26 18l3 3l5-6M52 14l3 3l5-6" fill="none" stroke="#fff" strokeWidth="3" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

function ServArt() {
  return (
    <svg viewBox="0 0 120 90" width="120" height="90" aria-hidden="true">
      <path d="M14 12h80a10 10 0 0 1 10 10v30a10 10 0 0 1-10 10H52l-18 16v-16H14A10 10 0 0 1 4 52V22a10 10 0 0 1 10-10z" fill="#fff" stroke={INK} strokeWidth="4" strokeLinejoin="round" />
      <line x1="20" y1="28" x2="84" y2="28" stroke={INK} strokeWidth="4" strokeLinecap="round" />
      <line x1="20" y1="40" x2="70" y2="40" stroke={INK} strokeWidth="4" strokeLinecap="round" />
      <circle cx="100" cy="70" r="14" fill="#f5c518" stroke={INK} strokeWidth="4" />
      <path d="M96 66h8M100 62v16" stroke={INK} strokeWidth="3.5" strokeLinecap="round" />
    </svg>
  );
}

function ReppoArt() {
  return (
    <svg viewBox="0 0 120 90" width="120" height="90" aria-hidden="true">
      <path d="M60 6l34 13v24c0 20-15 34-34 42c-19-8-34-22-34-42V19z" fill="#d7f0dc" stroke={INK} strokeWidth="4" strokeLinejoin="round" />
      <path d="M45 45l11 11l20-22" fill="none" stroke="#1f7a32" strokeWidth="7" strokeLinecap="round" strokeLinejoin="round" />
      <rect x="86" y="58" width="30" height="22" rx="8" fill="#fff" stroke={INK} strokeWidth="3.5" />
      <text x="101" y="74" textAnchor="middle" fontFamily="'Baloo 2', sans-serif" fontWeight="700" fontSize="13" fill={INK}>
        92
      </text>
    </svg>
  );
}

export const STACK = [
  {
    key: "engine",
    step: "1",
    title: "Fair Price engine gathers the prices",
    who: "Our own code",
    body: "It collects cited public prices for your country, city or region and payments people nearby confirmed. If your place has none, it sends the country's other prices at half weight. It never mixes currencies, and it sends everything to SERV to decide.",
    Art: EngineArt,
    tone: "sun",
  },
  {
    key: "serv",
    step: "2",
    title: "SERV graphs decide",
    who: "OpenServ SERV graphs",
    body: "The price-check graph checks the quote, finds the range, decides fair, too high or suspiciously low, says how confident it is, and writes the reasons and a haggling tip. With no prices at all it says so instead of guessing.",
    Art: ServArt,
    tone: "lagoon",
  },
  {
    key: "reppo",
    step: "3",
    title: "Reppo is the independent judge",
    who: "Reppo Eval Router",
    body: "When you confirm what you paid, a panel of evaluators at Reppo scores the whole check from 0 to 100. A score of 85 or more makes your price count 15% more. A rejection or a score under 60 halves it. Every live score is public on the Reppo page.",
    Art: ReppoArt,
    tone: "leaf",
  },
] as const;

export function HowItWorks({ compact = false }: { compact?: boolean }) {
  const reduce = useReducedMotion();
  return (
    <section className="how" aria-labelledby="how-title">
      <div className="how-head">
        <h2 id="how-title" className="section-title">
          How it works
        </h2>
        {compact ? (
          <Link to="/how" className="how-more">
            More detail
          </Link>
        ) : null}
      </div>
      <ol className="how-cards">
        {STACK.map(({ key, step, title, who, body, Art, tone }, i) => (
          <motion.li
            key={key}
            className={`how-card how-${tone}`}
            initial={reduce ? false : { y: 16, opacity: 0, rotate: 0 }}
            whileInView={{ y: 0, opacity: 1, rotate: i === 1 ? 0.6 : -0.6 }}
            viewport={{ once: true, amount: 0.3 }}
            transition={reduce ? { duration: 0 } : { type: "spring", stiffness: 260, damping: 20, delay: i * 0.08 }}
          >
            <span className="how-step" aria-hidden="true">
              {step}
            </span>
            <Art />
            <h3>{title}</h3>
            <p className="how-who">{who}</p>
            <p>{body}</p>
          </motion.li>
        ))}
      </ol>
    </section>
  );
}

export function HowPage() {
  return (
    <>
      <section className="page-head">
        <div>
          <h1>How Fair Price works</h1>
          <p className="muted">A fair price check for anything, anywhere. SERV graphs make the decisions, Reppo judges the confirmations</p>
        </div>
      </section>
      <HowItWorks />
      <article className="card how-flow" aria-labelledby="graphs-title">
        <h2 id="graphs-title" className="section-title">
          The two SERV graphs
        </h2>
        <p className="muted small">
          Each graph is split into small nodes. A <strong>script</strong> node is plain code for what must be exact. A <strong>decision</strong> node
          picks one branch. An <strong>agent</strong> node is a small model that writes words or scores. Every result card links to the run that
          produced it on <Link to="/metrics">Metrics</Link>.
        </p>
        <div className="how-graphs">
          <table>
            <caption>Price check</caption>
            <thead>
              <tr>
                <th scope="col">Node</th>
                <th scope="col">Kind</th>
                <th scope="col">Job</th>
              </tr>
            </thead>
            <tbody>
              <tr><th scope="row">validate</th><td>Script</td><td>Checks the quote and the currency</td></tr>
              <tr><th scope="row">range</th><td>Script</td><td>Weighted median of the prices sent in</td></tr>
              <tr><th scope="row">verdict</th><td>Decision</td><td>Fair, too high, suspiciously low, or no prices yet, with a confidence level</td></tr>
              <tr><th scope="row">explainer</th><td>Agent</td><td>Plain-words reasons, and the price-tag reading</td></tr>
              <tr><th scope="row">tipster</th><td>Agent</td><td>One haggling sentence, checked against the verdict</td></tr>
            </tbody>
          </table>
          <table>
            <caption>Trust loop</caption>
            <thead>
              <tr>
                <th scope="col">Node</th>
                <th scope="col">Kind</th>
                <th scope="col">Job</th>
              </tr>
            </thead>
            <tbody>
              <tr><th scope="row">anti-gaming</th><td>Script</td><td>Duplicates, outliers, and a person confirming their own check</td></tr>
              <tr><th scope="row">scorer</th><td>Agent</td><td>Rates how accurate the confirmed price is</td></tr>
              <tr><th scope="row">trust-update</th><td>Script</td><td>Moves the confirmation's trust toward that rating</td></tr>
            </tbody>
          </table>
        </div>
        <p className="muted small">
          If SERV is down, a local copy of the graphs answers and the card says so. That is only an outage fallback.
        </p>
      </article>
      <article className="card how-flow" aria-labelledby="flow-title">
        <h2 id="flow-title" className="section-title">
          What happens to one check
        </h2>
        <ol className="flow">
          <li>
            <strong>You</strong> type an item, a place and the price you were quoted, in your own currency.
          </li>
          <li>
            <strong>Fair Price engine</strong> gathers the prices for that place. If the city has none, it uses the region, then the whole
            country, then other places in the country at half weight, and says so.
          </li>
          <li>
            <strong>The SERV price-check graph</strong> decides the verdict, says how confident it is (high, medium, low, or none), explains it in
            plain words and writes a haggling tip. With no prices at all it says there are none yet and asks you to report one.
          </li>
          <li>
            <strong>You confirm</strong> what you actually paid. The SERV trust graph checks it, including that the person confirming is not the
            person who made the check.
          </li>
          <li>
            <strong>Reppo's Eval Router</strong> is the independent judge. Its panel of evaluators scores the confirmed check for accuracy,
            evidence and precision. A score of 85 or more raises the weight of that confirmation by 15%, a rejection or a score under 60 halves
            it, and the next person nearby gets a range shaped by prices Reppo trusts. Every live score is on the{" "}
            <Link to="/reppo">Reppo page</Link>.
          </li>
        </ol>
        <p className="muted small">Where there are no prices at all, Fair Price shows no number. Your report starts the range for everyone after you.</p>
      </article>
    </>
  );
}
