// Renders a built document (title + sections of rows) as PDF, PowerPoint or
// Excel in one DSU layout modelled on the placement cell's own decks: navy
// title band, yellow rule, tables with a navy header row, charts beside data.
// Renderers only format what the database returned; they never compute data.
import { createHash } from "node:crypto";
import ExcelJS from "exceljs";
import PDFDocument from "pdfkit";
import PptxGenJS from "pptxgenjs";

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
// Validated (dataviz validator): two series, and the ordinal Regular..Mega ramp.
const PAIR = ["1F4E9C", "B57400"];
const RAMP = ["B4D3EE", "5B9BD5", "1F5FAF", "0A2559"];
const seriesColors = (chart) => (chart.type === "stacked" ? RAMP : PAIR).slice(0, chart.values.length);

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
    case "date": return String(value).slice(0, 10);
    default: return String(value).replace(/\s+/g, " ").trim();
  }
}

const cellText = (section, row, col) => formatValue(row[col.key], col.type);

function stamp(doc) {
  const d = new Date(doc.generatedAt);
  return d.toLocaleString("en-IN", { timeZone: "Asia/Kolkata", dateStyle: "medium", timeStyle: "short" }) + " IST";
}

const footerText = (doc) =>
  `Dayananda Sagar University · Placement Cell · Generated ${stamp(doc)}${doc.includesContacts ? " · Contains student contact details: handle as confidential" : " · Internal"}`;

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
// Standard PDF fonts are WinAnsi only; anything else would render as garbage.
const pdfSafe = (s) => String(s).replace(/[^\x20-\x7E -ÿ–—‘’“”•·]/g, "?");

async function renderPdf(doc) {
  const pdf = new PDFDocument({ size: "A4", layout: "landscape", margin: 36, bufferPages: true, info: { Title: doc.title, Author: "DSU Placement Cell (FRIDAY)" } });
  const chunks = [];
  pdf.on("data", (c) => chunks.push(c));
  const done = new Promise((resolve, reject) => { pdf.on("end", resolve); pdf.on("error", reject); });
  const W = pdf.page.width, H = pdf.page.height, M = 36, inner = W - 2 * M, bottom = H - 48;

  // Title band
  pdf.rect(0, 0, W, 92).fill(`#${C.navy}`);
  pdf.rect(0, 92, W, 4).fill(`#${C.yellow}`);
  pdf.fill(`#${C.white}`).font("Helvetica-Bold").fontSize(22).text(pdfSafe(doc.title), M, 26, { width: inner });
  pdf.font("Helvetica").fontSize(10.5).fill("#C9D6EA").text(pdfSafe(doc.subtitle || "Placement Cell report"), M, 58, { width: inner });
  let y = 118;

  const ensure = (h) => { if (y + h > bottom) { pdf.addPage(); y = M; } };
  const heading = (text) => {
    ensure(40);
    pdf.fill(`#${C.navy}`).font("Helvetica-Bold").fontSize(14).text(pdfSafe(text), M, y, { width: inner });
    y = pdf.y + 2;
    pdf.rect(M, y, 40, 2.5).fill(`#${C.blue}`);
    y += 10;
  };

  // Analysis first: the answer, then the data behind it.
  const a = doc.analysis;
  if (a) {
    heading("Summary");
    if (a.headline) {
      pdf.fill(`#${C.navy}`).font("Helvetica-Bold").fontSize(12.5).text(pdfSafe(a.headline), M, y, { width: Math.min(inner, 640) });
      y = pdf.y + 8;
    }
    for (const para of a.summary ?? []) {
      ensure(30);
      pdf.fill(`#${C.ink}`).font("Helvetica").fontSize(10.5).text(pdfSafe(para), M, y, { width: Math.min(inner, 640), lineGap: 2.5 });
      y = pdf.y + 7;
    }
    for (const block of analysisBlocks(a)) {
      y += 6;
      ensure(40);
      pdf.fill(`#${C.navy}`).font("Helvetica-Bold").fontSize(11.5).text(block.title, M, y);
      y = pdf.y + 4;
      for (const item of block.items) {
        ensure(24);
        pdf.rect(M + 2, y + 4.5, 3.5, 3.5).fill(`#${C.blue}`);
        pdf.fill(`#${C.ink}`).font("Helvetica").fontSize(10.5).text(pdfSafe(item), M + 14, y, { width: Math.min(inner, 640) - 14, lineGap: 2 });
        y = pdf.y + 5;
      }
    }
    pdf.fill(`#${C.muted}`).font("Helvetica-Oblique").fontSize(8.5)
      .text("Written by the FRIDAY analyst from the live figures in the tables that follow; every number above appears in them.", M, y + 6, { width: inner });
    pdf.addPage();
    y = M;
  }

  for (const section of doc.sections) {
    heading(section.title);
    if (section.note) {
      pdf.fill(`#${C.muted}`).font("Helvetica").fontSize(9).text(pdfSafe(section.note), M, y, { width: inner });
      y = pdf.y + 6;
    }
    if (!section.rows.length) {
      pdf.fill(`#${C.muted}`).font("Helvetica-Oblique").fontSize(10).text("No records for this selection.", M, y);
      y = pdf.y + 18;
      continue;
    }
    if (section.kind === "kpis") { y = pdfKpis(pdf, section, M, y, inner) + 16; continue; }
    if (section.chart && section.rows.length > 1) { ensure(190); y = pdfChart(pdf, section, M, y, inner, 170) + 14; }
    y = pdfTable(pdf, section, M, y, inner, bottom, () => { pdf.addPage(); return M; }) + 18;
  }

  // Footer and page numbers on every page.
  const range = pdf.bufferedPageRange();
  for (let i = 0; i < range.count; i++) {
    pdf.switchToPage(range.start + i);
    pdf.page.margins.bottom = 0; // writing below the margin must not add a page
    pdf.fill(`#${C.muted}`).font("Helvetica").fontSize(7.5)
      .text(pdfSafe(footerText(doc)), M, H - 30, { width: inner - 60, lineBreak: false })
      .text(`${i + 1} / ${range.count}`, W - M - 50, H - 30, { width: 50, align: "right", lineBreak: false });
  }
  pdf.end();
  await done;
  return Buffer.concat(chunks);
}

