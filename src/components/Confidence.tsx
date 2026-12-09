import { Link } from "react-router-dom";
import { CONFIDENCE_LABEL, type Confidence } from "../../shared/confidence";

/** The confidence tier and the one-line reason behind it. Colour is never the only signal: the words carry it. */
export function ConfidenceBadge({ confidence, reason }: { confidence: Confidence; reason?: string | null }) {
  return (
    <p className={`confidence conf-${confidence}`}>
      <strong>{CONFIDENCE_LABEL[confidence]}</strong>
      {reason ? <span>{reason}</span> : null}
    </p>
  );
}

/** Who answered, and where to read the run. SERV is named when it answered; the local fallback is named as such. */
export function ServLine({ executor, runId, demo }: { executor: string | null | undefined; runId: string | null | undefined; demo: boolean }) {
  const hasRun = Boolean(runId) && runId !== "run-plain";
  const runLink = hasRun ? (
    <Link to={`/metrics?run=${encodeURIComponent(runId as string)}#run-${runId}`} className="serv-line-link">
      See the run
    </Link>
  ) : null;
  if (executor === "serv") {
    return (
      <p className="serv-line serv-line-ok">
        <strong>Checked by SERV graph</strong>
        <span>Verdict, confidence, explanation and tip came from the hosted graph</span>
        {runLink}
      </p>
    );
  }
  if (executor === "fallback") {
    return (
      <p className="serv-line serv-line-fallback">
        <strong>SERV graph was unavailable</strong>
        <span>This answer is from the local fallback, not from SERV</span>
        {runLink}
      </p>
    );
  }
  if (executor === "local") {
    return (
      <p className="serv-line serv-line-fallback">
        <strong>{demo ? "Demo mode" : "Local graph"}</strong>
        <span>{demo ? "The local graph answered, no SERV call" : "The local graph answered, SERV was not used"}</span>
        {runLink}
      </p>
    );
  }
  return null;
}
