#!/usr/bin/env node
/**
 * Générateur autonome (zéro dépendance externe) du guide PDF récapitulatif
 * des 8 phases stratégiques, documentaires et marketing de LivraLink.
 *
 * Exécution :
 *   node scripts/generate-livralink-strategy-pdf.mjs
 *   node scripts/generate-livralink-strategy-pdf.mjs docs/mon-guide.pdf
 */

import fs from 'node:fs';
import path from 'node:path';

const PAGE_W = 595.28; // A4 largeur (pt)
const PAGE_H = 841.89; // A4 hauteur (pt)
const MARGIN_X = 40;
const CONTENT_W = PAGE_W - MARGIN_X * 2;
const TOP_Y = PAGE_H - 58;
const BOTTOM_Y = 48;

// Palette officielle extraite du code source LivraLink
const C = {
  navy: [0.059, 0.090, 0.165],        // #0f172a
  navySoft: [0.118, 0.161, 0.231],    // #1e293b
  blueDark: [0.114, 0.306, 0.847],    // #1d4ed8
  blue: [0.145, 0.388, 0.922],        // #2563eb
  blueLight: [0.937, 0.965, 1.0],     // #eff6ff
  blueBorder: [0.749, 0.859, 0.996],  // #bfdbfe
  cyan: [0.220, 0.741, 0.973],        // #38bdf8
  slateBg: [0.973, 0.980, 0.988],     // #f8fafc
  slateBorder: [0.796, 0.835, 0.882], // #cbd5e1
  slateLine: [0.886, 0.910, 0.941],   // #e2e8f0
  text: [0.118, 0.161, 0.231],        // #1e293b
  muted: [0.392, 0.455, 0.545],       // #64748b
  white: [1, 1, 1],
  emerald: [0.020, 0.588, 0.412],     // #059669
  emeraldBg: [0.925, 0.992, 0.961],   // #ecfdf5
  emeraldBorder: [0.655, 0.953, 0.816],
  amber: [0.706, 0.325, 0.035],       // #b45309
  amberBg: [1.0, 0.984, 0.922],       // #fffbeb
  amberBorder: [0.992, 0.902, 0.541],
  red: [0.725, 0.110, 0.110],         // #b91c1c
  redBg: [0.996, 0.949, 0.949],       // #fef2f2
  redBorder: [0.996, 0.792, 0.792],
};

// Table de correspondance Unicode -> WinAnsiEncoding
const WINANSI_MAP = {
  0x20ac: 0x80, // €
  0x2018: 0x91, // ‘
  0x2019: 0x92, // ’
  0x201c: 0x93, // “
  0x201d: 0x94, // ”
  0x2022: 0x95, // •
  0x2013: 0x96, // –
  0x2014: 0x97, // —
  0x0152: 0x8c, // Œ
  0x0153: 0x9c, // œ
  0x0178: 0x9f, // Ÿ
  0x2026: 0x85, // …
};

function sanitizeForPdf(input) {
  return String(input ?? '')
    .replace(/\u2192|\u2794/g, '->')
    .replace(/\u2194/g, '<->')
    .replace(/\u2713|\u2714|\u2705/g, '[OK]')
    .replace(/\u26a0\ufe0f?|\u26a0/g, '[!]')
    .replace(/\u202f|\u00a0/g, ' ')
    .replace(/\u25aa|\u25cf/g, '•');
}

function toPdfLiteral(input) {
  const clean = sanitizeForPdf(input);
  let out = '(';
  for (let i = 0; i < clean.length; i++) {
    const code = clean.charCodeAt(i);
    let byte;
    if (code >= 0x20 && code <= 0x7e) {
      byte = code;
    } else if (code >= 0xa0 && code <= 0xff) {
      byte = code;
    } else if (WINANSI_MAP[code] !== undefined) {
      byte = WINANSI_MAP[code];
    } else {
      byte = 0x20;
    }
    if (byte === 0x28 || byte === 0x29 || byte === 0x5c) {
      out += '\\' + String.fromCharCode(byte);
    } else if (byte < 0x20 || byte > 0x7e) {
      out += '\\' + byte.toString(8).padStart(3, '0');
    } else {
      out += String.fromCharCode(byte);
    }
  }
  return out + ')';
}

function estimateTextWidth(text, fontSize, isBold = false) {
  const clean = sanitizeForPdf(text);
  let w = 0;
  for (let i = 0; i < clean.length; i++) {
    const ch = clean[i];
    if ('ilIj!.,:;\'| '.includes(ch)) w += 0.29;
    else if ('frt()[]{}-'.includes(ch)) w += 0.36;
    else if ('mwMW@%'.includes(ch)) w += 0.86;
    else if (ch >= 'A' && ch <= 'Z') w += 0.69;
    else if (ch >= '0' && ch <= '9') w += 0.57;
    else w += 0.55;
  }
  return w * fontSize * (isBold ? 1.07 : 1.04);
}

function wrapText(text, maxWidth, fontSize, isBold = false) {
  const paragraphs = String(text ?? '').split('\n');
  const lines = [];
  for (const para of paragraphs) {
    const trimmed = para.trim();
    if (!trimmed) {
      lines.push('');
      continue;
    }
    const words = trimmed.split(/\s+/);
    let current = '';
    for (const word of words) {
      const candidate = current ? `${current} ${word}` : word;
      if (estimateTextWidth(candidate, fontSize, isBold) <= maxWidth) {
        current = candidate;
      } else {
        if (current) lines.push(current);
        // Découpe d'un mot très long (ex: URL)
        if (estimateTextWidth(word, fontSize, isBold) > maxWidth) {
          let chunk = '';
          for (const ch of word) {
            if (estimateTextWidth(chunk + ch, fontSize, isBold) <= maxWidth) {
              chunk += ch;
            } else {
              if (chunk) lines.push(chunk);
              chunk = ch;
            }
          }
          current = chunk;
        } else {
          current = word;
        }
      }
    }
    if (current) lines.push(current);
  }
  return lines;
}

class PdfDoc {
  constructor() {
    this.pages = [];
    this.current = null;
    this.y = TOP_Y;
    this.toc = [];
  }

  addPage({ isCover = false } = {}) {
    const page = { cmds: [], isCover };
    this.pages.push(page);
    this.current = page;
    this.y = TOP_Y;
    return page;
  }

  ensureSpace(needed) {
    if (!this.current || this.y - needed < BOTTOM_Y) {
      this.addPage();
    }
  }

  rgb(arr) {
    return `${arr[0].toFixed(3)} ${arr[1].toFixed(3)} ${arr[2].toFixed(3)}`;
  }

  rect(x, y, w, h, { fill = null, stroke = null, lineWidth = 0.7 } = {}) {
    if (fill) {
      this.current.cmds.push(`${this.rgb(fill)} rg`);
    }
    if (stroke) {
      this.current.cmds.push(`${lineWidth.toFixed(2)} w ${this.rgb(stroke)} RG`);
    }
    const op = fill && stroke ? 'B' : fill ? 'f' : 'S';
    this.current.cmds.push(`${x.toFixed(2)} ${y.toFixed(2)} ${w.toFixed(2)} ${h.toFixed(2)} re ${op}`);
  }

  roundedRect(x, y, w, h, r, opts = {}) {
    const rr = Math.min(r, w / 2, h / 2);
    const k = rr * 0.55228475;
    const c = this.current.cmds;
    if (opts.fill) c.push(`${this.rgb(opts.fill)} rg`);
    if (opts.stroke) c.push(`${(opts.lineWidth ?? 0.7).toFixed(2)} w ${this.rgb(opts.stroke)} RG`);
    c.push(`${(x + rr).toFixed(2)} ${y.toFixed(2)} m`);
    c.push(`${(x + w - rr).toFixed(2)} ${y.toFixed(2)} l`);
    c.push(`${(x + w - rr + k).toFixed(2)} ${y.toFixed(2)} ${(x + w).toFixed(2)} ${(y + rr - k).toFixed(2)} ${(x + w).toFixed(2)} ${(y + rr).toFixed(2)} c`);
    c.push(`${(x + w).toFixed(2)} ${(y + h - rr).toFixed(2)} l`);
    c.push(`${(x + w).toFixed(2)} ${(y + h - rr + k).toFixed(2)} ${(x + w - rr + k).toFixed(2)} ${(y + h).toFixed(2)} ${(x + w - rr).toFixed(2)} ${(y + h).toFixed(2)} c`);
    c.push(`${(x + rr).toFixed(2)} ${(y + h).toFixed(2)} l`);
    c.push(`${(x + rr - k).toFixed(2)} ${(y + h).toFixed(2)} ${x.toFixed(2)} ${(y + h - rr + k).toFixed(2)} ${x.toFixed(2)} ${(y + h - rr).toFixed(2)} c`);
    c.push(`${x.toFixed(2)} ${(y + rr).toFixed(2)} l`);
    c.push(`${x.toFixed(2)} ${(y + rr - k).toFixed(2)} ${(x + rr - k).toFixed(2)} ${y.toFixed(2)} ${(x + rr).toFixed(2)} ${y.toFixed(2)} c`);
    const op = opts.fill && opts.stroke ? 'B' : opts.fill ? 'f' : 'S';
    c.push(op);
  }

