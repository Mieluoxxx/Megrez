export function canApprove() {
  return Boolean(process.stdin.isTTY && process.stdin.isRaw && process.stderr.isTTY);
}

export async function confirmOnce(reason: string, signal: AbortSignal) {
  if (!canApprove() || signal.aborted) return false;
  const description = JSON.stringify(reason).replace(/[\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g, "?");
  process.stderr.write("\nAntigravity: " + description + "\nAllow once? [Y = allow once, any other key = deny] ");
  return new Promise<boolean>((resolve) => {
    const finish = (allow: boolean) => {
      process.stdin.off("data", onKey);
      signal.removeEventListener("abort", deny);
      process.stderr.write(allow ? "Y\n" : "denied\n");
      resolve(allow);
    };
    const deny = () => finish(false);
    const onKey = (value: Buffer | string) => finish(String(value) === "Y");
    signal.addEventListener("abort", deny, { once: true });
    process.stdin.once("data", onKey);
  });
}
