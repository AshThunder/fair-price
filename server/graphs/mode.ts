/** When SERV fails, the local graph still runs, but its agent nodes stay on plain text. */
let plainAgents = false;

export function preferPlainAgents(): boolean {
  return plainAgents;
}

export function setPlainAgents(next: boolean): void {
  plainAgents = next;
}