  line(x1, y1, x2, y2, color = C.slateLine, lineWidth = 0.6) {
    this.current.cmds.push(
      `${lineWidth.toFixed(2)} w ${this.rgb(color)} RG ${x1.toFixed(2)} ${y1.toFixed(2)} m ${x2.toFixed(2)} ${y2.toFixed(2)} l S`
    );
  }

  text(str, x, y, { font = 'F1', size = 9, color = C.text } = {}) {
    this.current.cmds.push(
      `BT /${font} ${size.toFixed(2)} Tf ${this.rgb(color)} rg ${x.toFixed(2)} ${y.toFixed(2)} Td ${toPdfLiteral(str)} Tj ET`
    );
  }

  // --- Composants éditoriaux ---
  phaseHeader(num, title, subtitle) {
    this.addPage();
    const pageIndex = this.pages.length;
    this.toc.push({ label: `Phase ${num} — ${title}`, page: pageIndex });

    const h = 58;
    const boxY = this.y - h;
    this.roundedRect(MARGIN_X, boxY, CONTENT_W, h, 8, { fill: C.navy });
    this.roundedRect(MARGIN_X + 12, boxY + h - 22, 62, 14, 4, { fill: C.blue });
    this.text(`PHASE ${num}`, MARGIN_X + 20, boxY + h - 18.5, { font: 'F2', size: 7.5, color: C.white });
    this.text(title, MARGIN_X + 12, boxY + 22, { font: 'F2', size: 14.5, color: C.white });
    this.text(subtitle, MARGIN_X + 12, boxY + 9, { font: 'F1', size: 8.5, color: [0.80, 0.86, 0.96] });
    this.y = boxY - 14;
  }

  sectionTitle(title) {
    this.ensureSpace(26);
    this.rect(MARGIN_X, this.y - 11, 3.5, 13, { fill: C.blue });
    this.text(title, MARGIN_X + 9, this.y - 9, { font: 'F2', size: 10.5, color: C.navy });
    this.y -= 17;
    this.line(MARGIN_X, this.y + 3, MARGIN_X + CONTENT_W, this.y + 3, C.slateLine, 0.6);
    this.y -= 6;
  }

  paragraph(str, { size = 8.4, color = C.text, font = 'F1', spaceAfter = 5, lineH = null, x = MARGIN_X, w = CONTENT_W } = {}) {
    const lh = lineH ?? size * 1.38;
    const lines = wrapText(str, w, size, font === 'F2');
    for (const line of lines) {
      this.ensureSpace(lh + 2);
      if (line) {
        this.text(line, x, this.y - size, { font, size, color });
      }
      this.y -= lh;
    }
    this.y -= spaceAfter;
  }

  bullets(items, { size = 8.1, color = C.text, indent = 10, bulletColor = C.blue, spaceAfter = 3 } = {}) {
    const lh = size * 1.35;
    for (const item of items) {
      const lines = wrapText(item, CONTENT_W - indent - 4, size, false);
      const needed = lines.length * lh + 2;
      this.ensureSpace(needed);
      this.text('•', MARGIN_X + 2, this.y - size, { font: 'F2', size: size + 0.8, color: bulletColor });
      for (const ln of lines) {
        this.text(ln, MARGIN_X + indent, this.y - size, { font: 'F1', size, color });
        this.y -= lh;
      }
      this.y -= 2;
    }
    this.y -= spaceAfter;
  }

  callout(title, body, tone = 'blue') {
    const styles = {
      blue: { bg: C.blueLight, border: C.blueBorder, accent: C.blueDark },
      emerald: { bg: C.emeraldBg, border: C.emeraldBorder, accent: C.emerald },
      amber: { bg: C.amberBg, border: C.amberBorder, accent: C.amber },
      red: { bg: C.redBg, border: C.redBorder, accent: C.red },
      slate: { bg: C.slateBg, border: C.slateBorder, accent: C.navy },
    };
    const st = styles[tone] || styles.blue;
    const padX = 11;
    const padY = 6.5;
    const bodyLines = wrapText(body, CONTENT_W - padX * 2 - 10, 7.8, false);
    const titleLines = title ? wrapText(title, CONTENT_W - padX * 2 - 10, 8.2, true) : [];
    const h = padY * 2 + titleLines.length * 10.5 + bodyLines.length * 10.4 + (title ? 2 : 0);
    this.ensureSpace(h + 6);

    const boxY = this.y - h;
    this.roundedRect(MARGIN_X, boxY, CONTENT_W, h, 5, { fill: st.bg, stroke: st.border, lineWidth: 0.7 });
    this.rect(MARGIN_X, boxY + 2, 3.2, h - 4, { fill: st.accent });

    let ty = this.y - padY;
    for (const tl of titleLines) {
      this.text(tl, MARGIN_X + padX + 2, ty - 7.8, { font: 'F2', size: 8.2, color: st.accent });
      ty -= 10.5;
    }
    if (title) ty -= 2;
    for (const bl of bodyLines) {
      this.text(bl, MARGIN_X + padX + 2, ty - 7.4, { font: 'F1', size: 7.8, color: C.text });
      ty -= 10.4;
    }
    this.y = boxY - 6;
  }

  codeBlock(label, text, { size = 7.2 } = {}) {
    const padX = 10;
    const padY = 6;
    const lh = size * 1.36;
    const lines = wrapText(text, CONTENT_W - padX * 2 - 8, size, false);
    const headerH = label ? 11.5 : 0;
    const h = padY * 2 + headerH + lines.length * lh;

    if (h <= TOP_Y - BOTTOM_Y) {
      this.ensureSpace(h + 6);
    } else {
      this.ensureSpace(40);
    }

    const boxY = this.y - h;
    this.roundedRect(MARGIN_X, boxY, CONTENT_W, h, 5, { fill: C.slateBg, stroke: C.slateBorder, lineWidth: 0.65 });
    let ty = this.y - padY;
    if (label) {
      this.text(label, MARGIN_X + padX, ty - 7.2, { font: 'F2', size: 7.5, color: C.blueDark });
      ty -= headerH;
    }
    for (const ln of lines) {
      this.text(ln, MARGIN_X + padX, ty - size, { font: 'F1', size, color: C.navySoft });
      ty -= lh;
    }
    this.y = boxY - 6;
  }

  table(headers, rows, colWidths, { fontSize = 7.3, headerSize = 7.4, rowPadY = 4.5, checkboxCol = -1 } = {}) {
    const padX = 5;
    const lh = fontSize * 1.32;
    const drawHeader = () => {
      const h = headerSize + 10;
      this.ensureSpace(h + 24);
      const yTop = this.y;
      this.rect(MARGIN_X, yTop - h, CONTENT_W, h, { fill: C.navy });
      let cx = MARGIN_X;
      headers.forEach((hd, i) => {
        this.text(hd, cx + padX, yTop - h + 6, { font: 'F2', size: headerSize, color: C.white });
        cx += colWidths[i];
      });
      this.y -= h;
    };

    drawHeader();

    rows.forEach((row, rIdx) => {
      const cellLines = row.map((cell, ci) => {
        const extra = ci === checkboxCol ? 11 : 0;
        return wrapText(cell, colWidths[ci] - padX * 2 - extra, fontSize, ci === 0);
      });
      const maxLines = Math.max(1, ...cellLines.map((l) => l.length));
      const rowH = maxLines * lh + rowPadY * 2;

      if (this.y - rowH < BOTTOM_Y) {
        this.addPage();
        drawHeader();
      }

      const rowY = this.y - rowH;
      this.rect(MARGIN_X, rowY, CONTENT_W, rowH, {
        fill: rIdx % 2 === 1 ? C.slateBg : C.white,
        stroke: C.slateLine,
        lineWidth: 0.45,
      });

      let cx = MARGIN_X;
      row.forEach((_, ci) => {
        if (ci > 0) {
          this.line(cx, rowY, cx, this.y, C.slateLine, 0.35);
        }
        let textX = cx + padX;
        if (ci === checkboxCol) {
          this.rect(cx + padX, this.y - rowPadY - 7.5, 7, 7, { fill: C.white, stroke: C.blueDark, lineWidth: 0.65 });
          textX += 11;
        }
        let ty = this.y - rowPadY;
        for (const ln of cellLines[ci]) {
          this.text(ln, textX, ty - fontSize, {
            font: ci === 0 ? 'F2' : 'F1',
            size: fontSize,
            color: ci === 0 ? C.navy : C.text,
          });
          ty -= lh;
        }
        cx += colWidths[ci];
      });
      this.y = rowY;
    });
    this.y -= 9;
  }

  checklist(items, { size = 8.0 } = {}) {
    const lh = size * 1.38;
    for (const item of items) {
      const lines = wrapText(item, CONTENT_W - 18, size, false);
      const needed = lines.length * lh + 4;
      this.ensureSpace(needed);
      this.rect(MARGIN_X + 2, this.y - size - 0.5, 7.5, 7.5, { fill: C.white, stroke: C.blueDark, lineWidth: 0.7 });
      for (const ln of lines) {
        this.text(ln, MARGIN_X + 14, this.y - size, { font: 'F1', size, color: C.text });
        this.y -= lh;
      }
      this.y -= 2.5;
    }
    this.y -= 6;
  }

