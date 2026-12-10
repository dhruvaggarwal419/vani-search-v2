// Print build/out/ramayana_html/<n>.html to site/pdf/ramayana-<n>.pdf with headless Chrome.
// usage: node build/ramayana_pdf.mjs   (needs puppeteer-core; set CHROME to the Chrome binary if not on macOS)
import puppeteer from "puppeteer-core";
import fs from "fs";
import path from "path";
const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
const dir = path.join(root, "build/out/ramayana_html");
const out = path.join(root, "site/pdf");
const b = await puppeteer.launch({ executablePath: process.env.CHROME || "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", headless: "new" });
for (const f of fs.readdirSync(dir).filter(f => f.endsWith(".html")).sort()) {
  const p = await b.newPage();
  await p.goto("file://" + path.join(dir, f), { waitUntil: "load", timeout: 0 });
  const n = f.replace(".html", "");
  await p.pdf({ path: path.join(out, `ramayana-${n}.pdf`), format: "A4", printBackground: true, timeout: 0,
    displayHeaderFooter: true, headerTemplate: "<span></span>",
    footerTemplate: `<div style="font-size:8px;width:100%;text-align:center;color:#888">Vālmīki Rāmāyaṇa · page <span class="pageNumber"></span> / <span class="totalPages"></span></div>` });
  await p.close();
  console.log("wrote", `ramayana-${n}.pdf`, Math.round(fs.statSync(path.join(out, `ramayana-${n}.pdf`)).size / 1024), "KB");
}
await b.close();
