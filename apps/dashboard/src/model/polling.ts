export function shouldPoll(status: string): boolean {
  return status === "queued" || status === "claimed" || status === "running";
}
