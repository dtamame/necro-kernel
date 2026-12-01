import { jsonWithBigInt } from "../format";

export interface Preview {
  readonly tool: "generate_systemd_override" | "renice_rogue_process";
  readonly subject: string;
  readonly body: string;
  /** Exact arguments that Approve sends: the confirm_request from the dry-run result. */
  readonly confirmRequest: unknown;
  readonly timestamp: string | null;
}

interface PreviewCardProps {
  readonly preview: Preview;
  readonly onApprove: () => void;
  readonly onReject: () => void;
}

export function PreviewCard({ preview, onApprove, onReject }: PreviewCardProps) {
  return (
    <section className="preview-card" aria-label="dry-run preview">
      <h3>Dry-run preview: {preview.tool}</h3>
      <p>{preview.subject}</p>
      <pre className="code-block">{preview.body}</pre>
      <p className="muted">Approve sends these arguments with confirm set to true:</p>
      <pre className="code-block">{jsonWithBigInt(preview.confirmRequest)}</pre>
      <div className="button-row">
        <button type="button" className="approve" onClick={onApprove}>
          Approve
        </button>
        <button type="button" className="reject" onClick={onReject}>
          Reject
        </button>
      </div>
    </section>
  );
}
