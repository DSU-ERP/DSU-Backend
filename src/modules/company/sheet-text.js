// Reads the cell text of an Excel workbook (.xlsx) so a list of USNs can be
// found in it. Every sheet, row by row, cells separated by tabs. Bounded: at
// most 20,000 rows in all, and only real .xlsx files (zip archives).
import ExcelJS from "exceljs";
import { httpError } from "../../platform/http/errors.js";

const MAX_ROWS = 20000;

export async function sheetText(buffer) {
  if (buffer.length < 4 || buffer.readUInt32LE(0) !== 0x04034b50)
    throw httpError(400, "NOT_XLSX", "That file is not an Excel workbook (.xlsx). Save it as .xlsx or .csv and try again.");
  const workbook = new ExcelJS.Workbook();
  try {
    await workbook.xlsx.load(buffer);
  } catch {
    throw httpError(400, "BAD_XLSX", "The Excel file could not be read. Save it again as .xlsx or .csv and try again.");
  }
  const lines = [];
  for (const sheet of workbook.worksheets) {
    sheet.eachRow({ includeEmpty: false }, (row) => {
      if (lines.length >= MAX_ROWS) return;
      const cells = [];
      row.eachCell({ includeEmpty: false }, (cell) => cells.push(String(cell.text ?? "").trim()));
      if (cells.length) lines.push(cells.join("\t"));
    });
  }
  return lines.join("\n");
}
