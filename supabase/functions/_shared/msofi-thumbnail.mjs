function csvToRows(csv) {
  const rows = [];
  let row = [];
  let field = "";
  let quoted = false;
  for (let index = 0; index < csv.length && rows.length < 7; index += 1) {
    const character = csv[index];
    if (character === '"' && quoted && csv[index + 1] === '"') {
      field += '"';
      index += 1;
    } else if (character === '"') {
      quoted = !quoted;
    } else if (character === "," && !quoted) {
      row.push(field);
      field = "";
    } else if ((character === "\n" || character === "\r") && !quoted) {
      if (character === "\r" && csv[index + 1] === "\n") index += 1;
      row.push(field);
      if (row.some((cell) => cell.trim())) rows.push(row);
      row = [];
      field = "";
    } else {
      field += character;
    }
  }
  row.push(field);
  if (row.some((cell) => cell.trim()) && rows.length < 7) rows.push(row);
  return rows;
}

function escapeXml(value) {
  const escaped = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&apos;" };
  return value.replace(/[&<>"']/g, (character) => escaped[character]);
}

export function buildTextThumbnail(text, format) {
  const source = String(text || "");
  const lines = format === "CSV"
    ? csvToRows(source.slice(0, 65_536)).map((row) => row.slice(0, 4).join("  |  "))
    : source.replace(/\r\n?/g, "\n").slice(0, 650).split("\n");
  const wrapped = lines.flatMap((line) => {
    const clean = line.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, "").trim();
    if (!clean) return [""];
    const pieces = [];
    for (let offset = 0; offset < clean.length; offset += 52) pieces.push(clean.slice(offset, offset + 52));
    return pieces;
  }).slice(0, 20);
  const textLines = wrapped.map((line, index) =>
    `<text x="34" y="${184 + index * 19}" fill="#263c5a" font-family="Arial,sans-serif" font-size="12">${escapeXml(line)}</text>`
  ).join("");
  const label = format === "CSV" ? "FIRST ROWS" : "FROM THE BEGINNING";
  return new TextEncoder().encode(
    `<svg xmlns="http://www.w3.org/2000/svg" width="480" height="640" viewBox="0 0 480 640"><rect width="480" height="640" rx="18" fill="#f3f6fb"/><rect x="18" y="18" width="444" height="604" rx="13" fill="#fff" stroke="#d8e0ec"/><rect x="18" y="18" width="444" height="112" rx="13" fill="#173c70"/><path d="M18 117h444v13H18z" fill="#173c70"/><text x="34" y="58" fill="#fff" font-family="Arial,sans-serif" font-size="13" font-weight="700">MSOFI AI LIBRARY</text><text x="34" y="91" fill="#fff" font-family="Arial,sans-serif" font-size="21" font-weight="700">${format}</text><text x="34" y="158" fill="#687a93" font-family="Arial,sans-serif" font-size="10" font-weight="700">${label}</text>${textLines}</svg>`,
  );
}

export function validatedThumbnailMime(bytes, declaredType) {
  const type = String(declaredType || "").split(";")[0].trim().toLowerCase();
  if (type === "image/png" && bytes.length >= 8 &&
      bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return type;
  if (type === "image/jpeg" && bytes.length >= 3 &&
      bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return type;
  if (type === "image/webp" && bytes.length >= 12 &&
      String.fromCharCode(...bytes.slice(0, 4)) === "RIFF" &&
      String.fromCharCode(...bytes.slice(8, 12)) === "WEBP") return type;
  if (type === "image/gif" && bytes.length >= 6 &&
      /^GIF8[79]a$/.test(String.fromCharCode(...bytes.slice(0, 6)))) return type;
  return "";
}
