/**
 * Small models often print the code instead of calling a tool. Rather than asking them to
 * generate it all again (slow, and it can loop), save the code they already wrote.
 * Returns null whenever the target file or the code is ambiguous.
 */
const EXTENSIONS = {
  py: ['python', 'py', 'python3'],
  js: ['javascript', 'js', 'node'],
  jsx: ['jsx', 'javascript'],
  ts: ['typescript', 'ts'],
  tsx: ['tsx', 'typescript'],
  json: ['json'],
  html: ['html'],
  css: ['css'],
  md: ['markdown', 'md'],
  txt: ['text', 'txt', 'plaintext'],
  yaml: ['yaml', 'yml'],
  yml: ['yaml', 'yml'],
  toml: ['toml'],
  sh: ['bash', 'sh', 'shell'],
  sql: ['sql'],
  java: ['java'],
  c: ['c'],
  cpp: ['cpp', 'c++'],
  go: ['go', 'golang'],
  rs: ['rust', 'rs']
};
// Product names that look like file names.
const NOT_FILES = new Set(['node.js', 'vue.js', 'next.js', 'express.js', 'react.js', 'three.js', 'd3.js', 'chart.js']);

const FILE_NAME = new RegExp(
  `(?<![\\w.\\-/:])((?:\\.?/)?(?:[\\w.\\-]+/)*[\\w\\-][\\w.\\-]*\\.(?:${Object.keys(EXTENSIONS).join('|')}))(?![\\w/])`,
  'gi'
);

function fileNames(text) {
  const found = [...String(text || '').matchAll(FILE_NAME)]
    // "/main.py" in a chat message means main.py in the project root.
    .map((m) => m[1].replace(/^\.?\//, ''))
    .filter((name) => !NOT_FILES.has(name.toLowerCase()));
  return [...new Set(found)];
}

/** Only complete (closed) fenced blocks: a cut-off block must never be written to disk. */
function codeBlocks(text) {
  return [...String(text || '').matchAll(/^[ \t]*```([\w+-]*)[^\n]*\n([\s\S]*?)^[ \t]*```[ \t]*$/gm)].map((m) => ({
    lang: m[1].toLowerCase(),
    code: m[2]
  }));
}

/** @returns {{path:string, content:string}|null} */
function recoverWrite(userText, reply) {
  const blocks = codeBlocks(reply);
  if (!blocks.length) return null;
  let names = fileNames(userText);
  if (!names.length) names = fileNames(String(reply).replace(/```[\s\S]*?```/g, ' '));
  if (names.length !== 1) return null;

  const path = names[0];
  const languages = EXTENSIONS[path.split('.').pop().toLowerCase()];
  let matches = blocks.filter((b) => languages.includes(b.lang));
  if (!matches.length) matches = blocks.filter((b) => !b.lang);
  if (matches.length !== 1 || !matches[0].code.trim()) return null;
  return { path, content: matches[0].code };
}

module.exports = { recoverWrite, codeBlocks, fileNames };
