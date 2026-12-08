/** wrangler.jsonc の vars（秘密ではない設定）を読む。JSON with comments のコメントと末尾のカンマを、文字列の中を壊さずに外す */
export function stripJsonc(src: string): string {
  let out = "";
  let i = 0;
  let inStr = false;
  while (i < src.length) {
    const c = src[i]!;
    const n = src[i + 1];
    if (inStr) {
      out += c;
      if (c === "\\") {
        out += n ?? "";
        i += 2;
        continue;
      }
      if (c === '"') inStr = false;
      i++;
      continue;
    }
    if (c === '"') {
      inStr = true;
      out += c;
      i++;
    } else if (c === "/" && n === "/") {
      while (i < src.length && src[i] !== "\n") i++;
    } else if (c === "/" && n === "*") {
      i += 2;
      while (i < src.length && !(src[i] === "*" && src[i + 1] === "/")) i++;
      i += 2;
    } else {
      out += c;
      i++;
    }
  }
  return out.replace(/,(\s*[}\]])/g, "$1");
}

export function wranglerVars(jsonc: string): Record<string, string> {
  const c = JSON.parse(stripJsonc(jsonc)) as { vars?: Record<string, unknown> };
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(c.vars ?? {})) out[k] = typeof v === "string" ? v : JSON.stringify(v);
  return out;
}