  finalizeHeadersAndFooters() {
    const total = this.pages.length;
    this.pages.forEach((p, idx) => {
      if (p.isCover) return;
      const saved = this.current;
      this.current = p;

      // En-tête discret
      this.rect(0, PAGE_H - 34, PAGE_W, 34, { fill: C.slateBg });
      this.line(0, PAGE_H - 34, PAGE_W, PAGE_H - 34, C.slateLine, 0.7);
      this.roundedRect(MARGIN_X, PAGE_H - 25, 14, 14, 3, { fill: C.navy });
      this.text('LL', MARGIN_X + 2.7, PAGE_H - 20.8, { font: 'F2', size: 6.8, color: C.cyan });
      this.text('LivraLink — Guide stratégique & opérationnel (Phases 1 à 8)', MARGIN_X + 20, PAGE_H - 20.8, {
        font: 'F2',
        size: 7.4,
        color: C.navy,
      });
      this.text('livralink.oxy-dev.cc', PAGE_W - MARGIN_X - 78, PAGE_H - 20.8, {
        font: 'F1',
        size: 7.3,
        color: C.blueDark,
      });

      // Pied de page
      this.line(MARGIN_X, 32, PAGE_W - MARGIN_X, 32, C.slateLine, 0.6);
      this.text('Cotonou • Abomey-Calavi • Parakou • Porto-Novo  |  Commission : 5 % / livraison  |  COD actif (SasPay Sandbox)', MARGIN_X, 20, {
        font: 'F1',
        size: 6.7,
        color: C.muted,
      });
      const pageLabel = `Page ${idx + 1} / ${total}`;
      this.text(pageLabel, PAGE_W - MARGIN_X - estimateTextWidth(pageLabel, 7.2, true), 20, {
        font: 'F2',
        size: 7.2,
        color: C.navy,
      });

      this.current = saved;
    });
  }

