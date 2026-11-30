/**
 * VS Code–style online document & code reader for Jbox Stream Previewer.
 *
 * Zero external dependencies, MV3 CSP compliant (no eval, no inline scripts, XSS-safe).
 * Supports both Jbox remote files (with Range partial preview for huge logs/texts)
 * and files extracted on-demand from archives (.zip/.tar/.7z/.rar/...).
 */

import { baseName, formatBytes, getFileExtension, normalizeRemotePath, parentRemotePath } from "./jbox_api.js";

export const DOC_PREVIEW_MAX_BYTES = 2 * 1024 * 1024; // 2 MiB max rendered text in reader

const LANG_DEFS = {
  markdown: { id: "markdown", label: "Markdown", color: "#519aba", isMarkdown: true },
  ipynb: { id: "ipynb", label: "Jupyter Notebook", color: "#f37626", isMarkdown: true, isNotebook: true },
  python: { id: "python", label: "Python", color: "#3572a5" },
  c: { id: "c", label: "C", color: "#689f63" },
  cpp: { id: "cpp", label: "C++", color: "#f34b7d" },
  javascript: { id: "javascript", label: "JavaScript", color: "#f1e05a" },
  typescript: { id: "typescript", label: "TypeScript", color: "#3178c6" },
  json: { id: "json", label: "JSON", color: "#cbcb41" },
  html: { id: "html", label: "HTML / XML", color: "#e34c26" },
  css: { id: "css", label: "CSS / SCSS", color: "#563d7c" },
  yaml: { id: "yaml", label: "YAML / TOML", color: "#cb171e" },
  shell: { id: "shell", label: "Shell / Script", color: "#89e051" },
  sql: { id: "sql", label: "SQL", color: "#e38c00" },
  rust: { id: "rust", label: "Rust", color: "#dea584" },
  go: { id: "go", label: "Go", color: "#00add8" },
  java: { id: "java", label: "Java / Kotlin", color: "#b07219" },
  latex: { id: "latex", label: "LaTeX", color: "#3d6117" },
  matlab: { id: "matlab", label: "MATLAB / R", color: "#e16737" },
  verilog: { id: "verilog", label: "Verilog / HDL", color: "#b2b7f8" },
  diff: { id: "diff", label: "Diff / Patch", color: "#88c0d0" },
  csv: { id: "csv", label: "CSV / Table", color: "#2ea043" },
  ini: { id: "ini", label: "Config / INI", color: "#9da5b4" },
  text: { id: "text", label: "Plain Text", color: "#94a3b8" },
};

const EXT_TO_LANG = new Map([
  // Markdown & Notebooks
  ["md", "markdown"],
  ["markdown", "markdown"],
  ["mdx", "markdown"],
  ["rmd", "markdown"],
  ["ipynb", "ipynb"],
  // Python
  ["py", "python"],
  ["pyw", "python"],
  ["pyi", "python"],
  ["pyx", "python"],
  ["pxd", "python"],
  // C / C++
  ["c", "c"],
  ["h", "c"],
  ["cpp", "cpp"],
  ["cc", "cpp"],
  ["cxx", "cpp"],
  ["hpp", "cpp"],
  ["hh", "cpp"],
  ["hxx", "cpp"],
  ["ino", "cpp"],
  ["cu", "cpp"],
  ["cuh", "cpp"],
  // JS / TS
  ["js", "javascript"],
  ["mjs", "javascript"],
  ["cjs", "javascript"],
  ["jsx", "javascript"],
  ["ts", "typescript"],
  ["tsx", "typescript"],
  ["mts", "typescript"],
  ["cts", "typescript"],
  // Data / Config
  ["json", "json"],
  ["jsonc", "json"],
  ["json5", "json"],
  ["jsonl", "json"],
  ["yaml", "yaml"],
  ["yml", "yaml"],
  ["toml", "yaml"],
  ["ini", "ini"],
  ["cfg", "ini"],
  ["conf", "ini"],
  ["env", "ini"],
  ["properties", "ini"],
  ["editorconfig", "ini"],
  ["csv", "csv"],
  ["tsv", "csv"],
  // Web / Markup
  ["html", "html"],
  ["htm", "html"],
  ["xhtml", "html"],
  ["xml", "html"],
  ["svg", "html"],
  ["plist", "html"],
  ["vue", "html"],
  ["svelte", "html"],
  ["css", "css"],
  ["scss", "css"],
  ["sass", "css"],
  ["less", "css"],
  // Shell / Build
  ["sh", "shell"],
  ["bash", "shell"],
  ["zsh", "shell"],
  ["fish", "shell"],
  ["bat", "shell"],
  ["cmd", "shell"],
  ["ps1", "shell"],
  ["cmake", "shell"],
  ["mk", "shell"],
  ["dockerfile", "shell"],
  ["gitignore", "ini"],
  ["gitattributes", "ini"],
  ["npmrc", "ini"],
  // Other languages
  ["sql", "sql"],
  ["rs", "rust"],
  ["go", "go"],
  ["java", "java"],
  ["kt", "java"],
  ["kts", "java"],
  ["cs", "java"],
  ["swift", "java"],
  ["scala", "java"],
  ["dart", "java"],
  ["php", "javascript"],
  ["rb", "python"],
  ["lua", "javascript"],
  ["jl", "python"],
  ["r", "matlab"],
  ["m", "matlab"],
  ["tex", "latex"],
  ["sty", "latex"],
  ["cls", "latex"],
  ["bib", "latex"],
  ["v", "verilog"],
  ["sv", "verilog"],
  ["vh", "verilog"],
  ["vhd", "verilog"],
  ["vhdl", "verilog"],
  ["asm", "c"],
  ["s", "c"],
  ["proto", "typescript"],
  ["graphql", "typescript"],
  ["gql", "typescript"],
  // Diff / Plain text / Logs / Subtitles
  ["diff", "diff"],
  ["patch", "diff"],
  ["txt", "text"],
  ["text", "text"],
  ["log", "text"],
  ["out", "text"],
  ["err", "text"],
  ["srt", "text"],
  ["vtt", "text"],
  ["ass", "text"],
  ["lrc", "text"],
  ["nfo", "text"],
]);

