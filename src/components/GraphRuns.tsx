import type { GraphRunView } from "../api";
import { ConfidenceBadge } from "./Confidence";

const KIND: Record<string, string> = { script: "Code", decision: "Decision", agent: "Agent" };
const STATUS: Record<string, string> = { ok: "Ran", fallback: "Plain fallback", error: "Failed", skipped: "Skipped" };
const EXECUTOR: Record<string, string> = { serv: "SERV", local: "Local", fallback: "Fallback" };

function ms(n: number): string {
  if (n < 1000) return `${n} ms`;
  return `${(n / 1000).toFixed(1)} s`;
}

function cost(n: number | null): string {
  if (n == null) return "n/a";
  if (n === 0) return "$0";
  if (n < 0.0001) return `$${n.toFixed(6)}`;
  return `$${n.toFixed(4)}`;
}

function tokens(n: number | null | undefined): string {
  return n == null ? "n/a" : n.toLocaleString();
}

function when(iso: string): string {
  return new Date(iso).toLocaleString(undefined, { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });
}

function HostedDesign({ run, title }: { run: GraphRunView; title: string }) {
  const steps = run.designSteps ?? [];
  const decision = run.nodes[0]?.outcome;
  return (
    <div className="graph-scroll" tabIndex={0} role="region" aria-labelledby={run.id + "-design"}>
      <table className="graph-steps">
        <caption id={run.id + "-design"} className="graph-caption">
          {title} graph design. Run on SERV as one hosted graph: SERV returns one total for the run, not per-step timings, so the steps below
          are the design, not a measurement
        </caption>
        <thead>
          <tr>
            <th scope="col">Step</th>
            <th scope="col">Kind</th>
            <th scope="col">Model</th>
          </tr>
        </thead>
        <tbody>
          {steps.map((n) => (
            <tr key={n.nodeId}>
              <th scope="row">{n.nodeId}</th>
              <td data-label="Kind">{KIND[n.kind] ?? n.kind}</td>
              <td data-label="Model">{n.model ?? "None, plain code"}</td>
            </tr>
          ))}
        </tbody>
      </table>
      <p className="muted small">
        This run: {tokens(run.promptTokens)} tokens in, {tokens(run.completionTokens)} out
        {run.costBasis === "estimate" ? ", cost is an estimate (tokens times the model rate, an upper bound)" : ""}
        {decision ? " · outcome " + decision.replace(/_/g, " ") : ""}
      </p>
    </div>
  );
}

export function RunTable({ run }: { run: GraphRunView }) {
  const title = run.graphId === "price-check" ? "Price check" : run.graphId === "trust-loop" ? "Trust loop" : run.graphId;
  const caption = `${title} ${run.id}`;
  const nodeCost = run.nodes.reduce((sum, n) => sum + (n.estimatedCostUsd ?? 0), 0);
  const anyNodeCost = run.nodes.some((n) => n.estimatedCostUsd != null);
  const hostedDesign = run.executor === "serv" && (run.designSteps?.length ?? 0) > 0 && run.nodes.length <= 1;
  const shownCost = run.estimatedCostUsd != null ? run.estimatedCostUsd : anyNodeCost ? nodeCost : null;
  return (
    <section className="graph-run" id={"run-" + run.id} aria-labelledby={`${run.id}-title`}>
      <div className="graph-run-head">
        <h3 id={`${run.id}-title`} className="graph-run-title">
          {title}
          <span className={`tag tag-${run.status === "ok" ? "live" : run.status === "error" ? "reduced" : "demo"}`}>{STATUS[run.status] ?? run.status}</span>
          {run.executor ? <span className="tag tag-demo">{EXECUTOR[run.executor] ?? run.executor}</span> : null}
        </h3>
        <p className="muted small">
          {ms(run.durationMs)}
          {shownCost != null ? " · " + (run.costBasis === "reported" ? "cost " : "est. ") + cost(shownCost) : " · cost n/a"}
          {" · "}
          {when(run.startedAt)}
        </p>
      </div>
      {run.confidence ? <ConfidenceBadge confidence={run.confidence} /> : null}
      {run.servResponseId ? <p className="mono small">{run.servResponseId}</p> : null}
      {run.error ? <p className="graph-run-error">{run.error}</p> : null}
      {run.fallback ? <p className="muted small">The shopper still got the plain-code answer.</p> : null}
      {hostedDesign ? <HostedDesign run={run} title={title} /> : null}
      <div className="graph-scroll" tabIndex={0} role="region" aria-labelledby={run.id + "-caption"} hidden={hostedDesign}>
        <table className="graph-steps">
          <caption id={`${run.id}-caption`} className="graph-caption">
            {caption}
          </caption>
          <thead>
            <tr>
              <th scope="col">Step</th>
              <th scope="col">Kind</th>
              <th scope="col">Model</th>
              <th scope="col">Duration</th>
              <th scope="col">Cost</th>
              <th scope="col">Status</th>
            </tr>
          </thead>
          <tbody>
            {run.nodes.map((n) => (
              <tr key={n.nodeId}>
                <th scope="row">{n.nodeId}</th>
                <td data-label="Kind">{KIND[n.kind] ?? n.kind}</td>
                <td data-label="Model">{n.model ?? "—"}</td>
                <td data-label="Duration" className="figure">
                  {ms(n.durationMs)}
                </td>
                <td data-label="Cost" className="figure">
                  {cost(n.estimatedCostUsd)}
                </td>
                <td data-label="Status">
                  {STATUS[n.status] ?? n.status}
                  {n.outcome ? ` · ${n.outcome.replace(/_/g, " ")}` : ""}
                  {n.note ? <span className="muted small"> · {n.note}</span> : null}
                  {n.error && n.status !== "ok" ? <span className="muted small"> · {n.error}</span> : null}
                </td>
              </tr>
            ))}
            {run.nodes.length === 0 ? (
              <tr>
                <th scope="row">executor</th>
                <td data-label="Kind">—</td>
                <td data-label="Model">—</td>
                <td data-label="Duration" className="figure">
                  {ms(run.durationMs)}
                </td>
                <td data-label="Cost">n/a</td>
                <td data-label="Status">Failed before the first step</td>
              </tr>
            ) : null}
          </tbody>
        </table>
      </div>
      <p className="mono small graph-run-id">{run.id}</p>
    </section>
  );
}

export function GraphRuns({ runs }: { runs: GraphRunView[] | undefined }) {
  const list = runs ?? [];
  const [latest, ...rest] = list;
  return (
    <article className="card" id="graph-runs" aria-labelledby="graph-runs-title">
      <h2 id="graph-runs-title" className="section-title">
        Graph runs
      </h2>
      <p className="muted small">
        Price checks and confirmed payments run as graphs. Each step is code, a decision, or an agent. Duration is measured on the run. Cost is an
        estimate from token counts when the model reports them, otherwise n/a
      </p>
      {latest ? <RunTable run={latest} /> : <p className="empty-line">No graph runs yet. Check a price and the steps show up here</p>}
      {rest.length > 0 ? (
        <details className="graph-earlier">
          <summary>
            {rest.length} earlier {rest.length === 1 ? "run" : "runs"}
          </summary>
          {rest.map((run) => (
            <RunTable key={run.id} run={run} />
          ))}
        </details>
      ) : null}
    </article>
  );
}