  buildBuffer() {
    this.finalizeHeadersAndFooters();

    // Construction des objets PDF
    const objects = [];
    const addObj = (body) => {
      objects.push(body);
      return objects.length;
    };

    const catalogId = addObj(''); // placeholder 1
    const pagesId = addObj('');   // placeholder 2
    const f1Id = addObj('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>');
    const f2Id = addObj('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>');
    const f3Id = addObj('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Oblique /Encoding /WinAnsiEncoding >>');

    const pageIds = [];
    for (const p of this.pages) {
      const streamData = p.cmds.join('\n');
      const contentId = addObj(
        `<< /Length ${Buffer.byteLength(streamData, 'latin1')} >>\nstream\n${streamData}\nendstream`
      );
      const pageId = addObj(
        `<< /Type /Page /Parent ${pagesId} 0 R /MediaBox [0 0 ${PAGE_W.toFixed(2)} ${PAGE_H.toFixed(2)}] ` +
          `/Resources << /Font << /F1 ${f1Id} 0 R /F2 ${f2Id} 0 R /F3 ${f3Id} 0 R >> >> /Contents ${contentId} 0 R >>`
      );
      pageIds.push(pageId);
    }

    objects[catalogId - 1] = `<< /Type /Catalog /Pages ${pagesId} 0 R >>`;
    objects[pagesId - 1] = `<< /Type /Pages /Kids [${pageIds.map((id) => `${id} 0 R`).join(' ')}] /Count ${pageIds.length} >>`;

    let pdf = '%PDF-1.4\n';
    const offsets = [0];
    for (let i = 0; i < objects.length; i++) {
      offsets.push(Buffer.byteLength(pdf, 'latin1'));
      pdf += `${i + 1} 0 obj\n${objects[i]}\nendobj\n`;
    }

    const xrefOffset = Buffer.byteLength(pdf, 'latin1');
    pdf += `xref\n0 ${objects.length + 1}\n`;
    pdf += '0000000000 65535 f \n';
    for (let i = 1; i <= objects.length; i++) {
      pdf += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`;
    }
    pdf += `trailer\n<< /Size ${objects.length + 1} /Root ${catalogId} 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`;

    return Buffer.from(pdf, 'latin1');
  }
}

function renderCoverPage(doc) {
  doc.addPage({ isCover: true });

  // Bandeau supérieur bleu/sombre
  doc.rect(0, PAGE_H - 350, PAGE_W, 350, { fill: C.navy });
  doc.rect(0, PAGE_H - 356, PAGE_W, 6, { fill: C.blue });

  // Badge logo vectoriel simplifié fidèle à icon.svg
  doc.roundedRect(MARGIN_X, PAGE_H - 115, 58, 58, 12, { fill: [0.09, 0.13, 0.24], stroke: C.cyan, lineWidth: 1.2 });
  doc.roundedRect(MARGIN_X + 12, PAGE_H - 96, 23, 18, 3, { fill: C.cyan });
  doc.roundedRect(MARGIN_X + 35, PAGE_H - 96, 12, 12, 2, { fill: C.blue });
  doc.rect(MARGIN_X + 15, PAGE_H - 76, 7, 7, { fill: C.white });
  doc.rect(MARGIN_X + 36, PAGE_H - 76, 7, 7, { fill: C.white });

  doc.text('Livra', MARGIN_X + 70, PAGE_H - 86, { font: 'F2', size: 28, color: C.white });
  doc.text('Link', MARGIN_X + 139, PAGE_H - 86, { font: 'F2', size: 28, color: C.cyan });
  doc.text('CONNECT & DELIVER  •  BÉNIN', MARGIN_X + 71, PAGE_H - 103, { font: 'F2', size: 8.5, color: [0.75, 0.85, 0.98] });

  // Titre principal
  doc.roundedRect(MARGIN_X, PAGE_H - 165, 228, 20, 4, { fill: C.blueDark });
  doc.text('DOCUMENT MAÎTRE  •  PHASES 1 À 8 VALIDÉES', MARGIN_X + 10, PAGE_H - 152, { font: 'F2', size: 8, color: C.white });

  doc.text('Guide stratégique, fonctionnel', MARGIN_X, PAGE_H - 210, { font: 'F2', size: 27, color: C.white });
  doc.text('et plan de lancement 30 jours', MARGIN_X, PAGE_H - 242, { font: 'F2', size: 27, color: C.white });

  doc.text(
    'Audit réel, inventaire corrigé, cibles, stratégie, scénarios vidéo, prompts IA en français,',
    MARGIN_X,
    PAGE_H - 275,
    { font: 'F1', size: 10.5, color: [0.82, 0.88, 0.96] }
  );
  doc.text(
    'contenus prêts à publier et calendrier éditorial exécutable jour par jour.',
    MARGIN_X,
    PAGE_H - 291,
    { font: 'F1', size: 10.5, color: [0.82, 0.88, 0.96] }
  );

  doc.text('Site officiel : https://livralink.oxy-dev.cc/', MARGIN_X, PAGE_H - 325, { font: 'F2', size: 10, color: C.cyan });

  // 4 cartes de repères clés
  const cards = [
    { val: '8 PHASES', sub: 'De l’audit au plan J1–J30', col: C.blueDark },
    { val: '5 %', sub: 'Commission par livraison', col: C.emerald },
    { val: '4 VILLES', sub: 'Cotonou • Calavi • Parakou • Porto-Novo', col: C.navy },
    { val: 'COD ACTIF', sub: 'SasPay en Sandbox (non annoncé live)', col: C.amber },
  ];
  const gap = 10;
  const cw = (CONTENT_W - gap * 3) / 4;
  const cy = PAGE_H - 438;
  cards.forEach((card, i) => {
    const cx = MARGIN_X + i * (cw + gap);
    doc.roundedRect(cx, cy, cw, 64, 6, { fill: C.slateBg, stroke: C.slateBorder, lineWidth: 0.7 });
    doc.rect(cx, cy + 59, cw, 5, { fill: card.col });
    doc.text(card.val, cx + 9, cy + 36, { font: 'F2', size: 12.2, color: card.col });
    const subLines = wrapText(card.sub, cw - 18, 6.8, false);
    subLines.forEach((sl, si) => {
      doc.text(sl, cx + 9, cy + 21 - si * 9.0, { font: 'F1', size: 6.8, color: C.muted });
    });
  });

  // Emplacement du sommaire dynamique (rempli juste avant buildBuffer)
  const tocTopY = PAGE_H - 472;
  doc.text('SOMMAIRE EXÉCUTIF', MARGIN_X, tocTopY, { font: 'F2', size: 11, color: C.navy });
  doc.line(MARGIN_X, tocTopY - 6, MARGIN_X + CONTENT_W, tocTopY - 6, C.blue, 1.2);

  // Règle d'or en bas de couverture
  doc.roundedRect(MARGIN_X, 56, CONTENT_W, 56, 6, { fill: C.blueLight, stroke: C.blueBorder, lineWidth: 0.8 });
  doc.text('RÈGLE D’OR DE CE GUIDE — FIDÉLITÉ PRODUIT & TRANSPARENCE', MARGIN_X + 12, 95, {
    font: 'F2',
    size: 8,
    color: C.blueDark,
  });
  doc.text(
    'Toutes les promesses présentées ici correspondent à l’état réel vérifié de LivraLink. Zéro faux chiffre, zéro faux témoignage,',
    MARGIN_X + 12,
    81,
    { font: 'F1', size: 7.8, color: C.text }
  );
  doc.text(
    'zéro promesse de paiement en ligne actif (SasPay en Sandbox), zéro mention d’application App Store / Play Store.',
    MARGIN_X + 12,
    69,
    { font: 'F1', size: 7.8, color: C.text }
  );

  return tocTopY;
}

function buildStrategyPdf() {
  const doc = new PdfDoc();
  const tocTopY = renderCoverPage(doc);

  // =========================================================================
  // PHASE 1 — AUDIT TECHNIQUE ET FONCTIONNEL
  // =========================================================================
  doc.phaseHeader(
    1,
    'Audit technique et fonctionnel complet',
    'Base factuelle extraite du code source réel — https://livralink.oxy-dev.cc/'
  );

  doc.sectionTitle('1.1 Synthèse de l’architecture réelle');
  doc.bullets([
    'Frontend : React 19, TypeScript, Vite 8, Tailwind CSS v4, Lucide Icons, Motion, Google Maps (@vis.gl/react-google-maps).',
    'PWA installable : vite-plugin-pwa + Workbox + Service Worker de notifications push (/public/sw-push.js).',
    'Backend unifié : Node.js / Express (server.ts) hébergé sur Firebase App Hosting / Cloud Run.',
    'Données & Auth : Firebase Authentication + Cloud Firestore (12 départements et 77 communes du Bénin répertoriés).',
    'Services confirmés opérationnels en production : site en ligne, Google Maps fonctionnel, service SMTP fonctionnel.',
    'Paiements : paiement à la livraison (COD / espèces) actif. SasPay est le seul prestataire en ligne retenu (actuellement en mode Sandbox). FedaPay a été définitivement supprimé.',
  ]);

  doc.sectionTitle('1.2 Charte graphique exacte (extraite du projet)');
  doc.table(
    ['Élément', 'Valeur officielle dans le code'],
    [
      ['Nom & baseline', 'LivraLink — « CONNECT & DELIVER » (logo) · « Connect & Deliver · Bénin »'],
      ['Logo officiel', '/public/icon.svg : carré sombre (#0f172a -> #090d16), camion bleu-cyan (#38bdf8 -> #2563eb) et motif de lien'],
      ['Police principale', 'Plus Jakarta Sans (graisses 400, 500, 600, 700, 800)'],
      ['Couleurs primaires', 'Bleu marque #1d4ed8 (blue-700), #2563eb (blue-600), accent cyan #38bdf8'],
      ['Fonds & statuts', 'Clair #faf8ff / #f8fafc · Sombre #0f172a / #1e293b · Livré emerald-600 · Alerte amber-500 · Échec red-500'],
    ],
    [135, CONTENT_W - 135]
  );

  doc.sectionTitle('1.3 Cartographie des 18 routes réelles');
  doc.table(
    ['Espace', 'Nombre d’écrans / routes', 'Détail des routes'],
    [
      ['Public & Auth', '5 routes', '/, /connexion-vendeur, /connexion-livreur, /inscription, /verification-email'],
      ['Espace Vendeur', '6 écrans', '/espace-vendeur, /nouvelle-livraison, /suivi, /rapports, /parametres, /messagerie'],
      ['Espace Livreur', '5 écrans', '/espace-livreur, /missions, /portefeuille, /parametres, /messagerie'],
      ['Admin & Fallback', '2 routes', '/admin (13 panneaux, 7 rôles RBAC) et /404'],
    ],
    [110, 120, CONTENT_W - 230]
  );

  doc.callout(
    'Alertes relevées lors de l’audit (à corriger avant grande campagne)',
    '1) Aucun espace client connecté ni page publique de suivi par lien URL (/suivi/:id) : le bouton « Lien suivi » copie /?track=CODE qui renvoie vers /.\n' +
      '2) L’assistant POD actuel fonctionne en 2 étapes (code OTP à 4 chiffres + signature tactile) sans étape photo obligatoire.\n' +
      '3) La LandingPage.tsx actuelle contient des chiffres non sourcés (-85%, 99,2%, +40%) et deux témoignages fictifs (Sarah Kouamé, Ibrahim Touré) à ne JAMAIS reprendre en publicité.',
    'amber'
  );

  // =========================================================================
  // PHASE 2 — PRÉSENTATION ET INVENTAIRE OFFICIEL (CORRIGÉ)
  // =========================================================================
  doc.phaseHeader(
    2,
    'Inventaire officiel des fonctionnalités (corrigé)',
    'Vocabulaire validé, comptages harmonisés, commission 5 %, SasPay Sandbox'
  );

  doc.sectionTitle('2.1 Charte de vocabulaire obligatoire');
  doc.table(
    ['Formulation bannie', 'Formulation officielle à utiliser partout'],
    [
      ['« Preuve irréfutable »', '« Preuve de livraison enregistrée et vérifiable »'],
      ['« Livreurs indépendants vérifiés »', '« Livreurs ayant effectué le processus de vérification »'],
      ['« Une équipe de supervision dédiée »', '« Des outils d’administration et de suivi des opérations »'],
      ['« Sans encombrer la mémoire »', '« Accessible depuis le navigateur et installable sur téléphone »'],
      ['« Réduction des délais » (sans donnée)', 'Aucune réduction chiffrée annoncée — parler de suivi clair et attribution structurée'],
    ],
    [220, CONTENT_W - 220],
    { fontSize: 6.9, rowPadY: 2.8 }
  );

  doc.sectionTitle('2.2 Paramètres commerciaux officiels confirmés');
  doc.callout(
    'Règles validées par le fondateur',
    '• Commission officielle : 5 % sur chaque livraison (toute ancienne mention de 0 % ou 200 FCFA est supprimée).\n' +
      '• Zones pilotes : Cotonou, Abomey-Calavi, Parakou et Porto-Novo (répertoire technique : 12 départements / 77 communes).\n' +
      '• État technique : plateforme en ligne et opérationnelle, Google Maps fonctionnel, service SMTP fonctionnel.\n' +
      '• Paiement : paiement à la livraison en espèces (COD) actif. SasPay est en mode Sandbox (ne pas promouvoir en live).',
    'emerald'
  );

  doc.sectionTitle('2.3 Espace Vendeur — 6 écrans / 9 fonctionnalités');
  doc.table(
    ['ID', 'Fonctionnalité', 'Statut', 'Intérêt concret & priorité marketing'],
    [
      ['V1', 'Tableau de bord vendeur', 'Opérationnel', 'KPI du jour (en cours, livrées, échecs, COD) · P2'],
      ['V2', 'Création rapide de livraison', 'Opérationnel', 'Véhicule (moto/tricycle/voiture/camionnette), urgence, tarif serveur · P1'],
      ['V3', 'Attribution & relance coursier', 'Opérationnel', 'Assignation manuelle ou auto GPS, expiration et relance en 1 clic · P1'],
      ['V4', 'Suivi 7 statuts + Google Maps', 'Opérationnel', 'Recherche/filtres + carte active + 7 statuts normalisés · P1'],
      ['V5', 'Code OTP & envoi WA / e-mail', 'Opérationnel', 'Code confidentiel 4 chiffres transmis via WhatsApp ou SMTP · P1'],
      ['V6', 'Partage « Lien suivi »', 'Partiel', 'Copie /?track=CODE (renvoie vers /) — ne pas vendre comme suivi public'],
      ['V7', 'Messagerie intégrée', 'Opérationnel', 'Chat par commande avec tags rapides (position, retard, OTP...) · P2'],
      ['V8', 'Rapports PDF & CSV/Excel', 'Opérationnel', 'Totaux par période, taux de réussite, COD encaissé, frais · P1'],
      ['V9', 'Paramètres & sécurité', 'Opérationnel', 'Infos boutique, thème clair/sombre, mot de passe · P3'],
    ],
    [28, 138, 76, CONTENT_W - 242],
    { fontSize: 6.8, rowPadY: 2.5 }
  );

  doc.sectionTitle('2.4 Espace Livreur — 5 écrans / 8 fonctionnalités');
  doc.table(
    ['ID', 'Fonctionnalité', 'Statut', 'Intérêt concret & priorité marketing'],
    [
      ['L1', 'Inscription & KYC', 'Opérationnel', 'Dépôt CNI/Passeport/Permis (recto-verso) ou CIP (recto) · P1'],
      ['L2', 'Disponibilité GPS (Maps)', 'Opérationnel', 'En ligne/hors ligne, réception de courses à proximité · P1'],
      ['L3', 'Acceptation / refus motivé', 'Opérationnel', 'Trajet, véhicule, COD et gain visibles avant choix · P2'],
      ['L4', 'Tournées multi-colis', 'Opérationnel', 'Regroupement jusqu’à 10 colis compatibles sur un axe · P1'],
      ['L5', 'Statuts & messagerie rapide', 'Opérationnel', 'Progression colis récupéré -> en cours + tags rapides · P2'],
      ['L6', 'Clôture POD (OTP + signature)', 'Opérationnel', 'Vérification OTP serveur + signature tactile au doigt · P1'],
      ['L7', 'Portefeuille commissions', 'Config. externe', 'Suivi solde et commission 5 % ; recharge SasPay en Sandbox · P2'],
      ['L8', 'Retraits sortants (PAYOUT)', 'Partiel / bloqué', 'Isolé (liste blanche IP marchand requise) — ne pas promettre'],
    ],
    [28, 138, 78, CONTENT_W - 244],
    { fontSize: 6.8, rowPadY: 2.5 }
  );

  doc.sectionTitle('2.5 Client final, Admin & Non disponible');
  doc.bullets([
    'Client final : aucun compte ni application à télécharger. Reçoit le code OTP via WhatsApp/e-mail, paie à la livraison (COD) et signe tactilement sur le smartphone du livreur.',
    'Console Admin (13 panneaux, 7 rôles RBAC) : annuaires, validation KYC, gestion litiges, moteur tarifaire, maintenance/alertes d’urgence, audit logs et sauvegardes.',
    'Non encore développé : page publique de suivi client (/suivi/:id), espace client connecté, applications natives iOS/Android.',
    'Config. externe à confirmer selon usage : SasPay Live (actuellement Sandbox), GEMINI_API_KEY (aide IA KYC), émission push temps réel native.',
  ], { size: 7.4, spaceAfter: 1 });

  // =========================================================================
  // PHASE 3 — PUBLICS CIBLES ET ARGUMENTS COMMERCIAUX
  // =========================================================================
  doc.phaseHeader(
    3,
    'Publics cibles et arguments commerciaux',
    'Ancrage terrain : Cotonou, Abomey-Calavi, Parakou et Porto-Novo'
  );

  doc.sectionTitle('3.1 Les 4 cibles prioritaires');
  doc.table(
    ['Cible', 'Douleurs principales', 'Promesse LivraLink', 'Preuve produit'],
    [
      ['Vendeurs social-commerce (P1)', 'Commandes noyées dans WhatsApp, appels incessants, litiges sans preuve, cahiers papier.', 'Centralisez vos expéditions, suivez chaque étape et exportez vos bilans.', '7 statuts + OTP/signature + PDF/CSV'],
      ['Livreurs indépendants (P1)', 'Adresses floues, trajets avec un seul colis, contestations de livraison non payées.', 'Missions claires autour de vous, colis regroupables et preuves protégées.', 'GPS Maps + tournées 10 colis + POD'],
      ['Boutiques & PME B2B (P2)', 'Manque de traçabilité comptable et suivi difficile des encaissements COD.', 'Pilotez vos livraisons avec des historiques propres et exportables.', 'Audit horodaté + PDF/CSV + outils admin'],
      ['Clients finaux (indirect)', 'Peur de payer sans garantie, méfiance envers les comptes à créer.', 'Aucun compte ni téléchargement : validez avec votre code et signature.', 'OTP 4 chiffres + signature + COD'],
    ],
    [108, 150, 145, CONTENT_W - 403],
    { fontSize: 7.2 }
  );

  doc.sectionTitle('3.2 Réponses prêtes aux objections courantes');
  doc.table(
    ['Objection fréquente', 'Réponse honnête et rassurante'],
    [
      ['« Je ne veux pas installer une app lourde. »', 'LivraLink est accessible depuis le navigateur et installable sur téléphone (PWA).'],
      ['« Mes clients ne voudront pas créer de compte. »', 'Aucun compte client requis : ils reçoivent le code OTP par WhatsApp ou e-mail et signent à la remise.'],
      ['« Comment être sûr que le colis est remis ? »', 'Clôture par code OTP à 4 chiffres + signature tactile : preuve de livraison enregistrée et vérifiable.'],
      ['« Pourquoi envoyer ma pièce d’identité (livreur) ? »', 'Le processus de vérification rassure les vendeurs et valorise les livreurs sérieux du réseau.'],
      ['« Suis-je obligé d’accepter chaque course ? »', 'Non : trajet, véhicule requis, COD et montant sont affichés avant d’accepter ou de refuser.'],
      ['« Quels sont vos frais ? »', 'La commission de la plateforme est claire : 5 % sur chaque livraison.'],
    ],
    [185, CONTENT_W - 185]
  );

  doc.sectionTitle('3.3 Accroches validées par cible');
  doc.bullets([
    'Globale : « LivraLink relie les vendeurs et les livreurs au Bénin avec un suivi clair en 7 étapes et une preuve de livraison enregistrée et vérifiable. »',
    'Vendeur : « Vos ventes se font sur WhatsApp, Instagram ou TikTok ? Gérez vos livraisons depuis votre navigateur, envoyez le code OTP au client et exportez vos rapports PDF ou CSV. »',
    'Livreur : « Effectuez votre vérification, activez votre GPS, acceptez les courses autour de vous, regroupez jusqu’à 10 colis compatibles et sécurisez chaque remise par OTP et signature. »',
  ]);

  // =========================================================================
  // PHASE 4 — STRATÉGIE DE COMMUNICATION
  // =========================================================================
  doc.phaseHeader(
    4,
    'Stratégie de communication',
    'Canaux, tonalité, 5 piliers, tunnel double-face et KPIs réalistes'
  );

  doc.sectionTitle('4.1 Objectifs & identité éditoriale');
  doc.bullets([
    'Équilibrer offre (livreurs ayant effectué le processus de vérification) et demande (vendeurs actifs) dans les 4 villes pilotes.',
    'Ton : français courant, clair, respectueux, pragmatique et professionnel — zéro jargon technique, zéro promesse chiffrée invérifiable.',
    'Signature visuelle : format vertical 9:16 mobile-first, sous-titres systématiques en Plus Jakarta Sans, palette #1d4ed8 / #2563eb / #0f172a / emerald-600.',
  ]);

  doc.sectionTitle('4.2 Stratégie par canal');
  doc.table(
    ['Canal', 'Rôle', 'Formats', 'Rythme'],
    [
      ['TikTok & Reels Instagram', 'Découverte & démos produit', 'Vidéos verticales 20–45 s (POV, démos, splits)', '3 à 4 / semaine'],
      ['Facebook (page + groupes)', 'Crédibilité & recrutement local', 'Vidéos sous-titrées, carrousels, appels par ville', '3 / semaine + relais'],
      ['WhatsApp (Statuts / DM)', 'Conversion directe & onboarding', 'Capsules 15–30 s, visuels uniques, liens directs', 'Quotidien'],
      ['YouTube Shorts', 'Capitalisation & mini-tutos', 'Recyclage TikTok/Reels + captures écran', '2 à 3 / semaine'],
      ['Prospection DM terrain', 'Amorçage des 4 villes pilotes', 'Messages personnalisés vendeurs / livreurs / PME', '10 à 15 / jour'],
    ],
    [125, 130, 175, CONTENT_W - 430]
  );

  doc.sectionTitle('4.3 Les 5 piliers de contenu');
  doc.bullets([
    '30 % — Démonstrations réelles du produit (création, 7 statuts, Google Maps, OTP + signature, PDF/CSV).',
    '25 % — Problèmes quotidiens -> Solution LivraLink (désordre WhatsApp, litiges, trajets à un seul colis).',
    '20 % — Confiance, sécurité & transparence (processus KYC, OTP, commission 5 %, COD actif).',
    '15 % — Guides pratiques & astuces (repères d’adresse au Bénin, tournées jusqu’à 10 colis, installation PWA).',
    '10 % — Coulisses, annonces par ville & vrais retours clients (uniquement authentiques et autorisés).',
  ]);

  doc.sectionTitle('4.4 Tunnel double-face & KPIs à suivre chaque semaine');
  doc.bullets([
    'Étape 1 — Amorcer l’offre livreurs dans chaque ville pilote (KYC validé + GPS actif).',
    'Étape 2 — Attirer les vendeurs sur les zones déjà couvertes (DM ciblés + démos 35 s).',
    'Étape 3 — Accompagner jusqu’à la 1re livraison complète (OTP + signature + rapport PDF).',
    'KPIs suivis par ville : vues/partages, clics vers livralink.oxy-dev.cc, inscriptions vendeurs & livreurs, dossiers KYC validés, % de vendeurs ayant créé >= 1 course, % de livreurs ayant clôturé >= 1 POD, motifs d’échec documentés.',
  ]);

  doc.callout(
    'Réponse standard sur le paiement en ligne (SasPay)',
    '« Actuellement, les livraisons fonctionnent avec le paiement à la livraison en espèces (COD). L’intégration du paiement en ligne SasPay est en phase de test (Sandbox) et sera annoncée dès son activation définitive. »',
    'blue'
  );

  // =========================================================================
  // PHASE 5 — SCÉNARIOS AUDIOVISUELS
  // =========================================================================
  doc.phaseHeader(
    5,
    'Scénarios audiovisuels complets',
    'Bible personnages, film institutionnel 75 s, pub 35 s et 6 capsules courtes'
  );

  doc.sectionTitle('5.1 Personnages récurrents & ambiance');
  doc.bullets([
    'Nadège (~28 ans, Vendeuse à Cotonou) : chemise bleu ciel, boutique lumineuse, colis soignés sur comptoir clair.',
    'Koffi (~30 ans, Livreur indépendant) : polo bleu marine #0f172a, casque sobre noir/bleu, sac ardoise sans marque.',
    'Mireille (~26 ans, Cliente finale) : chemisier crème, portail résidentiel ou entrée de bureau lumineuse.',
    'Audio : afrobeat instrumental léger (-18 dB sous voix off), double bip vert à la validation POD, voix off française chaleureuse.',
  ]);

  doc.sectionTitle('5.2 Vidéo institutionnelle « Du message au colis remis » (75 s)');
  doc.table(
    ['Timing', 'Visuel / Action', 'Voix off résumée'],
    [
      ['00–08 s', 'Boutique de Nadège, pluie de messages, cahier papier.', '« Vendre sur WhatsApp/IG/TikTok va vite. Organiser les livraisons, beaucoup moins. »'],
      ['08–17 s', 'Elle ouvre LivraLink sur son navigateur mobile.', '« LivraLink relie vendeurs et livreurs, accessible depuis le navigateur et installable sur téléphone. »'],
      ['17–28 s', 'Création course : commune, véhicule, tarif affiché.', '« En quelques gestes, la livraison est créée avec tarif affiché et infos claires. »'],
      ['28–40 s', 'Split-screen avec Koffi sur sa moto (GPS Google Maps).', '« Livreurs ayant effectué le processus de vérification ; regroupement possible jusqu’à 10 colis. »'],
      ['40–52 s', 'Animation 7 statuts + envoi code OTP WA/e-mail.', '« 7 statuts clairs. Le client n’a aucun compte à créer : code secret reçu par WA ou e-mail. »'],
      ['52–64 s', 'Remise à Mireille : espèces COD + OTP + signature tactile.', '« Paiement à la livraison, code 4 chiffres et signature : preuve enregistrée et vérifiable. »'],
      ['64–70 s', 'Export PDF/CSV le soir chez Nadège.', '« Rapports PDF/CSV, outils d’administration, commission transparente de 5 % par livraison. »'],
      ['70–75 s', 'Carton sombre #0f172a + logo + 4 villes pilotes.', '« LivraLink. Connect & Deliver. Cotonou, Abomey-Calavi, Parakou et Porto-Novo. »'],
    ],
    [52, 198, CONTENT_W - 250],
    { fontSize: 7.2 }
  );

  doc.sectionTitle('5.3 Publicité dynamique — Reels / TikTok / Shorts (35 s, 9:16)');
  doc.table(
    ['Timing', 'Plan rapide', 'Texte incrusté à l’écran'],
    [
      ['00–03 s', 'Nadège face caméra, téléphone qui sonne sans arrêt.', '« LE LIVREUR EST OÙ ? »'],
      ['03–09 s', 'Swipe bleu -> écran création LivraLink.', 'Création simple · 100 % navigateur & PWA'],
      ['09–16 s', 'Koffi reçoit la mission sur Google Maps, récupère.', '7 statuts normalisés + GPS'],
      ['16–25 s', 'Espèces COD + OTP 4 chiffres + signature tactile.', 'OTP + Signature = Preuve vérifiable [OK]'],
      ['25–30 s', 'Clic sur Exporter PDF en boutique.', 'Rapports PDF/CSV · Commission 5 %'],
      ['30–35 s', 'Carton final LivraLink.', 'livralink.oxy-dev.cc (Vendeurs & Livreurs)'],
    ],
    [52, 235, CONTENT_W - 287]
  );

  doc.sectionTitle('5.4 Série des 6 capsules courtes par fonctionnalité (20–30 s)');
  doc.bullets([
    'Épisode 1 (22 s · Vendeurs) — Création rapide & choix véhicule (moto, tricycle, voiture, camionnette) + tarif serveur.',
    'Épisode 2 (25 s · Vendeurs) — Les 7 statuts normalisés & suivi Google Maps en temps réel.',
    'Épisode 3 (28 s · Tous) — Remise sécurisée COD + code OTP 4 chiffres + signature tactile (zéro compte client).',
    'Épisode 4 (25 s · Livreurs) — Tournées multi-colis : regrouper jusqu’à 10 colis compatibles sur un même axe.',
    'Épisode 5 (22 s · Vendeurs/Livreurs) — Messagerie intégrée (tags rapides) & pont WhatsApp / e-mail OTP.',
    'Épisode 6 (28 s · PME/Livreurs) — Rapports PDF/CSV, vérification KYC (CNI/Passeport/Permis/CIP) & transparence 5 %.',
  ]);

  // =========================================================================
  // PHASE 6 — PROMPTS VIDÉO IA EN FRANÇAIS
  // =========================================================================
  doc.phaseHeader(
    6,
    'Prompts de génération vidéo IA (en français)',
    'Format vertical 9:16 • Sans faux texte IA • Prêts à copier-coller (Veo, etc.)'
  );

  doc.sectionTitle('6.1 Blocs de cohérence à réutiliser dans chaque prompt');
  doc.codeBlock(
    'PERSONNAGE_NADEGE (Vendeuse)',
    'Femme béninoise confiante d’environ 28 ans, sourire naturel chaleureux, tresses noires soignées attachées en chignon bas, chemise boutonnée en coton bleu ciel impeccable, petites boucles d’oreilles dorées discrètes, dans une boutique urbaine moderne et lumineuse à Cotonou au Bénin, avec des colis kraft et blancs proprement emballés posés sur un comptoir en bois clair.'
  );
  doc.codeBlock(
    'PERSONNAGE_KOFFI (Livreur)',
    'Homme béninois fiable d’environ 30 ans, cheveux courts soignés, expression calme et concentrée, polo bleu marine sombre propre (#0f172a), casque moto jet noir mat avec visière transparente, sac isotherme de livraison carré gris ardoise sans aucun logo ni marque tierce, à côté d’une moto urbaine moderne et bien entretenue.'
  );
  doc.codeBlock(
    'PERSONNAGE_MIREILLE (Cliente finale)',
    'Femme béninoise souriante d’environ 26 ans, tresses naturelles mi-longues, chemisier crème élégant et décontracté, debout devant un portail résidentiel moderne ensoleillé ou une entrée de bureau lumineuse à Cotonou au Bénin.'
  );
  doc.codeBlock(
    'STYLE_GLOBAL & CONSIGNES_NEGATIVES',
    'STYLE_GLOBAL : Format vertical 9:16, prise de vue publicitaire photoréaliste, objectif 35 mm, lumière naturelle chaude d’Afrique de l’Ouest, faible profondeur de champ, touches de bleu cobalt (#2563eb) et gris ardoise foncé (#0f172a), textures de peau naturelles, caméra stabilisée (gimbal), 24 ips.\nCONSIGNES_NEGATIVES : visages flous, mains déformées, doigts supplémentaires, moto déformée, texte illisible ou inventé, faux logos, filigranes, rendu dessin animé, ambiance sombre, clichés misérabilistes, colis qui flottent, terminal carte bancaire, faux texte d’application.'
  );

  doc.sectionTitle('6.2 Les 8 plans clés (film institutionnel & pub 35 s)');
  doc.codeBlock('Plan 1 — Désordre des messages (0–8 s)', 'Plan publicitaire vertical 9:16 photoréaliste. [PERSONNAGE_NADEGE] entourée de trois colis emballés et d’un cahier ouvert. Son smartphone vibre plusieurs fois ; elle soupire légèrement, dépassée par les messages manuels. Lent travelling avant, lumière naturelle. [STYLE_GLOBAL] [CONSIGNES_NEGATIVES]');
  doc.codeBlock('Plan 2 — Soulagement sur navigateur (8–17 s)', 'Gros plan vers plan moyen vertical 9:16. [PERSONNAGE_NADEGE] sourit, écarte son cahier, prend son smartphone et touche calmement une interface bleu et blanc sans texte lisible (léger reflet bleu #2563eb). Mouvement fluide en arc. [STYLE_GLOBAL] [CONSIGNES_NEGATIVES]');
  doc.codeBlock('Plan 3 — Préparation du colis (17–28 s)', 'Gros plan en plongée légère, vertical 9:16. Les mains de [PERSONNAGE_NADEGE] ferment proprement un carton avec du ruban transparent, puis saisissent une info sur son smartphone posé à côté. Lumière naturelle nette, fine touche bleu cobalt. [STYLE_GLOBAL] [CONSIGNES_NEGATIVES]');
  doc.codeBlock('Plan 4 — Livreur connecté à l’arrêt (28–40 s)', 'Plan vertical 9:16 sur une avenue pavée ensoleillée de Cotonou. [PERSONNAGE_KOFFI] sur sa moto à l’arrêt au bord du trottoir, consulte brièvement son smartphone avec un hochement rassurant et ajuste son sac gris ardoise sans logo. [STYLE_GLOBAL] [CONSIGNES_NEGATIVES]');
  doc.codeBlock('Plan 5 — Prise en charge boutique (40–48 s)', 'Plan chaleureux vertical 9:16 devant la vitrine. [PERSONNAGE_NADEGE] remet un colis kraft scellé à [PERSONNAGE_KOFFI], échange de sourires professionnels. Soleil doux de fin de matinée, léger travelling fluide. [STYLE_GLOBAL] [CONSIGNES_NEGATIVES]');
  doc.codeBlock('Plan 6 — Trajet urbain fluide (48–54 s)', 'Plan dynamique vertical 9:16, angle avant-latéral. [PERSONNAGE_KOFFI] conduit sa moto propre sur un boulevard moderne ensoleillé de Cotonou, deux mains au guidon, sac stable dans le dos. Léger flou de mouvement naturel. [STYLE_GLOBAL] [CONSIGNES_NEGATIVES]');
  doc.codeBlock('Plan 7 — Remise COD + OTP + signature (54–64 s)', 'Plan à deux vertical 9:16 devant une entrée lumineuse. [PERSONNAGE_KOFFI] remet le colis à [PERSONNAGE_MIREILLE]. Elle lui tend des billets (paiement à la livraison), sourit et signe au doigt sur l’écran vierge propre du smartphone. Anatomie des mains très naturelle. [STYLE_GLOBAL] [CONSIGNES_NEGATIVES]');
  doc.codeBlock('Plan 8 — Fin de journée sereine (64–70 s)', 'Plan doré de fin d’après-midi, vertical 9:16. [PERSONNAGE_NADEGE] assise au comptoir rangé avec une tasse de thé, regardant son ordinateur et son smartphone avec un sourire satisfait. Espace libre en haut pour incruster le logo. [STYLE_GLOBAL] [CONSIGNES_NEGATIVES]');

  doc.sectionTitle('6.3 Prompts courts des 6 épisodes fonctionnalités');
  doc.codeBlock('Ép. 1 — Création & véhicules', 'Gros plan vertical 9:16. [PERSONNAGE_NADEGE] tape sur son smartphone ; à travers la vitrine passent moto, tricycle cargo et petite fourgonnette blanche. Changement de mise au point fluide. [STYLE_GLOBAL] [CONSIGNES_NEGATIVES]');
  doc.codeBlock('Ép. 2 — 7 statuts & Google Maps', 'Plan vertical 9:16 à belle profondeur de champ. [PERSONNAGE_NADEGE] rassurée devant son smartphone à lueur bleue. Tiers supérieur dégagé pour superposer au montage les 7 statuts réels et la carte Google Maps. [STYLE_GLOBAL] [CONSIGNES_NEGATIVES]');
  doc.codeBlock('Ép. 3 — Focus signature tactile', 'Macro-plan vertical 9:16. L’index droit de [PERSONNAGE_MIREILLE] trace une signature fluide sur l’écran en verre vierge du smartphone tenu par [PERSONNAGE_KOFFI]. Cinq doigts anatomiques précis, aucun texte écran. [STYLE_GLOBAL] [CONSIGNES_NEGATIVES]');
  doc.codeBlock('Ép. 4 — Tournées multi-colis', 'Plan moyen vertical 9:16. [PERSONNAGE_KOFFI] à côté de sa moto garée range 4 à 5 colis kraft dans son spacieux sac gris ardoise sans marque et ferme la glissière avec assurance. [STYLE_GLOBAL] [CONSIGNES_NEGATIVES]');
  doc.codeBlock('Ép. 5 — Messagerie rapide', 'Plan vertical 9:16 épuré. [PERSONNAGE_KOFFI], garé à l’ombre, envoie une mise à jour en un geste sur son smartphone puis le range. Cadrage dégagé pour incruster les bulles de chat au montage. [STYLE_GLOBAL] [CONSIGNES_NEGATIVES]');
  doc.codeBlock('Ép. 6 — Rapports PDF/CSV & KYC', 'Plan vertical 9:16 dans un petit bureau lumineux à Cotonou. [PERSONNAGE_NADEGE] devant son ordinateur portable et smartphone éclairés de doux reflets bleu foncé et vert émeraude (sans texte lisible). [STYLE_GLOBAL] [CONSIGNES_NEGATIVES]');

  doc.callout(
    'Montage recommandé (CapCut / Premiere / DaVinci)',
    'Superposez toujours vos vraies captures d’écran de livralink.oxy-dev.cc (création, 7 statuts, Maps, OTP + signature, PDF), le vrai logo /public/icon.svg et des sous-titres Plus Jakarta Sans. Ne laissez jamais un générateur IA écrire le logo ou l’interface.',
    'slate'
  );

  // =========================================================================
  // PHASE 7 — CONTENUS ÉCRITS PRÊTS À PUBLIER
  // =========================================================================
  doc.phaseHeader(
    7,
    'Contenus écrits prêts à publier',
    'Bios, posts réseaux sociaux, DM de prospection, message OTP, page d’accueil & FAQ'
  );

  doc.sectionTitle('7.1 Bios officielles');
  doc.bullets([
    'TikTok / IG : « LivraLink — Connect & Deliver | Reliez vos ventes WA/IG/TikTok aux livreurs. 7 statuts clairs • OTP + signature • PDF/CSV. Cotonou, Abomey-Calavi, Parakou, Porto-Novo -> livralink.oxy-dev.cc »',
    'Facebook : « Plateforme web accessible depuis le navigateur et installable sur téléphone qui relie vendeurs et livreurs au Bénin. 7 statuts + Google Maps, OTP + signature tactile, rapports PDF/CSV, COD. Commission : 5 % / livraison. »',
    'WhatsApp Business : « LivraLink • Logistique urbaine (Cotonou, Abomey-Calavi, Parakou, Porto-Novo). Inscription vendeurs & livreurs : https://livralink.oxy-dev.cc/ »',
  ]);

  doc.sectionTitle('7.2 Posts réseaux sociaux (résumé prêt à copier)');
  doc.codeBlock(
    'Post 1 — Lancement général (FB / IG / WA)',
    'Vos livraisons méritent mieux qu’un fil WhatsApp interminable. Avec LivraLink (accessible depuis le navigateur et installable sur téléphone) : tarif affiché avant validation, 7 statuts normalisés avec Google Maps, remise sécurisée par code OTP 4 chiffres + signature tactile, paiement à la livraison (COD) et rapports PDF/CSV. Commission transparente : 5 % sur chaque livraison. Déployé à Cotonou, Abomey-Calavi, Parakou et Porto-Novo -> https://livralink.oxy-dev.cc/'
  );
  doc.codeBlock(
    'Post 2 — Spécial Vendeurs social-commerce',
    'Vous vendez sur WhatsApp, Instagram ou TikTok ? Choisissez le véhicule adapté (moto, tricycle, voiture, camionnette), suivez les 7 statuts de En attente à Livrée, envoyez le code OTP à votre client (aucun compte requis pour lui) et exportez vos bilans PDF/CSV en un clic -> https://livralink.oxy-dev.cc/'
  );
  doc.codeBlock(
    'Post 3 — Recrutement Livreurs (4 villes pilotes)',
    'Livreurs à Cotonou, Abomey-Calavi, Parakou et Porto-Novo : voyez le trajet, le véhicule requis et le montant avant d’accepter ou de refuser. Activez Google Maps, regroupez jusqu’à 10 colis compatibles sur un même axe et protégez chaque remise par OTP + signature. Commission : 5 % par livraison. Complétez votre vérification sur https://livralink.oxy-dev.cc/'
  );
  doc.codeBlock(
    'Post 4 — Transparence (commission 5 % & paiement COD)',
    'Parlons clair : commission de 5 % sur chaque livraison, paiement à la livraison en espèces (COD). Le paiement en ligne via SasPay est actuellement en phase de test (Sandbox) et sera annoncé dès son activation. Des outils d’administration et de suivi encadrent les opérations -> https://livralink.oxy-dev.cc/'
  );

  doc.sectionTitle('7.3 Messages DM & WhatsApp prêts à envoyer');
  doc.codeBlock(
    'DM Vendeur',
    'Bonjour [Prénom/Boutique] ! Je vous présente LivraLink (https://livralink.oxy-dev.cc/), déjà en ligne à [ville pilote]. Gérez vos livraisons sans cahier : 7 statuts avec Google Maps, code OTP client (aucun compte requis), signature tactile et rapports PDF/CSV. Commission claire : 5 %, paiement à la livraison (COD). Souhaitez-vous une courte présentation pour tester ?'
  );
  doc.codeBlock(
    'DM Livreur',
    'Bonjour [Prénom] ! LivraLink recrute des livreurs (moto, tricycle, voiture, camionnette) à [ville pilote] sur https://livralink.oxy-dev.cc/. Infos visibles avant d’accepter/refuser, regroupement jusqu’à 10 colis compatibles, remise sécurisée OTP + signature, commission de 5 % par livraison. Créez votre compte et complétez la vérification directement sur le site !'
  );
  doc.codeBlock(
    'Message Vendeur -> Client final (code OTP)',
    'Bonjour [Nom du client], votre commande [#LL-XXXX] est prête avec LivraLink. Votre code secret de réception (OTP) est : [XXXX]. À l’arrivée du livreur, réglez en espèces (si non réglé), communiquez ce code et signez sur son écran. Aucun compte ni téléchargement requis. Merci pour votre confiance !'
  );

  doc.sectionTitle('7.4 Textes propres recommandés pour la page d’accueil & FAQ');
  doc.bullets([
    'Hero conseillé : « Organisez vos livraisons au Bénin avec clarté et traçabilité. » (remplace les chiffres -85% / 99,2% / +40% et témoignages fictifs).',
    '3 engagements : (1) 7 statuts clairs, (2) OTP + signature tactile enregistrés et vérifiables, (3) Commission transparente de 5 % & COD.',
    'FAQ clé : Pas sur Play Store / App Store (navigateur + PWA installable) • Commission 5 % • COD actif (SasPay en Sandbox) • Zéro compte client • Déploiement prioritaire Cotonou / Calavi / Parakou / Porto-Novo (77 communes répertoriées).',
  ]);

  // =========================================================================
  // PHASE 8 — CHECKLIST & CALENDRIER ÉDITORIAL 30 JOURS
  // =========================================================================
  doc.phaseHeader(
    8,
    'Plan d’exécution & calendrier éditorial 30 jours',
    'Feuille de route imprimable avec cases à cocher pour suivre chaque étape'
  );

  doc.sectionTitle('8.1 Checklist pré-lancement (J-3 à J0)');
  doc.checklist([
    'Vérifier dans /admin que le réglage de commission reflète bien la règle officielle (5 % par livraison).',
    'Confirmer un premier noyau de livreurs validés dans Cotonou, Abomey-Calavi, Parakou et Porto-Novo.',
    'Remplacer dans LandingPage.tsx les statistiques non vérifiées (-85%, 99,2%, +40%) et témoignages fictifs par les textes propres de la Phase 7.',
    'Enregistrer 4 courtes captures d’écran réelles sur téléphone (création, 7 statuts + Maps, OTP + signature, export PDF/CSV).',
    'Monter la vidéo institutionnelle 75 s et la pub dynamique 35 s à partir des plans IA de la Phase 6.',
    'Mettre à jour les bios TikTok / Instagram / Facebook / WhatsApp Business avec https://livralink.oxy-dev.cc/.',
  ], { size: 7.0 });

  doc.sectionTitle('8.2 Calendrier éditorial — Semaines 1 & 2 (J1 à J14)');
  doc.table(
    ['Jour', 'Canal', 'Contenu à publier', 'Action terrain quotidienne'],
    [
      ['J1', 'FB / WA / IG', 'Post 1 — Lancement général + visuel charte', 'Partage réseau proche & premiers groupes'],
      ['J2', 'TikTok / Reels', 'Vidéo institutionnelle 75 s', 'Répondre à tous les commentaires < 2 h'],
      ['J3', 'FB groupes / WA', 'Post 3 — Recrutement livreurs (Cotonou/Calavi)', '15 DM Livreurs ciblés'],
      ['J4', 'WA Statut', 'Visuel « Devenir livreur : KYC + GPS »', 'Valider les premiers dossiers KYC'],
      ['J5', 'TikTok / Reels', 'Épisode 4 — Tournées multi-colis (10 colis)', '15 DM Livreurs (Parakou/Porto-Novo)'],
      ['J6', 'FB / IG', 'Post 5 — Transparence (5 %, COD, PWA)', 'Épingler la FAQ officielle'],
      ['J7', 'WA Statut', 'Récap semaine 1 + lien inscription', 'Compter les livreurs validés par ville'],
      ['J8', 'TikTok / Reels', 'Pub dynamique 35 s (« Le livreur est où ? »)', '15 DM Vendeurs (Cotonou)'],
      ['J9', 'FB / IG', 'Post 2 — Spécial Vendeurs social-commerce', 'Envoyer le lien direct d’inscription'],
      ['J10', 'TikTok / Reels', 'Épisode 1 — Création & choix véhicule', '15 DM Vendeurs (Abomey-Calavi)'],
      ['J11', 'WA Statut', 'Tuto 3 étapes : installer la PWA sur mobile', 'Relance douce des inscrits inactifs'],
      ['J12', 'TikTok / Reels', 'Épisode 2 — 7 statuts & Google Maps', '15 DM Vendeurs (Parakou/Porto-Novo)'],
      ['J13', 'FB groupes', 'Post 6 — Appel local Cotonou / Calavi', 'Relais groupes commerçants'],
      ['J14', 'WA Statut', 'Modèle message OTP vendeur -> client', 'Bilan semaine 2 : 1res courses clôturées'],
    ],
    [40, 82, 195, CONTENT_W - 317],
    { fontSize: 6.3, headerSize: 6.8, rowPadY: 1.75, checkboxCol: 0 }
  );

  doc.sectionTitle('8.3 Calendrier éditorial — Semaines 3 & 4 (J15 à J30)');
  doc.table(
    ['Jour', 'Canal', 'Contenu à publier', 'Action terrain quotidienne'],
    [
      ['J15', 'TikTok / Reels', 'Épisode 3 — OTP 4 chiffres + signature tactile', '10 DM Vendeurs qualifiés'],
      ['J16', 'FB / IG', 'Post 4 — Confiance & preuve POD', 'Répondre aux sceptiques avec lien FAQ'],
      ['J17', 'TikTok / Reels', 'Épisode 5 — Messagerie & pont WA/e-mail', 'Recueillir les retours des 1ers vendeurs'],
      ['J18', 'WA Statut', 'Mini-FAQ : « Zéro compte requis pour le client »', 'Identifier 2–3 vrais témoins volontaires'],
      ['J19', 'FB groupes', 'Post 6 — Appel local Parakou / Porto-Novo', '15 DM locaux Parakou & Porto-Novo'],
      ['J20', 'TikTok / Reels', 'Épisode 6 — Rapports PDF/CSV, KYC & 5 %', 'Préparer bilan interne (vrais chiffres)'],
      ['J21', 'WA Statut', 'Rappel des 4 villes pilotes + lien direct', 'Analyser les motifs d’échec documenté'],
      ['J22', 'FB / LinkedIn', 'Carrousel B2B : pilotage COD + exports PDF/CSV', '10 DM Boutiques structurées / PME'],
      ['J23', 'TikTok / Reels', 'Variante Pub 35 s (accroche sans cahier papier)', 'Tester la nouvelle accroche 3 premières s'],
      ['J24', 'WA / FB', 'FAQ complète en 6 points (Phase 7)', 'Lever les objections reçues depuis J1'],
      ['J25', 'TikTok / Reels', 'Astuce : bien formuler un repère d’adresse', 'Relancer 10 vendeurs sans 1re course'],
      ['J26', 'FB / IG', 'Vrai retour utilisateur autorisé (sinon focus produit)', 'Demander accord pour publier un avis réel'],
      ['J27', 'TikTok / Reels', 'Rediffusion Épisode 4 (Tournées multi-colis)', 'Renforcer la ville la moins fournie'],
      ['J28', 'WA Statut', 'Rappel sobre : 5 %, COD, 7 statuts, OTP + sign.', 'Tester la réactivité SMTP & WhatsApp'],
      ['J29', 'FB / IG', 'Dernier appel du mois vers livralink.oxy-dev.cc', 'Relance douce des prospects DM'],
      ['J30', 'Interne', 'Bilan complet mois 1 (données réelles)', 'Décisions mois 2 (voir règles ci-dessous)'],
    ],
    [40, 82, 195, CONTENT_W - 317],
    { fontSize: 6.3, headerSize: 6.8, rowPadY: 1.75, checkboxCol: 0 }
  );

  doc.sectionTitle('8.4 Routine quotidienne (30–45 min) & règles de décision au Jour 30');
  doc.bullets([
    'Routine : 10 min publication + statut WA • 15 min prospection 10–15 DM • 10 min réponses/KYC/suivi courses • 5 min prise de notes des objections.',
    'Extension géographique : n’élargir hors des 4 villes pilotes qu’après un équilibre sain commandes/livreurs dans Cotonou, Abomey-Calavi, Parakou et Porto-Novo.',
    'SasPay Live : ne communiquer sur le paiement en ligne Mobile Money qu’après activation définitive en production et validation de transactions réelles.',
    'Preuves sociales & évolution produit : publier uniquement de vrais témoignages autorisés ; prioriser ensuite une page publique /suivi/:id si les vendeurs la réclament.',
  ], { size: 7.0, spaceAfter: 1 });

  // --- Remplissage dynamique du sommaire sur la page de couverture ---
  const cover = doc.pages[0];
  const savedCurrent = doc.current;
  doc.current = cover;
  let sy = tocTopY - 26;
  doc.toc.forEach((entry, idx) => {
    if (idx % 2 === 1) {
      doc.rect(MARGIN_X, sy - 6, CONTENT_W, 20, { fill: C.slateBg });
    }
    doc.text(entry.label, MARGIN_X + 8, sy + 1, { font: 'F2', size: 9.0, color: C.navy });
    const pStr = `p. ${entry.page}`;
    doc.text(pStr, MARGIN_X + CONTENT_W - estimateTextWidth(pStr, 9.0, true) - 8, sy + 1, {
      font: 'F2',
      size: 9.0,
      color: C.blueDark,
    });
    sy -= 22;
  });
  doc.current = savedCurrent;

  return doc.buildBuffer();
}

const outputArg = process.argv[2] || path.join('docs', 'LIVRALINK_GUIDE_STRATEGIQUE_8_PHASES.pdf');
const outputPath = path.resolve(process.cwd(), outputArg);
fs.mkdirSync(path.dirname(outputPath), { recursive: true });

const pdfBuffer = buildStrategyPdf();
fs.writeFileSync(outputPath, pdfBuffer);
console.log(`PDF généré avec succès : ${outputPath} (${pdfBuffer.length} octets)`);