const SPECIAL_BASENAMES = new Map([
  ["makefile", "shell"],
  ["gnumakefile", "shell"],
  ["dockerfile", "shell"],
  ["cmakelists.txt", "shell"],
  ["justfile", "shell"],
  ["procfile", "yaml"],
  ["readme", "markdown"],
  ["license", "text"],
  ["licence", "text"],
  ["changelog", "markdown"],
  ["authors", "text"],
  ["notice", "text"],
  ["todo", "markdown"],
  [".gitignore", "ini"],
  [".gitattributes", "ini"],
  [".editorconfig", "ini"],
  [".env", "ini"],
  [".npmrc", "ini"],
  [".bashrc", "shell"],
  [".zshrc", "shell"],
]);

const JBOX_OFFICE_EXTS = new Set(["doc", "docx", "xls", "xlsx", "ppt", "pptx", "wps", "et", "dps", "rtf"]);
const JBOX_PDF_EXTS = new Set(["pdf"]);
const JBOX_VIDEO_EXTS = new Set(["mp4", "mov", "webm", "mkv", "avi", "flv", "m4v", "wmv"]);
const JBOX_AUDIO_EXTS = new Set(["mp3", "wav", "flac", "m4a", "ogg", "aac", "wma"]);

export function detectDocLanguage(filename) {
  const name = baseName(filename || "");
  const lower = name.toLowerCase();
  if (SPECIAL_BASENAMES.has(lower)) {
    const id = SPECIAL_BASENAMES.get(lower);
    return LANG_DEFS[id] || LANG_DEFS.text;
  }
  const ext = getFileExtension(lower);
  if (ext && EXT_TO_LANG.has(ext)) {
    const id = EXT_TO_LANG.get(ext);
    return LANG_DEFS[id] || LANG_DEFS.text;
  }
  return null;
}

export function isReadableDocFilename(filename) {
  return detectDocLanguage(filename) !== null;
}

export function isJboxNativePreviewFilename(filename) {
  const ext = getFileExtension(filename || "");
  return (
    JBOX_OFFICE_EXTS.has(ext) ||
    JBOX_PDF_EXTS.has(ext) ||
    JBOX_VIDEO_EXTS.has(ext) ||
    JBOX_AUDIO_EXTS.has(ext)
  );
}

export function getJboxNativeActionLabel(filename) {
  const ext = getFileExtension(filename || "");
  if (JBOX_OFFICE_EXTS.has(ext)) return "原云盘预览 / 编辑";
  if (JBOX_PDF_EXTS.has(ext)) return "原云盘阅读";
  if (JBOX_VIDEO_EXTS.has(ext) || JBOX_AUDIO_EXTS.has(ext)) return "原云盘播放";
  return "原云盘打开";
}

export function buildJboxNativePreviewUrl(remotePath) {
  const norm = normalizeRemotePath(remotePath || "/");
  const name = baseName(norm);
  const dir = parentRemotePath(norm);
  const relDir = dir === "/" ? "" : dir.slice(1);
  const params = new URLSearchParams({
    name,
    path: relDir,
    from: "personalSpace",
    spaceOrgId: "1",
    spaceTag: "personal",
  });
  return `https://pan.sjtu.edu.cn/web/preview/media?${params.toString()}`;
}

export function buildJboxNativeDirUrl(remoteDir) {
  const norm = normalizeRemotePath(remoteDir || "/");
  if (norm === "/") {
    return "https://pan.sjtu.edu.cn/web/desktop/personalSpace";
  }
  const params = new URLSearchParams({ path: norm.slice(1) });
  return `https://pan.sjtu.edu.cn/web/desktop/personalSpace?${params.toString()}`;
}

