const vscode = require('vscode');

const DIR_NAME = '.llm-context';
const FILE_NAME = 'conversation.json';
const MEMORY_NAME = 'memory.md';
const MEMORY_MAX_CHARS = 4000;

function uris() {
  const folder = vscode.workspace.workspaceFolders?.[0];
  if (!folder) {
    throw new Error('Open a folder or workspace first. Context is stored in the project directory.');
  }
  const root = folder.uri;
  return {
    dir: vscode.Uri.joinPath(root, DIR_NAME),
    file: vscode.Uri.joinPath(root, DIR_NAME, FILE_NAME),
    memory: vscode.Uri.joinPath(root, DIR_NAME, MEMORY_NAME)
  };
}

async function readText(uri) {
  const bytes = await vscode.workspace.fs.readFile(uri);
  return Buffer.from(bytes).toString('utf8');
}

/**
 * Conversation state: full message log + a rolling summary of older messages.
 * messages: [{role, content, actions?: string[], ts?}]
 * summarizedCount: how many leading messages are already folded into `summary`
 */
async function loadState() {
  const { file } = uris(); // throws if no folder is open
  try {
    const parsed = JSON.parse(await readText(file));
    return {
      messages: Array.isArray(parsed.messages) ? parsed.messages : [],
      summary: typeof parsed.summary === 'string' ? parsed.summary : '',
      summarizedCount: Number(parsed.summarizedCount) || 0
    };
  } catch {
    return { messages: [], summary: '', summarizedCount: 0 };
  }
}

async function saveState(state) {
  const { dir, file } = uris();
  await vscode.workspace.fs.createDirectory(dir);
  const payload = {
    updatedAt: new Date().toISOString(),
    summary: state.summary || '',
    summarizedCount: state.summarizedCount || 0,
    messages: state.messages
  };
  await vscode.workspace.fs.writeFile(file, Buffer.from(JSON.stringify(payload, null, 2), 'utf8'));
  await ensureGitignored();
}

/** Delete the conversation (summary included). Project memory is kept. */
async function clearContext() {
  const { file } = uris();
  try {
    await vscode.workspace.fs.delete(file);
  } catch {
    /* nothing to delete */
  }
}

/** Long-term notes the assistant learned about the project (memory.md). */
async function loadMemory() {
  try {
    return (await readText(uris().memory)).trim();
  } catch {
    return '';
  }
}

async function appendMemory(note) {
  const { dir, memory } = uris();
  const clean = String(note || '').replace(/\s+/g, ' ').trim();
  if (!clean) throw new Error('note is empty');
  let text = '';
  try {
    text = await readText(memory);
  } catch {
    /* first note */
  }
  let lines = text.split('\n').filter((l) => l.trim());
  if (!lines.includes(`- ${clean}`)) lines.push(`- ${clean}`);
  // Keep memory small: drop the oldest notes first.
  while (lines.join('\n').length > MEMORY_MAX_CHARS && lines.length > 1) lines.shift();
  await vscode.workspace.fs.createDirectory(dir);
  await vscode.workspace.fs.writeFile(memory, Buffer.from(lines.join('\n') + '\n', 'utf8'));
  await ensureGitignored();
}

async function clearMemory() {
  try {
    await vscode.workspace.fs.delete(uris().memory);
  } catch {
    /* nothing to delete */
  }
}

/** Keep context out of git by writing a .gitignore inside the context folder. */
async function ensureGitignored() {
  const { dir } = uris();
  const gi = vscode.Uri.joinPath(dir, '.gitignore');
  try {
    await vscode.workspace.fs.stat(gi);
  } catch {
    await vscode.workspace.fs.writeFile(gi, Buffer.from('*\n', 'utf8'));
  }
}

function getContextFileUri() {
  return uris().file;
}

function getMemoryFileUri() {
  return uris().memory;
}

module.exports = {
  loadState,
  saveState,
  clearContext,
  loadMemory,
  appendMemory,
  clearMemory,
  getContextFileUri,
  getMemoryFileUri
};