function pdfKpis(pdf, section, x, y, inner) {
  const row = section.rows[0];
  const perRow = Math.min(5, section.columns.length);
  const gap = 10, w = (inner - gap * (perRow - 1)) / perRow, h = 56;
  section.columns.forEach((col, i) => {
    const cx = x + (i % perRow) * (w + gap), cy = y + Math.floor(i / perRow) * (h + gap);
    pdf.rect(cx, cy, w, h).fill(`#${C.zebra}`);
    pdf.rect(cx, cy, w, 2.5).fill(`#${C.blue}`);
    pdf.fill(`#${C.navy}`).font("Helvetica-Bold").fontSize(18)
      .text(pdfSafe(formatValue(row[col.key], col.type) + (col.type === "lpa" && row[col.key] != null ? " LPA" : "")), cx + 10, cy + 12, { width: w - 20, lineBreak: false });
    pdf.fill(`#${C.muted}`).font("Helvetica").fontSize(8.5).text(pdfSafe(col.label), cx + 10, cy + 36, { width: w - 20, lineBreak: false });
  });
  return y + Math.ceil(section.columns.length / perRow) * (h + gap) - gap;
}

function pdfTable(pdf, section, x, y, inner, bottom, newPage) {
  const cols = section.columns;
  const size = cols.length > 8 ? 7.5 : 8.5;
  // Width by content length, bounded, numeric columns narrower.
  const sample = section.rows.slice(0, 200);
  const want = cols.map((col) => {
    const longest = Math.max(col.label.length * 0.8, ...sample.map((r) => cellText(section, r, col).length));
    return NUMERIC.has(col.type) ? Math.min(Math.max(longest, 6), 14) : Math.min(Math.max(longest, 6), 42);
  });
  const total = want.reduce((a, b) => a + b, 0);
  const widths = want.map((w) => (w / total) * inner);
  const pad = 4;

  if (y + 70 > bottom) y = newPage(); // never leave a header alone at the foot of a page
  const header = () => {
    pdf.font("Helvetica-Bold").fontSize(size);
    const h = Math.max(...cols.map((col, i) => pdf.heightOfString(pdfSafe(col.label), { width: widths[i] - 2 * pad }))) + 2 * pad;
    pdf.rect(x, y, inner, h).fill(`#${C.navy}`);
    let cx = x;
    cols.forEach((col, i) => {
      pdf.fill(`#${C.white}`).text(pdfSafe(col.label), cx + pad, y + pad, { width: widths[i] - 2 * pad, align: NUMERIC.has(col.type) ? "right" : "left" });
      cx += widths[i];
    });
    y += h;
  };
  header();
  section.rows.forEach((row, r) => {
    const total = section.total && r === section.rows.length - 1 && row[cols[0].key] === "Total";
    pdf.font(total ? "Helvetica-Bold" : "Helvetica").fontSize(size);
    const texts = cols.map((col) => pdfSafe(cellText(section, row, col)));
    const h = Math.max(...texts.map((t, i) => pdf.heightOfString(t, { width: widths[i] - 2 * pad }))) + 2 * pad;
    if (y + h > bottom) { y = newPage(); header(); pdf.font(total ? "Helvetica-Bold" : "Helvetica").fontSize(size); }
    if (total) pdf.rect(x, y, inner, h).fill("#E6ECF5");
    else if (r % 2) pdf.rect(x, y, inner, h).fill(`#${C.zebra}`);
    let cx = x;
    texts.forEach((t, i) => {
      pdf.fill(`#${C.ink}`).text(t, cx + pad, y + pad, { width: widths[i] - 2 * pad, align: NUMERIC.has(cols[i].type) ? "right" : "left" });
      cx += widths[i];
    });
    y += h;
    pdf.moveTo(x, y).lineTo(x + inner, y).lineWidth(0.4).stroke(`#${C.rule}`);
  });
  if (section.truncated)
    pdf.fill(`#${C.muted}`).font("Helvetica-Oblique").fontSize(8).text(`Showing the first ${section.rows.length} rows.`, x, y + 4);
  return pdf.y > y ? pdf.y : y;
}