export function escapeHtml(str) {
  return String(str ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

export function decodeTextBuffer(uint8Array) {
  const bytes = uint8Array instanceof Uint8Array ? uint8Array : new Uint8Array(uint8Array || []);
  // Strip UTF-8 BOM if present
  let start = 0;
  if (bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
    start = 3;
  }
  const slice = start ? bytes.subarray(start) : bytes;

  try {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(slice);
    return { text, encoding: start ? "UTF-8 BOM" : "UTF-8" };
  } catch {
    // Try GB18030 for legacy Chinese documents/code files
    try {
      const text = new TextDecoder("gb18030", { fatal: true }).decode(slice);
      return { text, encoding: "GB18030" };
    } catch {
      const text = new TextDecoder("utf-8", { fatal: false }).decode(slice);
      return { text, encoding: "UTF-8 (容错)" };
    }
  }
}

// --- Lightweight, XSS-safe VS Code Syntax Highlighter ---

const KEYWORDS_BY_LANG = {
  python: new Set([
    "and", "as", "assert", "async", "await", "break", "class", "continue", "def", "del",
    "elif", "else", "except", "finally", "for", "from", "global", "if", "import", "in",
    "is", "lambda", "match", "case", "nonlocal", "not", "or", "pass", "raise", "return",
    "try", "while", "with", "yield", "True", "False", "None", "self", "cls",
  ]),
  c: new Set([
    "auto", "break", "case", "char", "const", "continue", "default", "do", "double", "else",
    "enum", "extern", "float", "for", "goto", "if", "inline", "int", "long", "register",
    "restrict", "return", "short", "signed", "sizeof", "static", "struct", "switch", "typedef",
    "union", "unsigned", "void", "volatile", "while", "NULL", "true", "false", "bool",
  ]),
  cpp: new Set([
    "alignas", "alignof", "auto", "bool", "break", "case", "catch", "char", "class", "const",
    "constexpr", "const_cast", "continue", "decltype", "default", "delete", "do", "double",
    "dynamic_cast", "else", "enum", "explicit", "export", "extern", "false", "float", "for",
    "friend", "goto", "if", "inline", "int", "long", "mutable", "namespace", "new", "noexcept",
    "nullptr", "operator", "override", "final", "private", "protected", "public", "return",
    "short", "signed", "sizeof", "static", "static_cast", "struct", "switch", "template",
    "this", "throw", "true", "try", "typedef", "typename", "union", "unsigned", "using",
    "virtual", "void", "volatile", "while", "std",
  ]),
  javascript: new Set([
    "async", "await", "break", "case", "catch", "class", "const", "continue", "debugger",
    "default", "delete", "do", "else", "export", "extends", "false", "finally", "for",
    "from", "function", "if", "import", "in", "instanceof", "let", "new", "null", "of",
    "return", "static", "super", "switch", "this", "throw", "true", "try", "typeof",
    "undefined", "var", "void", "while", "with", "yield",
  ]),
  typescript: new Set([
    "abstract", "as", "async", "await", "break", "case", "catch", "class", "const", "continue",
    "declare", "default", "delete", "do", "else", "enum", "export", "extends", "false",
    "finally", "for", "from", "function", "if", "implements", "import", "in", "instanceof",
    "interface", "is", "keyof", "let", "namespace", "new", "null", "of", "private",
    "protected", "public", "readonly", "return", "static", "super", "switch", "this", "throw",
    "true", "try", "type", "typeof", "undefined", "var", "void", "while", "yield",
  ]),
  rust: new Set([
    "as", "async", "await", "break", "const", "continue", "crate", "dyn", "else", "enum",
    "extern", "false", "fn", "for", "if", "impl", "in", "let", "loop", "match", "mod",
    "move", "mut", "pub", "ref", "return", "self", "Self", "static", "struct", "super",
    "trait", "true", "type", "unsafe", "use", "where", "while",
  ]),
  go: new Set([
    "break", "case", "chan", "const", "continue", "default", "defer", "else", "fallthrough",
    "for", "func", "go", "goto", "if", "import", "interface", "map", "package", "range",
    "return", "select", "struct", "switch", "type", "var", "true", "false", "nil",
  ]),
  java: new Set([
    "abstract", "boolean", "break", "byte", "case", "catch", "char", "class", "const",
    "continue", "default", "do", "double", "else", "enum", "extends", "false", "final",
    "finally", "float", "for", "if", "implements", "import", "instanceof", "int", "interface",
    "long", "native", "new", "null", "package", "private", "protected", "public", "return",
    "short", "static", "super", "switch", "synchronized", "this", "throw", "throws", "true",
    "try", "var", "val", "fun", "void", "while",
  ]),
  shell: new Set([
    "if", "then", "else", "elif", "fi", "for", "while", "until", "do", "done", "case", "esac",
    "in", "function", "return", "export", "local", "readonly", "set", "unset", "shift",
    "exit", "true", "false", "echo", "cd", "sudo", "FROM", "RUN", "CMD", "COPY", "ADD",
    "ENV", "WORKDIR", "EXPOSE", "ENTRYPOINT", "ARG",
  ]),
  sql: new Set([
    "SELECT", "FROM", "WHERE", "INSERT", "INTO", "VALUES", "UPDATE", "SET", "DELETE",
    "CREATE", "TABLE", "INDEX", "VIEW", "DROP", "ALTER", "ADD", "JOIN", "LEFT", "RIGHT",
    "INNER", "OUTER", "ON", "AS", "AND", "OR", "NOT", "IN", "IS", "NULL", "ORDER", "BY",
    "GROUP", "HAVING", "LIMIT", "OFFSET", "DISTINCT", "UNION", "ALL", "CASE", "WHEN",
    "THEN", "ELSE", "END", "PRIMARY", "KEY", "FOREIGN", "REFERENCES", "COUNT", "SUM", "AVG",
    "select", "from", "where", "insert", "into", "values", "update", "set", "delete",
    "create", "table", "drop", "alter", "join", "left", "right", "inner", "on", "as",
    "and", "or", "not", "in", "is", "null", "order", "by", "group", "having", "limit",
  ]),
  matlab: new Set([
    "function", "end", "if", "elseif", "else", "for", "while", "switch", "case", "otherwise",
    "try", "catch", "return", "break", "continue", "global", "persistent", "classdef",
    "properties", "methods", "true", "false", "TRUE", "FALSE", "NULL", "NA", "library",
  ]),
  verilog: new Set([
    "module", "endmodule", "input", "output", "inout", "wire", "reg", "logic", "bit",
    "always", "always_ff", "always_comb", "posedge", "negedge", "begin", "end", "if", "else",
    "case", "endcase", "assign", "parameter", "localparam", "generate", "endgenerate", "for",
  ]),
};

const BUILTIN_TYPES = new Set([
  "int8_t", "int16_t", "int32_t", "int64_t", "uint8_t", "uint16_t", "uint32_t", "uint64_t",
  "size_t", "ssize_t", "ptrdiff_t", "string", "vector", "map", "set", "pair", "tuple",
  "String", "Number", "Boolean", "Object", "Array", "Promise", "Map", "Set", "Uint8Array",
  "Blob", "Response", "Error", "Option", "Result", "Vec", "Box", "Arc", "Rc",
  "int", "float", "str", "list", "dict", "bool", "bytes", "any", "unknown", "never",
]);

function normalizeFenceLang(raw) {
  const s = String(raw || "").trim().toLowerCase();
  if (!s) return "text";
  if (LANG_DEFS[s]) return s;
  if (EXT_TO_LANG.has(s)) return EXT_TO_LANG.get(s);
  if (s === "c++" || s === "cxx") return "cpp";
  if (s === "py" || s === "python3") return "python";
  if (s === "js" || s === "node") return "javascript";
  if (s === "ts") return "typescript";
  if (s === "bash" || s === "sh" || s === "zsh" || s === "shell") return "shell";
  if (s === "yml") return "yaml";
  if (s === "md") return "markdown";
  return "text";
}

function span(cls, rawText) {
  return `<span class="${cls}">${escapeHtml(rawText)}</span>`;
}

function highlightJson(code) {
  const re =
    /("(?:\\.|[^"\\])*")(\s*:)?|\b(?:true|false|null)\b|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?|\/\/[^\n]*|\/\*[\s\S]*?\*\//g;
  let out = "";
  let last = 0;
  let m;
  while ((m = re.exec(code)) !== null) {
    if (m.index > last) out += escapeHtml(code.slice(last, m.index));
    const tok = m[0];
    if (m[1]) {
      if (m[2]) {
        out += span("tok-prop", m[1]) + escapeHtml(m[2]);
      } else {
        out += span("tok-str", m[1]);
      }
    } else if (tok.startsWith("/")) {
      out += span("tok-com", tok);
    } else if (/^[tfn]/.test(tok)) {
      out += span("tok-kw", tok);
    } else {
      out += span("tok-num", tok);
    }
    last = re.lastIndex;
  }
  if (last < code.length) out += escapeHtml(code.slice(last));
  return out;
}

function highlightHtml(code) {
  const re = /<!--[\s\S]*?-->|<\/?[a-zA-Z][\w:-]*|\/?>|([a-zA-Z_:][\w:.-]*)(\s*=\s*)("[^"]*"|'[^']*')/g;
  let out = "";
  let last = 0;
  let m;
  while ((m = re.exec(code)) !== null) {
    if (m.index > last) out += escapeHtml(code.slice(last, m.index));
    const tok = m[0];
    if (tok.startsWith("<!--")) {
      out += span("tok-com", tok);
    } else if (tok.startsWith("<") || tok.endsWith(">")) {
      out += span("tok-kw", tok);
    } else if (m[1]) {
      out += span("tok-prop", m[1]) + escapeHtml(m[2]) + span("tok-str", m[3]);
    } else {
      out += escapeHtml(tok);
    }
    last = re.lastIndex;
  }
  if (last < code.length) out += escapeHtml(code.slice(last));
  return out;
}

function highlightCss(code) {
  const re =
    /\/\*[\s\S]*?\*\/|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|@[a-zA-Z-]+|#[0-9a-fA-F]{3,8}\b|\b\d+(?:\.\d+)?(?:px|rem|em|vh|vw|%|ms|s|deg)?\b|([a-zA-Z-]+)(\s*:)/g;
  let out = "";
  let last = 0;
  let m;
  while ((m = re.exec(code)) !== null) {
    if (m.index > last) out += escapeHtml(code.slice(last, m.index));
    const tok = m[0];
    if (tok.startsWith("/*")) out += span("tok-com", tok);
    else if (tok.startsWith('"') || tok.startsWith("'")) out += span("tok-str", tok);
    else if (tok.startsWith("@")) out += span("tok-kw", tok);
    else if (m[1]) out += span("tok-prop", m[1]) + escapeHtml(m[2]);
    else out += span("tok-num", tok);
    last = re.lastIndex;
  }
  if (last < code.length) out += escapeHtml(code.slice(last));
  return out;
}

function highlightYamlOrIni(code) {
  return code
    .split("\n")
    .map((line) => {
      if (/^\s*[#;]/.test(line)) return span("tok-com", line);
      if (/^\s*\[[^\]]+\]\s*$/.test(line)) return span("tok-macro", line);
      const m = line.match(/^(\s*-?\s*)([\w./-]+)(\s*[:=]\s*)(.*)$/);
      if (m) {
        const [, lead, key, sep, val] = m;
        let valHtml = escapeHtml(val);
        if (/^(?:"[^"]*"|'[^']*')$/.test(val.trim())) valHtml = span("tok-str", val);
        else if (/^(?:true|false|null|yes|no|on|off)$/i.test(val.trim())) valHtml = span("tok-kw", val);
        else if (/^-?\d+(?:\.\d+)?$/.test(val.trim())) valHtml = span("tok-num", val);
        return escapeHtml(lead) + span("tok-prop", key) + escapeHtml(sep) + valHtml;
      }
      return escapeHtml(line);
    })
    .join("\n");
}

function highlightDiff(code) {
  return code
    .split("\n")
    .map((line) => {
      if (line.startsWith("@@")) return span("tok-macro", line);
      if (line.startsWith("+++") || line.startsWith("---")) return span("tok-kw", line);
      if (line.startsWith("+")) return `<span class="tok-diff-add">${escapeHtml(line)}</span>`;
      if (line.startsWith("-")) return `<span class="tok-diff-del">${escapeHtml(line)}</span>`;
      return escapeHtml(line);
    })
    .join("\n");
}

function highlightMarkdownSource(code) {
  return code
    .split("\n")
    .map((line) => {
      if (/^\s{0,3}#{1,6}\s/.test(line)) return span("tok-kw", line);
      if (/^\s*```/.test(line)) return span("tok-macro", line);
      if (/^\s*>/.test(line)) return span("tok-com", line);
      if (/^\s*(?:[-*+]|\d+\.)\s/.test(line)) {
        const m = line.match(/^(\s*(?:[-*+]|\d+\.)\s)(.*)$/);
        return span("tok-num", m[1]) + escapeHtml(m[2]);
      }
      return escapeHtml(line);
    })
    .join("\n");
}

function highlightLatex(code) {
  const re = /%[^\n]*|\\[a-zA-Z@]+|\\.|[{}[\]]|\$\$?[^$\n]+\$\$?/g;
  let out = "";
  let last = 0;
  let m;
  while ((m = re.exec(code)) !== null) {
    if (m.index > last) out += escapeHtml(code.slice(last, m.index));
    const tok = m[0];
    if (tok.startsWith("%")) out += span("tok-com", tok);
    else if (tok.startsWith("\\")) out += span("tok-kw", tok);
    else if (tok.startsWith("$")) out += span("tok-str", tok);
    else out += span("tok-num", tok);
    last = re.lastIndex;
  }
  if (last < code.length) out += escapeHtml(code.slice(last));
  return out;
}

export function highlightCodeToHtml(code, langId = "text") {
  const src = String(code ?? "");
  const lang = normalizeFenceLang(langId);

  if (lang === "text" || lang === "csv") return escapeHtml(src);
  if (lang === "json") return highlightJson(src);
  if (lang === "html") return highlightHtml(src);
  if (lang === "css") return highlightCss(src);
  if (lang === "yaml" || lang === "ini") return highlightYamlOrIni(src);
  if (lang === "diff") return highlightDiff(src);
  if (lang === "markdown" || lang === "ipynb") return highlightMarkdownSource(src);
  if (lang === "latex") return highlightLatex(src);

  const kwSet = KEYWORDS_BY_LANG[lang] || KEYWORDS_BY_LANG.javascript;
  const hashComment = lang === "python" || lang === "shell";
  const sqlComment = lang === "sql";
  const matlabComment = lang === "matlab";
  const cPreproc = lang === "c" || lang === "cpp";

  // Build single-pass tokenizer pattern for this language family
  const parts = [];
  if (hashComment) {
    parts.push(`"""[\\s\\S]*?"""`, `'''[\\s\\S]*?'''`, `#[^\\n]*`);
  } else if (sqlComment) {
    parts.push(`--[^\\n]*`, `\\/\\*[\\s\\S]*?\\*\\/`);
  } else if (matlabComment) {
    parts.push(`%[^\\n]*`, `#[^\\n]*`);
  } else {
    parts.push(`\\/\\*[\\s\\S]*?\\*\\/`, `\\/\\/[^\\n]*`);
  }

  if (cPreproc) {
    parts.push(`^[ \\t]*#[ \\t]*[a-zA-Z_]+[^\\n]*`);
  }

  parts.push(
    `"(?:\\\\.|[^"\\\\\\n])*"`,
    `'(?:\\\\.|[^'\\\\\\n])*'`,
    "`(?:\\\\.|[^`\\\\])*`",
    `@[a-zA-Z_][\\w.]*`,
    `\\b0[xXbBoO][0-9a-fA-F_]+\\b|\\b\\d+(?:\\.\\d+)?(?:[eE][+-]?\\d+)?[uUlLfF]*\\b`,
    `\\b[a-zA-Z_][a-zA-Z0-9_]*\\b`
  );

  const re = new RegExp(parts.join("|"), "gm");
  let out = "";
  let last = 0;
  let m;
  while ((m = re.exec(src)) !== null) {
    if (m.index > last) out += escapeHtml(src.slice(last, m.index));
    const tok = m[0];
    const ch = tok[0];

    if (
      (hashComment && ch === "#") ||
      (sqlComment && (tok.startsWith("--") || tok.startsWith("/*"))) ||
      (matlabComment && (ch === "%" || ch === "#")) ||
      (!hashComment && !sqlComment && !matlabComment && (tok.startsWith("//") || tok.startsWith("/*")))
    ) {
      out += span("tok-com", tok);
    } else if (cPreproc && /^\s*#/.test(tok)) {
      out += span("tok-macro", tok);
    } else if (ch === '"' || ch === "'" || ch === "`") {
      out += span("tok-str", tok);
    } else if (ch === "@") {
      out += span("tok-macro", tok);
    } else if (ch >= "0" && ch <= "9") {
      out += span("tok-num", tok);
    } else if (kwSet.has(tok)) {
      out += span("tok-kw", tok);
    } else if (BUILTIN_TYPES.has(tok)) {
      out += span("tok-type", tok);
    } else {
      // Check if followed by '(' -> function call
      const nextChar = src[re.lastIndex];
      if (nextChar === "(") {
        out += span("tok-fn", tok);
      } else {
        out += escapeHtml(tok);
      }
    }
    last = re.lastIndex;
  }
  if (last < src.length) out += escapeHtml(src.slice(last));
  return out;
}

// --- Jupyter .ipynb -> Markdown Converter ---

export function formatIpynbToMarkdown(jsonText) {
  try {
    const nb = JSON.parse(jsonText);
    if (!nb || !Array.isArray(nb.cells)) return null;
    const kernelLang = nb.metadata?.kernelspec?.language || "python";
    const sections = [];
    let codeIndex = 0;

    for (const cell of nb.cells) {
      const source = Array.isArray(cell.source) ? cell.source.join("") : String(cell.source || "");
      if (cell.cell_type === "markdown") {
        if (source.trim()) sections.push(source.trimEnd());
      } else if (cell.cell_type === "code") {
        codeIndex += 1;
        const execLabel = cell.execution_count != null ? `In [${cell.execution_count}]` : `Cell ${codeIndex}`;
        sections.push(`> **${execLabel}**\n\n\`\`\`${kernelLang}\n${source.replace(/\n$/, "")}\n\`\`\``);
        if (Array.isArray(cell.outputs) && cell.outputs.length > 0) {
          const textOuts = [];
          for (const out of cell.outputs) {
            if (out.text) {
              textOuts.push(Array.isArray(out.text) ? out.text.join("") : String(out.text));
            } else if (out.data?.["text/plain"]) {
              const tp = out.data["text/plain"];
              textOuts.push(Array.isArray(tp) ? tp.join("") : String(tp));
            } else if (out.ename || out.evalue) {
              textOuts.push(`${out.ename || "Error"}: ${out.evalue || ""}`);
            }
          }
          const combined = textOuts.join("\n").trim();
          if (combined) {
            const clipped = combined.length > 2000 ? `${combined.slice(0, 2000)}\n... (输出已截断)` : combined;
            sections.push(`\`\`\`text\n${clipped}\n\`\`\``);
          }
        }
      }
    }
    return sections.join("\n\n");
  } catch {
    return null;
  }
}

// --- XSS-safe Markdown Renderer (VS Code Preview Style) ---

function sanitizeLinkUrl(rawUrl) {
  const trimmed = String(rawUrl || "").trim();
  if (!trimmed) return null;
  if (trimmed.startsWith("#")) return trimmed;
  try {
    const u = new URL(trimmed);
    if (u.protocol === "http:" || u.protocol === "https:" || u.protocol === "mailto:") {
      return u.href;
    }
  } catch {
    return null;
  }
  return null;
}

function renderInlineMarkdown(text) {
  const codeSlots = [];
  let working = String(text || "").replace(/`([^`\n]+)`/g, (_m, inner) => {
    const idx = codeSlots.length;
    codeSlots.push(`<code>${escapeHtml(inner)}</code>`);
    return `\u0000CODE${idx}\u0000`;
  });

  working = escapeHtml(working);

  // Images -> show alt pill / safe external link (avoid leaking external image tracking in MV3)
  working = working.replace(/!\[([^\]]*)\]\(([^)\s]+)(?:\s+&quot;[^&]*&quot;)?\)/g, (_m, alt, url) => {
    const safe = sanitizeLinkUrl(url);
    const label = alt || "图片";
    if (safe) {
      return `<a class="md-img-link" href="${escapeHtml(safe)}" target="_blank" rel="noopener">[图片: ${label}] ↗</a>`;
    }
    return `<span class="md-img-ref">[图片: ${label}]</span>`;
  });

  // Links [label](url)
  working = working.replace(/\[([^\]]+)\]\(([^)\s]+)(?:\s+&quot;[^&]*&quot;)?\)/g, (_m, label, url) => {
    const safe = sanitizeLinkUrl(url);
    if (!safe) return label;
    return `<a href="${escapeHtml(safe)}" target="_blank" rel="noopener">${label}</a>`;
  });

  // Bold, Italic, Strikethrough
  working = working
    .replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>")
    .replace(/__([^_]+)__/g, "<strong>$1</strong>")
    .replace(/~~([^~]+)~~/g, "<del>$1</del>")
    .replace(/(^|[\s(])\*([^*\n]+)\*(?=$|[\s).,!?:;])/g, "$1<em>$2</em>");

  // Restore inline code spans
  return working.replace(/\u0000CODE(\d+)\u0000/g, (_m, idx) => codeSlots[Number(idx)] || "");
}

function parseTableCells(line) {
  return line
    .trim()
    .replace(/^\|/, "")
    .replace(/\|$/, "")
    .split("|")
    .map((c) => c.trim());
}

export function renderMarkdownToHtml(markdownText) {
  const lines = String(markdownText || "").replace(/\r\n?/g, "\n").split("\n");
  const out = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];

    // Blank line
    if (!line.trim()) {
      i += 1;
      continue;
    }

    // Fenced code block
    const fenceMatch = line.match(/^\s*(`{3,}|~{3,})\s*([^\s`~]*)/);
    if (fenceMatch) {
      const marker = fenceMatch[1][0];
      const markerLen = fenceMatch[1].length;
      const langRaw = fenceMatch[2] || "";
      const codeLines = [];
      i += 1;
      while (i < lines.length) {
        const closeRe = new RegExp(`^\\s*${marker}{${markerLen},}\\s*$`);
        if (closeRe.test(lines[i])) {
          i += 1;
          break;
        }
        codeLines.push(lines[i]);
        i += 1;
      }
      const codeBody = codeLines.join("\n");
      const langNorm = normalizeFenceLang(langRaw);
      const langLabel = langRaw || (LANG_DEFS[langNorm]?.label || "text");
      out.push(
        `<div class="md-code-block"><div class="md-code-head"><span>${escapeHtml(
          langLabel
        )}</span></div><pre><code>${highlightCodeToHtml(codeBody, langNorm)}</code></pre></div>`
      );
      continue;
    }

    // ATX Heading
    const headMatch = line.match(/^\s{0,3}(#{1,6})\s+(.+?)\s*#*$/);
    if (headMatch) {
      const level = headMatch[1].length;
      out.push(`<h${level}>${renderInlineMarkdown(headMatch[2])}</h${level}>`);
      i += 1;
      continue;
    }

    // Horizontal Rule
    if (/^\s*(?:[-*_]\s*){3,}$/.test(line)) {
      out.push("<hr />");
      i += 1;
      continue;
    }

    // GFM Table
    if (
      line.includes("|") &&
      i + 1 < lines.length &&
      /^\s*\|?\s*:?-{3,}:?\s*(?:\|\s*:?-{3,}:?\s*)+\|?\s*$/.test(lines[i + 1])
    ) {
      const headers = parseTableCells(line);
      const aligns = parseTableCells(lines[i + 1]).map((sep) => {
        if (sep.startsWith(":") && sep.endsWith(":")) return "center";
        if (sep.endsWith(":")) return "right";
        return "left";
      });
      i += 2;
      const bodyRows = [];
      while (i < lines.length && lines[i].trim() && lines[i].includes("|")) {
        bodyRows.push(parseTableCells(lines[i]));
        i += 1;
      }
      const thead = headers
        .map((h, idx) => `<th style="text-align:${aligns[idx] || "left"}">${renderInlineMarkdown(h)}</th>`)
        .join("");
      const tbody = bodyRows
        .map(
          (row) =>
            `<tr>${headers
              .map(
                (_h, idx) =>
                  `<td style="text-align:${aligns[idx] || "left"}">${renderInlineMarkdown(row[idx] || "")}</td>`
              )
              .join("")}</tr>`
        )
        .join("");
      out.push(`<div class="md-table-wrap"><table><thead><tr>${thead}</tr></thead><tbody>${tbody}</tbody></table></div>`);
      continue;
    }

    // Blockquote
    if (/^\s*>\s?/.test(line)) {
      const qLines = [];
      while (i < lines.length && /^\s*>\s?/.test(lines[i])) {
        qLines.push(lines[i].replace(/^\s*>\s?/, ""));
        i += 1;
      }
      out.push(`<blockquote>${renderMarkdownToHtml(qLines.join("\n"))}</blockquote>`);
      continue;
    }

    // Unordered or Task List
    if (/^\s*[-*+]\s+/.test(line)) {
      const items = [];
      while (i < lines.length && /^\s*[-*+]\s+/.test(lines[i])) {
        const rawItem = lines[i].replace(/^\s*[-*+]\s+/, "");
        const taskMatch = rawItem.match(/^\[([ xX])\]\s+(.*)$/);
        if (taskMatch) {
          const checked = taskMatch[1].toLowerCase() === "x";
          items.push(
            `<li class="md-task-item"><input type="checkbox" disabled ${
              checked ? "checked" : ""
            } /><span>${renderInlineMarkdown(taskMatch[2])}</span></li>`
          );
        } else {
          items.push(`<li>${renderInlineMarkdown(rawItem)}</li>`);
        }
        i += 1;
      }
      out.push(`<ul>${items.join("")}</ul>`);
      continue;
    }

    // Ordered List
    if (/^\s*\d+\.\s+/.test(line)) {
      const items = [];
      while (i < lines.length && /^\s*\d+\.\s+/.test(lines[i])) {
        const rawItem = lines[i].replace(/^\s*\d+\.\s+/, "");
        items.push(`<li>${renderInlineMarkdown(rawItem)}</li>`);
        i += 1;
      }
      out.push(`<ol>${items.join("")}</ol>`);
      continue;
    }

    // Paragraph
    const paraLines = [];
    while (
      i < lines.length &&
      lines[i].trim() &&
      !/^\s*(`{3,}|~{3,})/.test(lines[i]) &&
      !/^\s{0,3}#{1,6}\s+/.test(lines[i]) &&
      !/^\s*>\s?/.test(lines[i]) &&
      !/^\s*[-*+]\s+/.test(lines[i]) &&
      !/^\s*\d+\.\s+/.test(lines[i]) &&
      !/^\s*(?:[-*_]\s*){3,}$/.test(lines[i])
    ) {
      paraLines.push(lines[i]);
      i += 1;
    }
    out.push(`<p>${paraLines.map((l) => renderInlineMarkdown(l)).join("<br />")}</p>`);
  }

  return out.join("\n");
}

// --- VS Code Modal Controller ---

export class DocViewerController {
  constructor({ onToast } = {}) {
    this._onToast = onToast || (() => {});
    this._reqSeq = 0;
    this._fontSize = 13.5;
    this._wrap = false;
    this._mdMode = "preview"; // "preview" | "source"
    this._current = null;

    this._modal = document.getElementById("doc-modal");
    this._langDot = document.getElementById("doc-lang-dot");
    this._tabName = document.getElementById("doc-tab-name");
    this._breadcrumb = document.getElementById("doc-breadcrumb");
    this._btnMdToggle = document.getElementById("btn-doc-md-toggle");
    this._btnWrap = document.getElementById("btn-doc-wrap");
    this._btnZoomOut = document.getElementById("btn-doc-font-dec");
    this._btnZoomIn = document.getElementById("btn-doc-font-inc");
    this._btnCopy = document.getElementById("btn-doc-copy");
    this._btnDownload = document.getElementById("btn-doc-download");
    this._btnOpenNative = document.getElementById("btn-doc-open-native");
    this._btnClose = document.getElementById("btn-doc-close");

    this._stateLoading = document.getElementById("doc-loading");
    this._loadingText = document.getElementById("doc-loading-text");
    this._stateError = document.getElementById("doc-error");
    this._errorText = document.getElementById("doc-error-text");

    this._codeShell = document.getElementById("doc-code-shell");
    this._gutter = document.getElementById("doc-gutter");
    this._codeEl = document.getElementById("doc-code-content");
    this._mdShell = document.getElementById("doc-md-shell");
    this._mdBody = document.getElementById("doc-md-body");

    this._statusSource = document.getElementById("doc-status-source");
    this._statusTruncated = document.getElementById("doc-status-truncated");
    this._statusLines = document.getElementById("doc-status-lines");
    this._statusEncoding = document.getElementById("doc-status-encoding");
    this._statusLang = document.getElementById("doc-status-lang");
    this._statusSize = document.getElementById("doc-status-size");

    this._bindEvents();
  }

  get isOpen() {
    return Boolean(this._modal && !this._modal.hidden);
  }

  _bindEvents() {
    if (!this._modal) return;

    this._btnClose?.addEventListener("click", () => this.close());
    this._modal.addEventListener("click", (ev) => {
      if (ev.target === this._modal) this.close();
    });

    this._btnWrap?.addEventListener("click", () => {
      this._wrap = !this._wrap;
      this._syncWrapUi();
    });

    this._btnZoomOut?.addEventListener("click", () => {
      this._fontSize = Math.max(11, +(this._fontSize - 1).toFixed(1));
      this._applyFontSize();
    });

    this._btnZoomIn?.addEventListener("click", () => {
      this._fontSize = Math.min(22, +(this._fontSize + 1).toFixed(1));
      this._applyFontSize();
    });

    this._btnMdToggle?.addEventListener("click", () => {
      if (!this._current?.lang?.isMarkdown) return;
      this._mdMode = this._mdMode === "preview" ? "source" : "preview";
      this._renderCurrentView();
    });

    this._btnCopy?.addEventListener("click", async () => {
      if (!this._current?.text) return;
      try {
        await navigator.clipboard.writeText(this._current.text);
        this._onToast("已复制文件内容到剪贴板");
      } catch {
        this._onToast("复制失败，请手动选中复制");
      }
    });

    this._btnDownload?.addEventListener("click", async () => {
      if (!this._current?.onDownload) return;
      try {
        await this._current.onDownload();
      } catch (err) {
        this._onToast(`下载失败: ${err?.message || err}`, 3500);
      }
    });
  }

  close() {
    if (!this._modal) return;
    this._reqSeq += 1;
    this._modal.hidden = true;
    this._current = null;
  }

  _applyFontSize() {
    if (this._codeShell) {
      this._codeShell.style.setProperty("--doc-font-size", `${this._fontSize}px`);
    }
    if (this._mdBody) {
      this._mdBody.style.setProperty("--doc-font-size", `${this._fontSize}px`);
    }
  }

  _syncWrapUi() {
    if (!this._codeShell || !this._btnWrap) return;
    this._codeShell.classList.toggle("is-wrapped", this._wrap);
    this._btnWrap.classList.toggle("is-active", this._wrap);
    this._btnWrap.setAttribute("aria-pressed", this._wrap ? "true" : "false");
  }

  _showPanel(panel) {
    this._stateLoading.hidden = panel !== "loading";
    this._stateError.hidden = panel !== "error";
    this._codeShell.hidden = panel !== "code";
    this._mdShell.hidden = panel !== "markdown";
  }

  _renderCurrentView() {
    const cur = this._current;
    if (!cur) return;

    const isMd = Boolean(cur.lang?.isMarkdown);
    if (this._btnMdToggle) {
      this._btnMdToggle.hidden = !isMd;
      this._btnMdToggle.textContent = this._mdMode === "preview" ? "查看源码" : "渲染预览";
    }

    if (isMd && this._mdMode === "preview") {
      const mdSource = cur.lang.isNotebook ? formatIpynbToMarkdown(cur.text) : cur.text;
      if (mdSource != null) {
        this._mdBody.innerHTML = renderMarkdownToHtml(mdSource);
        this._mdShell.scrollTop = 0;
        this._showPanel("markdown");
        return;
      }
    }

    // Code view with line numbers
    const lines = cur.text.replace(/\r\n?/g, "\n").split("\n");
    const lineCount = lines.length;
    const nums = new Array(lineCount);
    for (let i = 0; i < lineCount; i++) nums[i] = String(i + 1);
    this._gutter.textContent = nums.join("\n");
    this._codeEl.innerHTML = highlightCodeToHtml(cur.text, cur.lang?.id || "text");
    this._codeShell.scrollTop = 0;
    this._codeShell.scrollLeft = 0;
    this._showPanel("code");
  }

  /**
   * Open a document in VS Code–style modal.
   * @param {object} opts
   * @param {string} opts.name
   * @param {string} opts.displayPath
   * @param {number} opts.size
   * @param {string} opts.sourceLabel - e.g. "云盘直读" | "压缩包内直读"
   * @param {string|null} opts.nativeUrl - optional link to pan.sjtu.edu.cn native preview
   * @param {() => Promise<{ bytes: Uint8Array, truncated?: boolean }>} opts.loadBytes
   * @param {() => Promise<void>} opts.onDownload
   */
  async open(opts) {
    if (!this._modal) return;
    const reqId = ++this._reqSeq;
    const lang = detectDocLanguage(opts.name) || LANG_DEFS.text;

    this._langDot.style.backgroundColor = lang.color;
    this._tabName.textContent = opts.name;
    this._tabName.title = opts.displayPath || opts.name;
    this._breadcrumb.textContent = opts.displayPath || opts.name;

    if (this._btnOpenNative) {
      if (opts.nativeUrl) {
        this._btnOpenNative.href = opts.nativeUrl;
        this._btnOpenNative.hidden = false;
      } else {
        this._btnOpenNative.hidden = true;
      }
    }

    this._statusSource.textContent = opts.sourceLabel || "在线阅读";
    this._statusTruncated.hidden = true;
    this._statusLines.textContent = "—";
    this._statusEncoding.textContent = "—";
    this._statusLang.textContent = lang.label;
    this._statusSize.textContent = formatBytes(opts.size || 0);

    if (this._btnMdToggle) this._btnMdToggle.hidden = true;
    this._loadingText.textContent = `正在读取 ${opts.name} ...`;
    this._applyFontSize();
    this._syncWrapUi();
    this._showPanel("loading");
    this._modal.hidden = false;

    try {
      const { bytes, truncated = false } = await opts.loadBytes();
      if (reqId !== this._reqSeq) return;

      const { text, encoding } = decodeTextBuffer(bytes);
      const lineCount = text ? text.replace(/\r\n?/g, "\n").split("\n").length : 0;

      this._current = {
        ...opts,
        lang,
        text,
        encoding,
        lineCount,
        truncated,
      };
      this._mdMode = lang.isMarkdown ? "preview" : "source";

      this._statusLines.textContent = `${lineCount.toLocaleString()} 行`;
      this._statusEncoding.textContent = encoding;
      if (truncated) {
        this._statusTruncated.textContent = `仅预览前 ${formatBytes(bytes.byteLength)}（完整请下载）`;
        this._statusTruncated.hidden = false;
      }
      this._renderCurrentView();
    } catch (err) {
      if (reqId !== this._reqSeq) return;
      this._errorText.textContent = err?.message || String(err);
      this._showPanel("error");
    }
  }
}
