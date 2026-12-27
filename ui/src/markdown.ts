import { ICONS } from "./icons.js";

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function renderInline(raw: string): string {
  const tokens: string[] = [];
  const stash = (html: string): string => {
    const idx = tokens.push(html) - 1;
    return `\u0000TOK${idx}\u0000`;
  };

  let text = raw.replace(/`([^`]+)`/g, (_m, code: string) => stash(`<code>${escapeHtml(code)}</code>`));

  const formatStyles = (input: string): string => {
    let out = escapeHtml(input);
    out = out.replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>");
    out = out.replace(/~~([^~]+)~~/g, "<del>$1</del>");
    out = out.replace(/(^|[^*])\*([^*\n]+)\*/g, "$1<em>$2</em>");
    return out;
  };

  // Extract links before emphasis formatting so URLs with * or ~ are never altered
  text = text.replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, (_m, label: string, url: string) => {
    const safeUrl = escapeHtml(url);
    const safeLabel = formatStyles(label);
    return stash(`<a href="${safeUrl}" target="_blank" rel="noopener noreferrer">${safeLabel}</a>`);
  });

  text = formatStyles(text);
  return text.replace(/\u0000TOK(\d+)\u0000/g, (_m, idx) => tokens[Number(idx)] || "");
}

function isTableSeparator(line: string): boolean {
  const trimmed = line.trim();
  if (!trimmed.includes("|")) return false;
  const cells = splitTableRow(trimmed);
  return cells.length > 0 && cells.every((c) => /^:?-+:?$/.test(c.trim()));
}

function splitTableRow(line: string): string[] {
  let trimmed = line.trim();
  if (trimmed.startsWith("|")) trimmed = trimmed.slice(1);
  if (trimmed.endsWith("|")) trimmed = trimmed.slice(0, -1);
  const cells: string[] = [];
  let cur = "";
  for (let i = 0; i < trimmed.length; i++) {
    if (trimmed[i] === "\\" && trimmed[i + 1] === "|") {
      cur += "|";
      i++;
    } else if (trimmed[i] === "|") {
      cells.push(cur.trim());
      cur = "";
    } else {
      cur += trimmed[i];
    }
  }
  cells.push(cur.trim());
  return cells;
}

function parseAlignments(sepLine: string): Array<"left" | "center" | "right"> {
  return splitTableRow(sepLine).map((cell) => {
    const t = cell.trim();
    if (t.startsWith(":") && t.endsWith(":")) return "center";
    if (t.endsWith(":")) return "right";
    return "left";
  });
}

export function renderMarkdown(source: string): string {
  if (!source) return "";
  const lines = source.replace(/\r\n/g, "\n").split("\n");
  const html: string[] = [];
  let inCode = false;
  let codeLang = "";
  let codeBuf: string[] = [];
  let listType: "ul" | "ol" | null = null;
  let quoteBuf: string[] = [];

  const closeList = () => {
    if (listType) {
      html.push(`</${listType}>`);
      listType = null;
    }
  };

  const flushQuote = () => {
    if (quoteBuf.length > 0) {
      html.push(`<blockquote>${quoteBuf.map((l) => `<p>${renderInline(l)}</p>`).join("")}</blockquote>`);
      quoteBuf = [];
    }
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const trimmed = line.trim();

    if (trimmed.startsWith("```")) {
      closeList();
      flushQuote();
      if (inCode) {
        const rawCode = codeBuf.join("\n");
        const langTag = `<span class="code-lang">${escapeHtml(codeLang || "Code")}</span>`;
        html.push(
          `<div class="code-block"><div class="code-head">${langTag}<button type="button" class="code-copy" data-copy="1">${ICONS.copy}Copy</button></div><pre tabindex="0"><code>${escapeHtml(rawCode)}</code></pre></div>`
        );
        codeBuf = [];
        codeLang = "";
        inCode = false;
      } else {
        inCode = true;
        codeLang = trimmed.slice(3).trim();
      }
      continue;
    }

    if (inCode) {
      codeBuf.push(line);
      continue;
    }

    // GFM Table: header row followed by separator row
    if (trimmed.includes("|") && i + 1 < lines.length && isTableSeparator(lines[i + 1])) {
      closeList();
      flushQuote();
      const headers = splitTableRow(trimmed);
      const aligns = parseAlignments(lines[i + 1]);
      const rows: string[][] = [];
      i += 2;
      while (i < lines.length) {
        const r = lines[i].trim();
        if (!r || !r.includes("|")) {
          i--;
          break;
        }
        rows.push(splitTableRow(r));
        i++;
      }

      const thead = headers
        .map((h, idx) => `<th style="text-align:${aligns[idx] || "left"}">${renderInline(h)}</th>`)
        .join("");
      const tbody = rows
        .map((cells) => {
          const tds = headers
            .map((_, idx) => `<td style="text-align:${aligns[idx] || "left"}">${renderInline(cells[idx] || "")}</td>`)
            .join("");
          return `<tr>${tds}</tr>`;
        })
        .join("");
      html.push(`<div class="md-table-wrap" tabindex="0" role="region" aria-label="Table"><table><thead><tr>${thead}</tr></thead><tbody>${tbody}</tbody></table></div>`);
      continue;
    }

    const quoteMatch = line.match(/^\s*>\s?(.*)$/);
    if (quoteMatch) {
      closeList();
      quoteBuf.push(quoteMatch[1]);
      continue;
    } else {
      flushQuote();
    }

    if (/^([-*_]){3,}$/.test(trimmed)) {
      closeList();
      html.push("<hr />");
      continue;
    }

    const heading = line.match(/^(#{1,4})\s+(.*)$/);
    if (heading) {
      closeList();
      const level = Math.min(heading[1].length, 3);
      html.push(`<h${level}>${renderInline(heading[2])}</h${level}>`);
      continue;
    }

    const ulMatch = line.match(/^\s*[-*•]\s+(.*)$/);
    if (ulMatch) {
      if (listType !== "ul") {
        closeList();
        html.push("<ul>");
        listType = "ul";
      }
      html.push(`<li>${renderInline(ulMatch[1])}</li>`);
      continue;
    }

    const olMatch = line.match(/^\s*\d+\.\s+(.*)$/);
    if (olMatch) {
      if (listType !== "ol") {
        closeList();
        html.push("<ol>");
        listType = "ol";
      }
      html.push(`<li>${renderInline(olMatch[1])}</li>`);
      continue;
    }

    if (!trimmed) {
      closeList();
      continue;
    }

    closeList();
    html.push(`<p>${renderInline(line)}</p>`);
  }

  if (inCode && codeBuf.length > 0) {
    html.push(`<div class="code-block"><pre tabindex="0"><code>${escapeHtml(codeBuf.join("\n"))}</code></pre></div>`);
  }
  flushQuote();
  closeList();
  return html.join("");
}
