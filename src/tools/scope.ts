// Per-engagement scope: recorded and surfaced, never a silent block.
export interface ScopeCheck { inScope: boolean; host: string }

function baseHost(h: string): string {
  return h.toLowerCase().replace(/^www\./, "");
}

export function checkScope(urlOrHost: string, scope?: string[]): ScopeCheck {
  let host: string;
  try { host = new URL(urlOrHost).hostname; } catch { host = urlOrHost; }
  const h = baseHost(host);
  if (!scope || !scope.length) return { inScope: true, host: h };
  const inScope = scope.some((p) => {
    const sp = baseHost(p.replace(/^https?:\/\//, "").split("/")[0]);
    return h === sp || h.endsWith(`.${sp}`);
  });
  return { inScope, host: h };
}
