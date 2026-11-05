import type { ExtensionUIContext } from "@code-yeongyu/senpi";
import type { DeliveryHealth, Snapshot } from "./reporter.ts";

type Write = (data: string) => void;
interface Tui { terminal: { write: Write } }

const WIDGET = "omo-herdr:terminal";
const CLEAR = "\x1b]7501;state=clear\x1b\\";

export function statusSequence(snapshot: Snapshot): string {
  const fields = [`state=${snapshot.state}`, "app=omo"];
  const title = snapshot.metadata?.title;
  const message = snapshot.message ?? snapshot.metadata?.activity;
  if (title) fields.push(`title=${Buffer.from(title).toString("base64")}`);
  if (message) fields.push(`msg=${Buffer.from(message).toString("base64")}`);
  return `\x1b]7501;${fields.join(":")}\x1b\\`;
}

export function terminalWriter(ui: ExtensionUIContext): Write | undefined {
  let tui = undefined as Tui | undefined;
  ui.setWidget(WIDGET, (current: Tui) => {
    tui = current;
    return { render: () => [], invalidate: () => {} };
  });
  ui.setWidget(WIDGET, undefined);
  const borrowed = tui;
  return borrowed && (data => borrowed.terminal.write(data));
}

export class OscReporter {
  private write?: Write;
  private last?: string;
  private closed = false;
  private health = {
    state: { failures: 0 } as DeliveryHealth,
    release: { failures: 0 } as DeliveryHealth,
  };

  constructor(write: Write | undefined) {
    this.write = write;
  }

  diagnostics() {
    return { state: { ...this.health.state }, metadata: { failures: 0 }, release: { ...this.health.release },
      pending: false, inFlight: false, closed: this.closed };
  }

  report(snapshot: Snapshot): void {
    if (this.closed) return;
    const sequence = statusSequence(snapshot);
    if (sequence !== this.last && this.send(sequence, "state")) this.last = sequence;
  }

  close(): Promise<void> {
    if (!this.closed && this.last) this.send(CLEAR, "release");
    this.closed = true;
    return Promise.resolve();
  }

  private send(sequence: string, channel: keyof OscReporter["health"]): boolean {
    const health = this.health[channel];
    health.lastAttemptAt = Date.now();
    let ok = !!this.write;
    try { this.write?.(sequence); } catch { ok = false; }
    health.succeeded = ok;
    if (ok) { health.lastSuccessAt = Date.now(); health.failures = 0; }
    else health.failures++;
    return ok;
  }
}
