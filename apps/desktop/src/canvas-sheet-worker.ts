import readWorkbook from "read-excel-file/web-worker";

self.onmessage = async ({ data }: MessageEvent<ArrayBuffer>) => {
  try {
    const sheets = (await readWorkbook(data)).map(({ sheet, data: rows }) => ({
      name: sheet,
      rows: rows.slice(0, 250).map((row) => row.slice(0, 60)),
      clipped: rows.length > 250 || rows.some((row) => row.length > 60),
    }));
    self.postMessage({ sheets });
  } catch {
    self.postMessage({ error: "Could not read this workbook." });
  }
};
