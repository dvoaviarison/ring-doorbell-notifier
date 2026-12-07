const secretText = /(?:\b(?:password|passphrase|secret|token|api[_ -]?key|authorization|cookie)\s*(?:[:=]|\bis\b)\s*\S+|\bBearer\s+\S+|\b(?:https?|mega):\/\/\S+|\bwww\.\S+|\b(?:xox[baprs]-|sk-)[A-Za-z0-9_-]+|\b[A-Za-z0-9+/=_-]{128,}\b)/gi;

export function sanitizeText(text) {
  return String(text).replace(secretText, '[redacted]').slice(0, 4000);
}
