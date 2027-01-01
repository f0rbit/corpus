import { fileURLToPath } from "node:url";
import { check_glyphs } from "@f0rbit/ui/starlight/check-glyphs";

// `×` in api/copy is multiplication between two code spans, which the scan blanks out.
const { files, findings } = await check_glyphs({
	dir: fileURLToPath(new URL("../dist", import.meta.url)),
	allow: [{ glyph: "×", file: "api/copy" }],
});

const report = findings.map((f) => `${f.file}:${f.line}: ${f.glyph} ${f.text}\n`).join("");
process.stdout.write(`${report}${files} pages checked, ${findings.length} glyphs found\n`);
process.exitCode = findings.length === 0 ? 0 : 1;
