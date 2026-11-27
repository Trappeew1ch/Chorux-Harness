import { useEffect, useState } from "react";
import { strFromU8, unzipSync } from "fflate";

const wordNamespace = "http://schemas.openxmlformats.org/wordprocessingml/2006/main";

function wordText(node: Element): string {
  return Array.from(node.getElementsByTagNameNS(wordNamespace, "t"), (run) => run.textContent ?? "").join("");
}

type Block = { type: "text"; text: string; heading: boolean } | { type: "table"; rows: string[][] };

function readDocument(bytes: ArrayBuffer): Block[] {
  const name = "word/document.xml";
  const document = unzipSync(new Uint8Array(bytes), {
    filter: (entry) => entry.name === name && entry.originalSize <= 2_000_000,
  })[name];
  if (!document) throw new Error("The Word document is missing its body or is too large for inline preview.");
  const xml = new DOMParser().parseFromString(strFromU8(document), "application/xml");
  const body = xml.getElementsByTagNameNS(wordNamespace, "body")[0];
  if (!body) throw new Error("Could not read this Word document.");
  const blocks: Block[] = [];
  for (const element of Array.from(body.children).slice(0, 500)) {
    if (element.localName === "p") {
      const text = wordText(element);
      const style = element.getElementsByTagNameNS(wordNamespace, "pStyle")[0]?.getAttributeNS(wordNamespace, "val") ?? "";
      if (text.trim()) blocks.push({ type: "text", text, heading: /^(title|heading\d?)$/i.test(style) });
    } else if (element.localName === "tbl") {
      const rows = Array.from(element.children).filter((row) => row.localName === "tr").slice(0, 250).map((row) =>
        Array.from(row.children).filter((cell) => cell.localName === "tc").slice(0, 60).map((cell) => wordText(cell)));
      if (rows.length) blocks.push({ type: "table", rows });
    }
  }
  return blocks;
}

export function WordPreview({ url }: { url: string }) {
  const [blocks, setBlocks] = useState<Block[]>();
  const [error, setError] = useState("");
  useEffect(() => {
    const abort = new AbortController();
    void fetch(url, { signal: abort.signal, credentials: "omit" }).then(async (response) => {
      if (!response.ok) throw new Error("Word document unavailable.");
      const size = Number(response.headers.get("content-length"));
      if (size > 24 * 1024 * 1024) throw new Error("This document is too large for inline preview.");
      const data = await response.arrayBuffer();
      if (data.byteLength > 24 * 1024 * 1024) throw new Error("This document is too large for inline preview.");
      if (!abort.signal.aborted) setBlocks(readDocument(data));
    }).catch((reason) => { if (!abort.signal.aborted) setError(reason instanceof Error ? reason.message : String(reason)); });
    return () => abort.abort();
  }, [url]);
  if (!blocks?.length) return <p className="canvas-empty" role="status">{error || (blocks ? "This document has no text to preview." : "Loading Word document…")}</p>;
  return <article className="file-doc">
    <div className="md">
      {blocks.map((item, index) => item.type === "text" ? (item.heading ? <h3 key={index}>{item.text}</h3> : <p key={index}>{item.text}</p>)
        : <div className="md-table" key={index}><table><tbody>{item.rows.map((row, rowIndex) => <tr key={rowIndex}>
          {row.map((cell, columnIndex) => <td key={columnIndex}>{cell}</td>)}
        </tr>)}</tbody></table></div>)}
    </div>
  </article>;
}
