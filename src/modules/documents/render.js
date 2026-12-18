// Renders a built document (title + sections of rows) as PDF, PowerPoint or
// Excel. PDFs follow the official DSU template (see the PDF section); decks
// and workbooks use the placement cell's navy layout with a navy header row.
// Renderers only format what the database returned; they never compute data.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import ExcelJS from "exceljs";
import PDFDocument from "pdfkit";
import PptxGenJS from "pptxgenjs";
import { formatDate, formatDateTime } from "../../lib/dates.js";

export const FORMATS = Object.freeze({
  pdf: { mime: "application/pdf", ext: "pdf" },
  pptx: { mime: "application/vnd.openxmlformats-officedocument.presentationml.presentation", ext: "pptx" },
  xlsx: { mime: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", ext: "xlsx" },
});

const C = {
  navy: "0B1F3A",
  blue: "007DC6",
  yellow: "FFD400",
  ink: "1F2937",
  muted: "5B6472",
  rule: "D9DEE7",
  zebra: "F4F6FA",
  white: "FFFFFF",
};
// Chart colours from the DSU template deck: navy and amber lead (as on its
// "5 years" chart), then the template blues; stacked parts of a whole use the
// ordinal Regular..Mega ramp in steps of the template blue; pie slices cycle
// through a longer palette in the same family.
const SERIES = ["1F3864", "F2A541", "2F5597", "8EAADB"];
const RAMP = ["BDD0EE", "8EAADB", "4472C4", "1F3864"];
const SLICES = ["1F3864", "F2A541", "2F5597", "8EAADB", "C9761E", "5C6B80", "BDD0EE", "E8C07A", "3F8F6B", "A5A5A5"];
const seriesColors = (chart) =>
  chart.type === "pie" ? SLICES : (chart.type === "stacked" ? RAMP : SERIES).slice(0, chart.values.length);
/** Passing-out years a document covers, as "2026" or "2022 – 2026" (consecutive) or "2022, 2024". */
export function batchLabel(batches) {
  const years = [...new Set((batches ?? []).map(String).filter((b) => /^20\d{2}$/.test(b)))].sort();
  if (!years.length) return null;
  if (years.length === 1) return years[0];
  const run = years.every((y, i) => i === 0 || Number(y) === Number(years[i - 1]) + 1);
  return run ? `${years[0]} – ${years.at(-1)}` : years.join(", ");
}

// ------------------------------------------------------------------ values
const NUMERIC = new Set(["int", "num", "lpa", "pct"]);
const number = (v) => (v === null || v === undefined || v === "" ? null : Number(v));

export function formatValue(value, type) {
  if (value === null || value === undefined || value === "") return "-";
  if (typeof value === "boolean") return value ? "Yes" : "No";
  switch (type) {
    case "int": return Math.round(Number(value)).toLocaleString("en-IN");
    case "num": return Number(value).toFixed(2);
    case "lpa": return `${Number(Number(value).toFixed(2))}`;
    case "pct": return `${Number(value).toFixed(1)}%`;
    case "date": return formatDate(value, String(value));
    default: return String(value).replace(/\s+/g, " ").trim();
  }
}

const cellText = (section, row, col) => formatValue(row[col.key], col.type);
// A chart category label; date columns read as dd/mm/yyyy.
const chartLabel = (section, value, empty) =>
  value === null || value === undefined ? empty
    : section.columns.find((c) => c.key === section.chart.label)?.type === "date" ? formatDate(value, String(value)) : String(value);

function stamp(doc) {
  return `${formatDateTime(doc.generatedAt)} IST`;
}

const footerText = (doc) =>
  `Dayananda Sagar University · Training & Placement Cell · Generated ${stamp(doc)}${doc.includesContacts ? " · Contains student contact details: handle as confidential" : " · Internal"}`;

// The analyst's write-up, in reading order. Empty groups are left out.
export function analysisBlocks(analysis) {
  if (!analysis) return [];
  return [
    { title: "Key findings", items: analysis.findings ?? [] },
    { title: "Concerns", items: analysis.concerns ?? [] },
    { title: "Recommendations", items: analysis.recommendations ?? [] },
  ].filter((b) => b.items.length);
}

// ------------------------------------------------------------------ PDF
// Every PDF follows the official DSU template (PdfFormate.pptx): 4:3 pages,
// the DSU logo top left beside a blue header bar that carries the page title,
// a cover with the campus photo and a navy band, and Calibri metrics (set in
// Carlito, its open metric-compatible twin, bundled under the SIL OFL).
const ASSETS = fileURLToPath(new URL("./assets/", import.meta.url));
const asset = (name) => join(ASSETS, name);
const T = {
  bar: "#4472C4", // header bar (template accent 1)
  navy: "#002060", // university name on the cover
  band: "#1F3864", // cover band, table headers and headings
  amber: "#F2A541", // cover subtitle
  ink: "#1F2937",
  muted: "#595959",
  number: "#404040", // page number (text at 75%, as in the template)
  rule: "#D0D7E5",
  zebra: "#EEF2F9",
  total: "#DCE4F2",
  white: "#FFFFFF",
};
// Template geometry in points; the deck is 10 x 7.5 in.
const PAGE = [720, 540];
const LOGO = { w: 147.4, h: 51.9 };
const BAR = { x: 159.1, h: 62.8 };
const M = 36;
const SCHOOL = "School of Engineering  ·  Training & Placement Cell";
// Control characters only: Carlito covers Latin text, ₹ and typographic punctuation.
const pdfSafe = (s) => String(s).replace(/[\u0000-\u001F\u007F]/g, " ");

async function renderPdf(doc) {
  const pdf = new PDFDocument({ size: PAGE, margin: 0, autoFirstPage: false, bufferPages: true, info: { Title: doc.title, Author: "DSU Training & Placement Cell (FRIDAY)" } });
  pdf.registerFont("Body", asset("Carlito-Regular.ttf"));
  pdf.registerFont("Bold", asset("Carlito-Bold.ttf"));
  pdf.registerFont("Italic", asset("Carlito-Italic.ttf"));
  // Opened once so the logo is embedded once, not on every page.
  const logo = pdf.openImage(readFileSync(asset("dsu-logo.png")));
  const campus = pdf.openImage(readFileSync(asset("dsu-campus.jpg")));
  const chunks = [];
  pdf.on("data", (c) => chunks.push(c));
  const done = new Promise((resolve, reject) => { pdf.on("end", resolve); pdf.on("error", reject); });
  const [W, H] = PAGE, inner = W - 2 * M, top = BAR.h + 24, bottom = H - 44, measure = 600;
  // The cover keeps the template's wording; only the batch years change.
  const years = batchLabel(doc.batches);
  const title = pdfSafe(years ? `Placement Statistics ${years}` : doc.title);
  let y = top;

  // Logo and header bar on every page, as on the template's master slide.
  const chrome = (pageTitle) => {
    pdf.addPage();
    pdf.image(logo, 0, 0, { width: LOGO.w, height: LOGO.h });
    pdf.rect(BAR.x, 0, W - BAR.x, BAR.h).fill(T.bar);
    if (pageTitle) {
      const text = pdfSafe(pageTitle), width = W - BAR.x - 28;
      let size = 26;
      pdf.font("Bold");
      while (size > 15 && pdf.fontSize(size).widthOfString(text) > width) size -= 1;
      pdf.fill(T.white).fontSize(size).text(text, BAR.x + 14, (BAR.h - size * 1.22) / 2, { width, height: size * 1.3, lineBreak: false, ellipsis: true });
    }
    y = top;
  };
  const heading = (text) => {
    pdf.fill(T.band).font("Bold").fontSize(15).text(pdfSafe(text), M, y, { width: inner });
    y = pdf.y + 3;
    pdf.rect(M, y, 36, 2.5).fill(T.bar);
    y += 12;
  };

  // Cover: university name, campus photo, navy band with the topic.
  chrome(null);
  pdf.fill(T.navy).font("Bold").fontSize(32).text("Dayananda Sagar University", 0, 94, { width: W, align: "center", lineBreak: false });
  pdf.image(campus, 0, 167, { width: W, height: 206.6 });
  const band = { y: 385.2, h: 122.4 }, textW = W - 2 * 48;
  let size = 34;
  pdf.font("Bold");
  while (size > 18 && pdf.fontSize(size).heightOfString(title, { width: textW }) > size * 1.3 * 2) size -= 1;
  const titleH = pdf.heightOfString(title, { width: textW });
  const titleY = band.y + (band.h - (titleH + 8 + 22)) / 2;
  pdf.rect(0, band.y, W, band.h).fill(T.band);
  pdf.fill(T.white).font("Bold").fontSize(size).text(title, 48, titleY, { width: textW, align: "center" });
  pdf.fill(T.amber).font("Body").fontSize(18).text(SCHOOL, 48, titleY + titleH + 8, { width: textW, align: "center", lineBreak: false });
  pdf.fill(T.muted).font("Body").fontSize(10)
    .text(pdfSafe(`${years ? doc.title : doc.subtitle || "Placement Cell report"}  ·  Generated ${stamp(doc)}`), M, band.y + band.h + 10, { width: inner, align: "center", lineBreak: false, ellipsis: true, height: 14 });

  // A section opens a page (its title in the header bar) unless its opening
  // block fits under the previous one; `need` is that block's height.
  let fresh = true;
  const startSection = (sectionTitle, need) => {
    if (fresh || !Number.isFinite(need) || y + 44 + need > bottom) chrome(sectionTitle);
    else { y += 10; heading(sectionTitle); }
    fresh = false;
  };

  // Analysis first: the answer, then the data behind it.
  const a = doc.analysis;
  if (a) {
    chrome("Summary");
    const ensure = (h) => { if (y + h > bottom) chrome("Summary (continued)"); };
    if (a.headline) {
      pdf.fill(T.band).font("Bold").fontSize(15).text(pdfSafe(a.headline), M, y, { width: measure, lineGap: 1 });
      y = pdf.y + 10;
    }
    for (const para of a.summary ?? []) {
      pdf.font("Body").fontSize(11.5);
      ensure(pdf.heightOfString(pdfSafe(para), { width: measure, lineGap: 2.5 }));
      pdf.fill(T.ink).text(pdfSafe(para), M, y, { width: measure, lineGap: 2.5 });
      y = pdf.y + 8;
    }
    for (const block of analysisBlocks(a)) {
      y += 6;
      ensure(48);
      pdf.fill(T.band).font("Bold").fontSize(12.5).text(block.title, M, y);
      y = pdf.y + 5;
      for (const item of block.items) {
        pdf.font("Body").fontSize(11.5);
        ensure(pdf.heightOfString(pdfSafe(item), { width: measure - 16, lineGap: 2 }) + 4);
        pdf.rect(M + 2, y + 5, 4, 4).fill(T.bar);
        pdf.fill(T.ink).text(pdfSafe(item), M + 16, y, { width: measure - 16, lineGap: 2 });
        y = pdf.y + 5;
      }
    }
    ensure(24);
    pdf.fill(T.muted).font("Italic").fontSize(9)
      .text("Written by the FRIDAY analyst from the live figures in the tables that follow; every number above appears in them.", M, y + 8, { width: inner });
    fresh = true;
  }

  // Each section follows the template deck: headline figures share a page;
  // a chart has a page of its own (slide 2) and its data follows as a table
  // page (slide 3); a table section is a table page.
  for (const section of doc.sections) {
    const kpis = section.kind === "kpis" && section.rows.length > 0;
    const charted = Boolean(section.chart && section.rows.length > 1);
    startSection(section.title, kpis ? Math.ceil(section.columns.length / 4) * 76 : Infinity);
    if (section.note) {
      pdf.fill(T.muted).font("Body").fontSize(10).text(pdfSafe(section.note), M, y, { width: inner });
      y = pdf.y + 8;
    }
    if (!section.rows.length) {
      pdf.fill(T.muted).font("Italic").fontSize(11).text("No records for this selection.", M, y);
      y = pdf.y + 18;
      continue;
    }
    if (kpis) { y = pdfKpis(pdf, section, M, y, inner) + 18; continue; }
    if (charted) {
      pdfChart(pdf, section, M + 6, y, inner - 12, bottom - y - 4);
      chrome(section.title);
    }
    const next = () => { chrome(`${section.title} (continued)`); return y; };
    y = pdfTable(pdf, section, tableLayout(pdf, section, inner), M, y, bottom, next) + 18;
    fresh = true;
  }

  // Footer and page number on every page after the cover.
  const range = pdf.bufferedPageRange();
  for (let i = 1; i < range.count; i++) {
    pdf.switchToPage(range.start + i);
    pdf.fill(T.muted).font("Body").fontSize(8)
      .text(pdfSafe(footerText(doc)), M, H - 27, { width: inner - 60, lineBreak: false, ellipsis: true, height: 12 });
    pdf.fill(T.number).font("Body").fontSize(12).text(String(i + 1), W - M - 40, H - 30, { width: 40, align: "right", lineBreak: false });
  }
  pdf.end();
  await done;
  return Buffer.concat(chunks);
}

function pdfKpis(pdf, section, x, y, inner) {
  const row = section.rows[0];
  const perRow = Math.min(4, section.columns.length);
  const gap = 12, w = (inner - gap * (perRow - 1)) / perRow, h = 64;
  section.columns.forEach((col, i) => {
    const cx = x + (i % perRow) * (w + gap), cy = y + Math.floor(i / perRow) * (h + gap);
    pdf.rect(cx, cy, w, h).fill(T.zebra);
    pdf.rect(cx, cy, w, 3).fill(T.bar);
    pdf.fill(T.band).font("Bold").fontSize(22)
      .text(pdfSafe(formatValue(row[col.key], col.type) + (col.type === "lpa" && row[col.key] != null ? " LPA" : "")), cx + 12, cy + 13, { width: w - 24, lineBreak: false, ellipsis: true, height: 28 });
    pdf.fill(T.muted).font("Body").fontSize(10).text(pdfSafe(col.label), cx + 12, cy + 42, { width: w - 24, lineBreak: false, ellipsis: true, height: 14 });
  });
  return y + Math.ceil(section.columns.length / perRow) * (h + gap) - gap;
}

// Tables follow the template's data slide: a navy caption row, a blue header
// row, white and pale-blue rows, centred figures and hairline cell borders.
const TABLE = { caption: "#1F3864", head: "#2F5597", zebra: "#EAF0FA", total: "#DCE4F2", line: "#C9D3E3", ink: "#1F2937" };

// Column widths from measured text: every column first gets its longest word
// (so codes like USNs never break), then the room left goes to the columns
// whose full text still wraps; spare width is shared out evenly.
function tableLayout(pdf, section, inner) {
  const cols = section.columns;
  // Short tables are set large with tall rows, as on the template's data slide;
  // long or wide ones get smaller so they stay readable across pages.
  const few = section.rows.length <= 10;
  const size = few ? (cols.length <= 5 ? 13 : cols.length <= 9 ? 11 : 9) : cols.length > 8 ? 8.5 : 10;
  const pad = few ? (section.rows.length <= 6 ? 10 : 8) : 6;
  const sample = section.rows.slice(0, 200);
  const longestWord = (t) => Math.max(0, ...t.split(/\s+/).map((w) => pdf.widthOfString(w)));
  const min = [], want = [], long = [];
  cols.forEach((col) => {
    const label = pdfSafe(col.label);
    pdf.font("Bold").fontSize(size);
    let word = longestWord(label), full = pdf.widthOfString(label), text = 0;
    pdf.font("Body").fontSize(size);
    for (const row of sample) {
      const t = pdfSafe(cellText(section, row, col));
      word = Math.max(word, longestWord(t));
      full = Math.max(full, pdf.widthOfString(t));
      text = Math.max(text, t.length);
    }
    min.push(Math.min(word, inner * 0.3) + 2 * pad + 1);
    want.push(Math.max(Math.min(full, inner * 0.45) + 2 * pad + 1, min.at(-1)));
    // Names and other long text read better from the left; figures and codes sit centred.
    long.push(!NUMERIC.has(col.type) && text > 24);
  });
  const total = (list) => list.reduce((s, v) => s + v, 0);
  let widths;
  if (total(min) >= inner) widths = min.map((w) => (w / total(min)) * inner);
  else if (total(want) <= inner) widths = want.map((w) => w + (inner - total(want)) / want.length);
  else {
    const grow = want.map((w, i) => w - min[i]);
    widths = min.map((w, i) => w + ((inner - total(min)) * grow[i]) / total(grow));
  }
  const align = long.map((l) => (l ? "left" : "center"));
  pdf.font("Bold").fontSize(size);
  const headH = Math.max(...cols.map((col, i) => pdf.heightOfString(pdfSafe(col.label), { width: widths[i] - 2 * pad }))) + 2 * pad;
  const rowH = section.rows.map((row, r) => {
    pdf.font(isTotalRow(section, row, r) ? "Bold" : "Body").fontSize(size);
    return Math.max(...cols.map((col, i) => pdf.heightOfString(pdfSafe(cellText(section, row, col)), { width: widths[i] - 2 * pad }))) + 2 * pad;
  });
  return { widths, width: total(widths), size, pad, headH, rowH, align, captionH: size + 16 };
}
const isTotalRow = (section, row, r) => section.total && r === section.rows.length - 1 && row[section.columns[0].key] === "Total";

function pdfTable(pdf, section, layout, x, y, bottom, newPage) {
  const cols = section.columns;
  const { widths, width, size, pad, headH, rowH, align, captionH } = layout;
  const rows = section.rows.length;
  const caption = pdfSafe(/\bdata$/i.test(section.title) ? section.title : `${section.title} · data`);
  const grid = (top, h) => {
    pdf.lineWidth(0.6).strokeColor(TABLE.line);
    pdf.rect(x, top, width, h).stroke();
    let cx = x;
    widths.slice(0, -1).forEach((w) => { cx += w; pdf.moveTo(cx, top).lineTo(cx, top + h).stroke(); });
  };
  // Caption and header rows open the table and repeat on every page it spans.
  const header = (continued) => {
    pdf.rect(x, y, width, captionH).fill(TABLE.caption);
    pdf.fill("#FFFFFF").font("Bold").fontSize(size + 2)
      .text(continued ? `${caption} (continued)` : caption, x + pad, y + (captionH - (size + 2) * 1.2) / 2, { width: width - 2 * pad, align: "center", lineBreak: false, ellipsis: true, height: captionH });
    y += captionH;
    pdf.rect(x, y, width, headH).fill(TABLE.head);
    pdf.font("Bold").fontSize(size);
    let cx = x;
    cols.forEach((col, i) => {
      pdf.fill("#FFFFFF").text(pdfSafe(col.label), cx + pad, y + pad, { width: widths[i] - 2 * pad, align: align[i] });
      cx += widths[i];
    });
    grid(y, headH);
    y += headH;
  };
  if (y + captionH + headH + rowH.slice(0, 3).reduce((s, v) => s + v, 0) > bottom) y = newPage();
  header(false);
  section.rows.forEach((row, r) => {
    const total = isTotalRow(section, row, r);
    const h = rowH[r];
    // The last three rows (a total row included) stay together on one page.
    const keep = rows - r <= 3 ? rowH.slice(r).reduce((s, v) => s + v, 0) : h;
    if (y + keep > bottom) { y = newPage(); header(true); }
    pdf.rect(x, y, width, h).fill(total ? TABLE.total : r % 2 ? TABLE.zebra : "#FFFFFF");
    pdf.font(total ? "Bold" : "Body").fontSize(size);
    let cx = x;
    cols.forEach((col, i) => {
      pdf.fill(TABLE.ink).text(pdfSafe(cellText(section, row, col)), cx + pad, y + pad, { width: widths[i] - 2 * pad, align: align[i] });
      cx += widths[i];
    });
    grid(y, h);
    y += h;
  });
  if (section.truncated) {
    pdf.fill(T.muted).font("Italic").fontSize(9).text(`Showing the first ${section.rows.length} rows.`, x, y + 5);
    y = pdf.y;
  }
  return y;
}

// Rounds an axis maximum up to 1, 2, 2.5 or 5 x 10^n so the 4 grid steps read cleanly.
export function niceMax(value) {
  const step = value / 4;
  const mag = 10 ** Math.floor(Math.log10(step));
  const nice = [1, 2, 2.5, 5, 10].find((m) => m * mag >= step - 1e-9) * mag;
  return nice * 4;
}

// Charts fill a page of their own like the template's chart slide: a legend
// on top, a recessive grid, values printed on the marks. Renderers only draw
// what the query returned; a pie shows each row's share of the rows shown.
function pdfChart(pdf, section, x, y, width, height) {
  const { chart } = section;
  const kind = chart.type === "pie" ? "pie" : chart.type === "line" ? "line" : chart.type === "stacked" ? "stacked" : "bar";
  const rows = section.rows.filter((r) => r[chart.label] !== "Total").slice(0, kind === "line" ? 24 : kind === "pie" ? 10 : 16);
  const colors = seriesColors(chart);
  const colOf = (key) => section.columns.find((c) => c.key === key);
  const labelOf = (key) => colOf(key)?.label ?? key;
  const fmt = (key, v) => formatValue(v, colOf(key)?.type);
  const nameOf = (r) => pdfSafe(chartLabel(section, r[chart.label], "—"));
  if (kind === "pie") return pdfPie(pdf, rows, chart.values[0], nameOf, fmt, x, y, width, height);

  // Legend
  let lx = x;
  pdf.font("Body").fontSize(10.5);
  chart.values.forEach((k, i) => {
    pdf.rect(lx, y + 2, 10, 10).fill(`#${colors[i]}`);
    pdf.fill(T.ink).text(pdfSafe(labelOf(k)), lx + 15, y + 0.5, { lineBreak: false });
    lx += 34 + pdf.widthOfString(pdfSafe(labelOf(k)));
  });
  const totals = rows.map((r) => kind === "stacked"
    ? chart.values.reduce((s, k) => s + (number(r[k]) || 0), 0)
    : Math.max(...chart.values.map((k) => number(r[k]) || 0)));
  const max = niceMax(Math.max(1, ...totals));
  const top = y + 34, base = y + height - 30, plotH = base - top, left = x + 40, plotW = width - 46;
  for (let g = 0; g <= 4; g++) {
    const gy = base - (plotH * g) / 4;
    pdf.moveTo(left, gy).lineTo(left + plotW, gy).lineWidth(0.6).stroke("#D5DDE5");
    pdf.fill(T.muted).font("Body").fontSize(9).text(formatValue((max * g) / 4, Number.isInteger(max / 4) ? "int" : "num"), x, gy - 5, { width: 34, align: "right", lineBreak: false });
  }
  const slot = plotW / rows.length;
  const at = (v) => base - ((number(v) || 0) / max) * plotH;
  const valueLabel = (text, cx, cy, color = T.ink) => {
    pdf.fill(color).font("Bold").fontSize(8.5);
    const w = pdf.widthOfString(text);
    pdf.text(text, cx - w / 2, cy, { lineBreak: false });
  };
  if (kind === "line") {
    chart.values.forEach((k, s) => {
      const pts = rows.map((r, i) => [left + i * slot + slot / 2, at(r[k])]);
      pdf.lineWidth(2.2).strokeColor(`#${colors[s]}`);
      pts.forEach(([px, py], i) => (i ? pdf.lineTo(px, py) : pdf.moveTo(px, py)));
      pdf.stroke();
      pts.forEach(([px, py], i) => {
        pdf.circle(px, py, 3.2).fill(`#${colors[s]}`);
        if (rows.length <= 12) valueLabel(fmt(k, rows[i][k]), px, py - 14);
      });
    });
  } else {
    const per = kind === "stacked" ? 1 : chart.values.length;
    const barW = Math.min(kind === "stacked" ? 46 : 30, (slot * 0.72) / per);
    rows.forEach((r, i) => {
      const cx = left + i * slot + slot / 2;
      if (kind === "stacked") {
        let acc = 0;
        chart.values.forEach((k, s) => {
          const v = number(r[k]) || 0;
          if (!v) return;
          const h = (v / max) * plotH;
          pdf.rect(cx - barW / 2, base - acc - h, barW, Math.max(0, h - 1)).fill(`#${colors[s]}`); // 1pt surface gap
          if (h >= 14) valueLabel(fmt(k, v), cx, base - acc - h / 2 - 4, s >= 2 ? "#FFFFFF" : T.ink);
          acc += h;
        });
      } else {
        const groupW = barW * per + 3 * (per - 1);
        chart.values.forEach((k, s) => {
          const h = ((number(r[k]) || 0) / max) * plotH;
          const bx = cx - groupW / 2 + s * (barW + 3);
          pdf.rect(bx, base - h, barW, h).fill(`#${colors[s]}`);
          if (rows.length * per <= 24) valueLabel(fmt(k, r[k]), bx + barW / 2, base - h - 12);
        });
      }
    });
  }
  rows.forEach((r, i) => {
    pdf.fill(T.ink).font("Body").fontSize(9.5).text(nameOf(r), left + i * slot + 2, base + 6, { width: slot - 4, align: "center", height: 22, ellipsis: true });
  });
  return y + height;
}

// A pie of one measure across the rows shown: slices from twelve o'clock,
// each labelled with its share when it is big enough, and a legend with every
// row's value and share beside it.
function pdfPie(pdf, rows, key, nameOf, fmt, x, y, width, height) {
  const values = rows.map((r) => Math.max(0, number(r[key]) || 0));
  const sum = values.reduce((s, v) => s + v, 0);
  const r = Math.min(height / 2 - 14, width * 0.28);
  const cx = x + r + 24, cy = y + height / 2;
  if (!sum) {
    pdf.fill(T.muted).font("Italic").fontSize(11).text("Every value is zero, so there is nothing to divide.", x, y + 20);
    return y + height;
  }
  let angle = -Math.PI / 2;
  values.forEach((v, i) => {
    if (!v) return;
    const sweep = (v / sum) * Math.PI * 2;
    const color = `#${SLICES[i % SLICES.length]}`;
    if (sweep >= Math.PI * 2 - 1e-6) pdf.circle(cx, cy, r).fill(color);
    else {
      pdf.moveTo(cx, cy).lineTo(cx + r * Math.cos(angle), cy + r * Math.sin(angle));
      const steps = Math.max(2, Math.ceil(sweep / 0.05));
      for (let s = 1; s <= steps; s++) {
        const a = angle + (sweep * s) / steps;
        pdf.lineTo(cx + r * Math.cos(a), cy + r * Math.sin(a));
      }
      pdf.closePath().fill(color);
      // White separators between slices.
      pdf.moveTo(cx, cy).lineTo(cx + r * Math.cos(angle), cy + r * Math.sin(angle)).lineWidth(1.5).stroke("#FFFFFF");
    }
    if (v / sum >= 0.05) {
      const mid = angle + sweep / 2;
      const text = `${((v / sum) * 100).toFixed(1)}%`;
      pdf.font("Bold").fontSize(10);
      const tw = pdf.widthOfString(text);
      const light = ["#F2A541", "#8EAADB", "#BDD0EE", "#E8C07A", "#A5A5A5"].includes(color);
      pdf.fill(light ? T.ink : "#FFFFFF").text(text, cx + r * 0.62 * Math.cos(mid) - tw / 2, cy + r * 0.62 * Math.sin(mid) - 6, { lineBreak: false });
    }
    angle += sweep;
  });
  // Legend: swatch, name, value and share for every row.
  const lx = cx + r + 40, lw = x + width - lx;
  let ly = cy - (rows.length * 24) / 2;
  rows.forEach((row, i) => {
    pdf.rect(lx, ly + 3, 11, 11).fill(`#${SLICES[i % SLICES.length]}`);
    pdf.fill(T.ink).font("Body").fontSize(11).text(nameOf(row), lx + 18, ly + 1, { width: lw - 150, lineBreak: false, ellipsis: true, height: 14 });
    pdf.font("Bold").text(`${fmt(key, row[key])}  ·  ${((values[i] / sum) * 100).toFixed(1)}%`, lx + lw - 130, ly + 1, { width: 130, align: "right", lineBreak: false });
    ly += 24;
  });
  return y + height;
}

// ------------------------------------------------------------------ PowerPoint
const PPT_ROWS = 12;

async function renderPptx(doc) {
  const pptx = new PptxGenJS();
  pptx.layout = "LAYOUT_WIDE"; // 13.33 x 7.5 in
  pptx.author = "DSU Placement Cell (FRIDAY)";
  pptx.title = doc.title;
  pptx.theme = { headFontFace: "Cambria", bodyFontFace: "Calibri" };
  pptx.defineSlideMaster({
    title: "DSU",
    background: { color: C.white },
    objects: [
      { rect: { x: 0, y: 0, w: 13.33, h: 0.9, fill: { color: C.navy } } },
      { rect: { x: 0, y: 0.9, w: 13.33, h: 0.05, fill: { color: C.yellow } } },
      { text: { text: footerText(doc), options: { x: 0.4, y: 7.05, w: 11.4, h: 0.3, fontSize: 8, color: C.muted, fontFace: "Calibri" } } },
    ],
    slideNumber: { x: 12.4, y: 7.05, w: 0.6, h: 0.3, fontSize: 8, color: C.muted, align: "right" },
  });

  // Title slide
  const t = pptx.addSlide();
  t.background = { color: C.navy };
  t.addShape(pptx.ShapeType.rect, { x: 0.8, y: 3.55, w: 1.4, h: 0.08, fill: { color: C.yellow }, line: { color: C.yellow } });
  t.addText(doc.title, { x: 0.8, y: 1.8, w: 11.7, h: 1.6, fontFace: "Cambria", fontSize: 36, bold: true, color: C.white, valign: "bottom" });
  t.addText(doc.subtitle || "Placement Cell report", { x: 0.8, y: 3.8, w: 11.7, h: 0.6, fontFace: "Calibri", fontSize: 16, color: "C9D6EA" });
  t.addText(`Dayananda Sagar University · Placement Cell · ${stamp(doc)}`, { x: 0.8, y: 6.5, w: 11.7, h: 0.4, fontSize: 11, color: "9FB3D1" });

  const slide = (title, part) => {
    const s = pptx.addSlide({ masterName: "DSU" });
    s.addText(part ? `${title} (${part})` : title, { x: 0.4, y: 0.12, w: 12.5, h: 0.66, fontFace: "Cambria", fontSize: 22, bold: true, color: C.white, valign: "middle", fit: "shrink" });
    return s;
  };

  const a = doc.analysis;
  if (a) {
    const s = slide("Summary");
    if (a.headline) s.addText(a.headline, { x: 0.6, y: 1.2, w: 12.1, h: 1.0, fontFace: "Cambria", fontSize: 20, bold: true, color: C.navy, valign: "top", fit: "shrink" });
    s.addText((a.summary ?? []).map((t) => ({ text: t, options: { breakLine: true, paraSpaceAfter: 10 } })),
      { x: 0.6, y: 2.3, w: 12.1, h: 4.5, fontSize: 15, color: C.ink, valign: "top", fit: "shrink" });
    for (const block of analysisBlocks(a)) {
      const b = slide(block.title);
      b.addText(block.items.map((t) => ({ text: t, options: { bullet: { indent: 18 }, breakLine: true, paraSpaceAfter: 10 } })),
        { x: 0.6, y: 1.25, w: 12.1, h: 5.6, fontSize: 17, color: C.ink, valign: "top", fit: "shrink" });
    }
  }

  for (const section of doc.sections) {
    if (!section.rows.length) {
      slide(section.title).addText("No records for this selection.", { x: 0.6, y: 1.4, w: 12, h: 0.6, fontSize: 16, italic: true, color: C.muted });
      continue;
    }
    if (section.kind === "kpis") { pptKpis(slide(section.title), section); continue; }
    if (section.chart && section.rows.length > 1) pptChart(pptx, slide(section.title), section);
    const pages = Math.ceil(section.rows.length / PPT_ROWS);
    // Long lists belong in Excel; a deck keeps at most 8 table slides per section.
    const shown = Math.min(pages, 8);
    for (let p = 0; p < shown; p++) {
      const s = slide(section.title, pages > 1 ? `${p + 1} of ${pages}` : null);
      pptTable(s, section, section.rows.slice(p * PPT_ROWS, (p + 1) * PPT_ROWS));
      if (p === shown - 1 && (pages > shown || section.truncated))
        s.addText(`Showing ${shown * PPT_ROWS} of ${section.rows.length} rows. Ask FRIDAY for the Excel version for the full list.`,
          { x: 0.4, y: 6.65, w: 12.5, h: 0.3, fontSize: 10, italic: true, color: C.muted });
    }
  }
  return Buffer.from(await pptx.stream({ compression: true }));
}

function pptKpis(s, section) {
  const row = section.rows[0];
  const perRow = Math.min(4, section.columns.length);
  const w = (12.5 - 0.3 * (perRow - 1)) / perRow, h = 1.5;
  section.columns.forEach((col, i) => {
    const x = 0.4 + (i % perRow) * (w + 0.3), y = 1.3 + Math.floor(i / perRow) * (h + 0.3);
    s.addShape("rect", { x, y, w, h, fill: { color: C.zebra }, line: { color: C.zebra } });
    s.addShape("rect", { x, y, w, h: 0.06, fill: { color: C.blue }, line: { color: C.blue } });
    const v = formatValue(row[col.key], col.type) + (col.type === "lpa" && row[col.key] != null ? " LPA" : "");
    s.addText(v, { x: x + 0.2, y: y + 0.2, w: w - 0.4, h: 0.75, fontFace: "Cambria", fontSize: 28, bold: true, color: C.navy, fit: "shrink" });
    s.addText(col.label, { x: x + 0.2, y: y + 0.95, w: w - 0.4, h: 0.4, fontSize: 12, color: C.muted });
  });
}

function pptTable(s, section, rows) {
  const cols = section.columns;
  const head = cols.map((col) => ({ text: col.label, options: { bold: true, color: C.white, fill: { color: C.navy }, align: NUMERIC.has(col.type) ? "right" : "left" } }));
  const body = rows.map((row, r) => {
    const total = section.total && row[cols[0].key] === "Total";
    return cols.map((col) => ({
      text: cellText(section, row, col),
      options: { bold: total, fill: { color: total ? "E6ECF5" : r % 2 ? C.zebra : C.white }, align: NUMERIC.has(col.type) ? "right" : "left" },
    }));
  });
  s.addTable([head, ...body], {
    x: 0.4, y: 1.15, w: 12.5, fontFace: "Calibri", fontSize: cols.length > 8 ? 9 : 11, color: C.ink,
    border: { type: "solid", pt: 0.5, color: C.rule }, autoPage: false, valign: "middle", rowH: 0.36,
  });
}

function pptChart(pptx, s, section) {
  const { chart } = section;
  const rows = section.rows.filter((r) => r[chart.label] !== "Total").slice(0, 16);
  const labelOf = (key) => section.columns.find((c) => c.key === key)?.label ?? key;
  const data = chart.values.map((k) => ({
    name: labelOf(k),
    labels: rows.map((r) => chartLabel(section, r[chart.label], "")),
    values: rows.map((r) => number(r[k]) || 0),
  }));
  if (chart.type === "pie") {
    s.addChart(pptx.ChartType.pie, data.slice(0, 1), {
      x: 0.5, y: 1.2, w: 12.3, h: 5.6, chartColors: SLICES.slice(0, rows.length), showLegend: true, legendPos: "r", legendFontSize: 12,
      showPercent: true, showValue: false, dataLabelColor: C.white, dataLabelFontSize: 11,
    });
    return;
  }
  s.addChart(chart.type === "line" ? pptx.ChartType.line : pptx.ChartType.bar, data, {
    x: 0.5, y: 1.2, w: 12.3, h: 5.6, barDir: "col", barGrouping: chart.type === "stacked" ? "stacked" : "clustered",
    ...(chart.type === "line" ? { lineSize: 2, lineDataSymbol: "circle", lineDataSymbolSize: 7 } : {}),
    barGapWidthPct: 60, chartColors: seriesColors(chart), showLegend: true, legendPos: "t", legendFontSize: 11,
    catAxisLabelFontSize: 10, valAxisLabelFontSize: 10, catAxisLabelColor: C.ink, valAxisLabelColor: C.muted,
    valGridLine: { color: C.rule, size: 0.5 }, catGridLine: { style: "none" },
    showValue: rows.length <= 10, dataLabelFontSize: 9, dataLabelColor: C.ink,
  });
}

// ------------------------------------------------------------------ Excel
async function renderXlsx(doc) {
  const wb = new ExcelJS.Workbook();
  wb.creator = "DSU Placement Cell (FRIDAY)";
  wb.created = new Date(doc.generatedAt);
  const used = new Set();
  const sheetName = (title) => {
    let base = title.replace(/[\\/?*[\]:]/g, " ").replace(/\s+/g, " ").trim().slice(0, 28) || "Sheet";
    let name = base, n = 2;
    while (used.has(name.toLowerCase())) name = `${base.slice(0, 25)} ${n++}`;
    used.add(name.toLowerCase());
    return name;
  };

  // Cover sheet
  const cover = wb.addWorksheet(sheetName("About"), { views: [{ showGridLines: false }] });
  cover.getColumn(1).width = 4; cover.getColumn(2).width = 110;
  cover.getCell("B2").value = doc.title;
  cover.getCell("B2").font = { name: "Cambria", size: 18, bold: true, color: { argb: `FF${C.navy}` } };
  cover.getCell("B3").value = doc.subtitle || "Placement Cell report";
  cover.getCell("B3").font = { size: 12, color: { argb: `FF${C.muted}` } };
  cover.getCell("B4").value = footerText(doc);
  cover.getCell("B4").font = { size: 9, color: { argb: `FF${C.muted}` } };
  doc.sections.forEach((section, i) => {
    cover.getCell(`B${6 + i}`).value = `• ${section.title} (${section.rows.length} ${section.rows.length === 1 ? "row" : "rows"})`;
  });

  const a = doc.analysis;
  if (a) {
    const ws = wb.addWorksheet(sheetName("Summary"), { views: [{ showGridLines: false }] });
    ws.getColumn(1).width = 4; ws.getColumn(2).width = 120;
    let r = 2;
    const put = (value, font) => { const c = ws.getCell(`B${r++}`); c.value = value; c.font = font; c.alignment = { wrapText: true, vertical: "top" }; };
    put("Summary", { name: "Cambria", size: 16, bold: true, color: { argb: `FF${C.navy}` } });
    if (a.headline) put(a.headline, { size: 12, bold: true, color: { argb: `FF${C.navy}` } });
    r++;
    for (const para of a.summary ?? []) put(para, { size: 11 });
    for (const block of analysisBlocks(a)) {
      r++;
      put(block.title, { size: 12, bold: true, color: { argb: `FF${C.navy}` } });
      for (const item of block.items) put(`• ${item}`, { size: 11 });
    }
  }

  for (const section of doc.sections) {
    const ws = wb.addWorksheet(sheetName(section.title), { views: [{ state: "frozen", ySplit: 3 }] });
    ws.getCell("A1").value = section.title;
    ws.getCell("A1").font = { name: "Cambria", size: 14, bold: true, color: { argb: `FF${C.navy}` } };
    if (section.note) { ws.getCell("A2").value = section.note; ws.getCell("A2").font = { size: 9, italic: true, color: { argb: `FF${C.muted}` } }; }
    const cols = section.columns;
    const header = ws.getRow(3);
    cols.forEach((col, i) => {
      const cell = header.getCell(i + 1);
      cell.value = col.label;
      cell.font = { bold: true, color: { argb: `FF${C.white}` } };
      cell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: `FF${C.navy}` } };
      cell.alignment = { vertical: "middle", horizontal: NUMERIC.has(col.type) ? "right" : "left", wrapText: true };
    });
    header.height = 30;
    section.rows.forEach((row, r) => {
      const xr = ws.getRow(4 + r);
      const total = section.total && row[cols[0].key] === "Total";
      cols.forEach((col, i) => {
        const cell = xr.getCell(i + 1);
        const v = row[col.key];
        if (v === null || v === undefined || v === "") cell.value = null;
        else if (col.type === "pct") { cell.value = Number(v) / 100; cell.numFmt = "0.0%"; }
        else if (col.type === "int") { cell.value = Number(v); cell.numFmt = "#,##0"; }
        else if (col.type === "num" || col.type === "lpa") { cell.value = Number(v); cell.numFmt = "0.00"; }
        else if (col.type === "date") cell.value = formatDate(v, String(v));
        else if (typeof v === "boolean") cell.value = v ? "Yes" : "No";
        else cell.value = String(v);
        if (total) { cell.font = { bold: true }; cell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FFE6ECF5" } }; }
      });
    });
    if (section.rows.length) ws.autoFilter = { from: { row: 3, column: 1 }, to: { row: 3 + section.rows.length, column: cols.length } };
    cols.forEach((col, i) => {
      const longest = Math.max(col.label.length, ...section.rows.slice(0, 300).map((r) => cellText(section, r, col).length));
      ws.getColumn(i + 1).width = Math.min(Math.max(longest + 2, 9), 48);
    });
    if (!section.rows.length) ws.getCell("A4").value = "No records for this selection.";
  }
  return Buffer.from(await wb.xlsx.writeBuffer());
}

// ------------------------------------------------------------------ entry
const RENDERERS = { pdf: renderPdf, pptx: renderPptx, xlsx: renderXlsx };

/** doc = { title, subtitle, generatedAt, includesContacts, sections:[{title,kind,columns,rows,chart,total,note,truncated}] } */
export async function renderDocument(doc, format) {
  const render = RENDERERS[format];
  if (!render) throw new Error(`Unknown format ${format}`);
  const bytes = await render(doc);
  return { bytes, mime: FORMATS[format].mime, sha256: createHash("sha256").update(bytes).digest("hex") };
}

export function documentFilename(title, format, day) {
  const base = String(title).normalize("NFKD").replace(/[^\w\s-]/g, "").trim().replace(/\s+/g, "-").slice(0, 80) || "DSU-report";
  return `${base}-${day}.${FORMATS[format].ext}`;
}
