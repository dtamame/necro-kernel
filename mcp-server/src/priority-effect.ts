import * as os from "node:os";
import type { PriorityEffect } from "@necro-kernel/tool-core";

/**
 * Live-mode priority adapter. Uses os.getPriority and os.setPriority, which call the
 * kernel directly. No subprocess is started.
 *
 * Errors are rethrown unchanged. Tool_Core maps the thrown `code` (ESRCH to
 * process_not_found, EPERM or EACCES to permission_denied) and never reads a null return
 * as a failure.
 */
export const nodePriorityEffect: PriorityEffect = {
  getNice(pid: number): number | null {
    return os.getPriority(pid);
  },
  setNice(pid: number, nice: number): void {
    os.setPriority(pid, nice);
  },
};