// Rounds an axis maximum up to 1, 2, 2.5 or 5 x 10^n so the 4 grid steps read cleanly.
export function niceMax(value) {
  const step = value / 4;
  const mag = 10 ** Math.floor(Math.log10(step));
  const nice = [1, 2, 2.5, 5, 10].find((m) => m * mag >= step - 1e-9) * mag;
  return nice * 4;
}

// Grouped or stacked vertical bars: one axis, recessive grid, legend, 2px gaps.
function pdfChart(pdf, section, x, y, inner, height) {
  const { chart } = section;
  const rows = section.rows.filter((r) => r[chart.label] !== "Total").slice(0, 16);
  const colors = seriesColors(chart);
  const labelOf = (key) => section.columns.find((c) => c.key === key)?.label ?? key;
  const totals = rows.map((r) => chart.type === "stacked"
    ? chart.values.reduce((s, k) => s + (number(r[k]) || 0), 0)
    : Math.max(...chart.values.map((k) => number(r[k]) || 0)));
  const max = niceMax(Math.max(1, ...totals));
  // Legend
  let lx = x;
  pdf.font("Helvetica").fontSize(8);
  chart.values.forEach((k, i) => {
    pdf.rect(lx, y + 2, 8, 8).fill(`#${colors[i]}`);
    pdf.fill(`#${C.ink}`).text(pdfSafe(labelOf(k)), lx + 12, y + 1, { lineBreak: false });
    lx += 24 + pdf.widthOfString(pdfSafe(labelOf(k)));
  });
  const top = y + 20, plotH = height - 48, base = top + plotH, left = x + 34, plotW = inner - 40;
  // Grid: 4 recessive lines with values on the one axis.
  for (let g = 0; g <= 4; g++) {
    const gy = base - (plotH * g) / 4;
    pdf.moveTo(left, gy).lineTo(left + plotW, gy).lineWidth(0.4).stroke(`#${C.rule}`);
    pdf.fill(`#${C.muted}`).fontSize(7).text(formatValue((max * g) / 4, Number.isInteger(max / 4) ? "int" : "num"), x, gy - 4, { width: 30, align: "right", lineBreak: false });
  }
  const slot = plotW / rows.length;
  const barW = Math.min(chart.type === "stacked" ? 28 : 14, (slot - 8) / (chart.type === "stacked" ? 1 : chart.values.length));
  rows.forEach((r, i) => {
    const cx = left + i * slot + slot / 2;
    if (chart.type === "stacked") {
      let acc = 0;
      chart.values.forEach((k, s) => {
        const v = number(r[k]) || 0;
        if (!v) return;
        const h = (v / max) * plotH;
        pdf.rect(cx - barW / 2, base - acc - h, barW, Math.max(0, h - 1)).fill(`#${colors[s]}`); // 1pt surface gap
        acc += h;
      });
    } else {
      const groupW = barW * chart.values.length + 2 * (chart.values.length - 1);
      chart.values.forEach((k, s) => {
        const h = ((number(r[k]) || 0) / max) * plotH;
        pdf.rect(cx - groupW / 2 + s * (barW + 2), base - h, barW, h).fill(`#${colors[s]}`);
      });
    }
    const label = pdfSafe(String(r[chart.label] ?? ""));
    pdf.fill(`#${C.ink}`).fontSize(6.5).text(label, cx - slot / 2 + 2, base + 4, { width: slot - 4, align: "center", height: 17, ellipsis: true });
  });
  return base + 24;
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
    labels: rows.map((r) => String(r[chart.label] ?? "")),
    values: rows.map((r) => number(r[k]) || 0),
  }));
  s.addChart(pptx.ChartType.bar, data, {
    x: 0.5, y: 1.2, w: 12.3, h: 5.6, barDir: "col", barGrouping: chart.type === "stacked" ? "stacked" : "clustered",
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
        else if (col.type === "date") cell.value = String(v).slice(0, 10);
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
