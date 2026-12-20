// Shared prompt composition: every task sent by the orchestrator gets the same
// optional standing-instructions preamble prepended. Empty preamble = identity.

export function normalizePreamble(preamble) {
  return typeof preamble === 'string' && preamble.trim() ? preamble.trim() : '';
}

export function composePrompt(preamble, prompt) {
  const prefix = normalizePreamble(preamble);
  return prefix ? prefix + '\n\n---\n本次任务：\n' + prompt : prompt;
}
