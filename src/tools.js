const vscode = require('vscode');
const cp = require('child_process');
const path = require('path');
const ctx = require('./context');
const { OMITTED } = require('./compress');

const MAX_OUT = 8000;

function workspaceRoot() {
  const f = vscode.workspace.workspaceFolders?.[0];
  if (!f) throw new Error('Open a folder first.');
  return f.uri;
}

/** Resolve a relative path inside the workspace; reject anything outside it. */
function resolveUri(rel) {
  const baseFs = workspaceRoot().fsPath;
  let target = rel || '.';
  // Models write "/main.py" for a file in the project root.
  if (/^\/[^\/]+\.\w+$/.test(target)) target = target.slice(1);
  const full = path.resolve(baseFs, target);
  const r = path.relative(baseFs, full);
  if (r.startsWith('..') || path.isAbsolute(r)) {
    throw new Error('Path is outside the workspace: ' + rel);
  }
  return vscode.Uri.file(full);
}

async function exists(uri) {
  try {
    await vscode.workspace.fs.stat(uri);
    return true;
  } catch {
    return false;
  }
}

async function readText(uri) {
  const bytes = await vscode.workspace.fs.readFile(uri);
  return Buffer.from(bytes).toString('utf8');
}

async function writeText(uri, text) {
  await vscode.workspace.fs.createDirectory(vscode.Uri.file(path.dirname(uri.fsPath)));
  await vscode.workspace.fs.writeFile(uri, Buffer.from(text, 'utf8'));
}

/** Path as shown to the user/model: relative to the workspace when possible. */
function shown(p) {
  try {
    return path.relative(workspaceRoot().fsPath, resolveUri(p).fsPath) || '.';
  } catch {
    return String(p);
  }
}

function clip(s, n) {
  s = String(s ?? '');
  return s.length > n ? s.slice(0, n) + `\n... (${s.length - n} more characters)` : s;
}

function getBuiltinTools() {
  return [
    {
      name: 'read_file',
      description: 'Read a text file in the workspace. For large files, read a line range.',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Path relative to workspace root' },
          start_line: { type: 'integer' },
          end_line: { type: 'integer' }
        },
        required: ['path']
      },
      readOnly: true,
      describe: (a) => ({ title: 'Read file: ' + shown(a.path), detail: a.path }),
      run: async (a) => {
        let text = await readText(resolveUri(a.path));
        if (a.start_line || a.end_line) {
          const start = Math.max(1, Number(a.start_line) || 1);
          text = text.split('\n').slice(start - 1, Number(a.end_line) || undefined).join('\n');
        }
        return clip(text, 20000);
      }
    },
    {
      name: 'list_directory',
      description: 'List files and folders in a workspace directory.',
      parameters: {
        type: 'object',
        properties: { path: { type: 'string', description: 'Directory relative to workspace root (default ".")' } }
      },
      readOnly: true,
      describe: (a) => ({ title: 'List directory', detail: a.path || '.' }),
      run: async (a) => {
        const entries = await vscode.workspace.fs.readDirectory(resolveUri(a.path || '.'));
        entries.sort((x, y) => x[0].localeCompare(y[0]));
        const lines = entries.slice(0, 300).map(([n, t]) => (t & vscode.FileType.Directory ? n + '/' : n));
        return lines.join('\n') || '(empty)';
      }
    },
    {
      name: 'create_file',
      description: 'Create a new file (parent folders are created). Fails if it exists unless overwrite is true.',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Path relative to workspace root' },
          content: { type: 'string', description: 'Full file content' },
          overwrite: { type: 'boolean', description: 'Replace the file if it already exists' }
        },
        required: ['path', 'content']
      },
      readOnly: false,
      describe: (a) => ({
        title: `Create file${a.overwrite ? ' (overwrite)' : ''}: ${shown(a.path)}`,
        detail: clip(a.content, 1500)
      }),
      run: async (a) => {
        if (typeof a.content !== 'string' || !a.content.trim()) {
          throw new Error(
            'content is empty. Call create_file again with the COMPLETE file content in the "content" argument (a plain string). To make a folder or a virtual environment, use run_command instead (e.g. mkdir -p dir, python3 -m venv venv).'
          );
        }
        if (a.content.startsWith(OMITTED)) {
          throw new Error('content is a context placeholder, not file content. Send the COMPLETE file content.');
        }
        const uri = resolveUri(a.path);
        if ((await exists(uri)) && !a.overwrite) {
          throw new Error('File already exists. Use edit_file, or set overwrite=true.');
        }
        await writeText(uri, a.content ?? '');
        return `Wrote ${shown(a.path)} (${a.content.length} characters)`;
      }
    },
    {
      name: 'edit_file',
      description:
        'Edit a file by replacing exact text. old_string must match exactly once unless replace_all is true.',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string' },
          old_string: { type: 'string', description: 'Exact existing text to replace' },
          new_string: { type: 'string', description: 'Replacement text' },
          replace_all: { type: 'boolean' }
        },
        required: ['path', 'old_string', 'new_string']
      },
      readOnly: false,
      describe: (a) => ({
        title: `Edit file: ${shown(a.path)}`,
        detail: `--- old\n${clip(a.old_string, 700)}\n+++ new\n${clip(a.new_string, 700)}`
      }),
      run: async (a) => {
        if (typeof a.old_string !== 'string' || typeof a.new_string !== 'string' || !a.old_string) {
          throw new Error('old_string and new_string must be non-empty strings. Use read_file first to copy exact text.');
        }
        if (a.new_string.startsWith(OMITTED)) {
          throw new Error('new_string is a context placeholder, not real text.');
        }
        const uri = resolveUri(a.path);
        const text = await readText(uri);
        const count = a.old_string ? text.split(a.old_string).length - 1 : 0;
        if (count === 0) throw new Error('old_string not found in file.');
        if (count > 1 && !a.replace_all) {
          throw new Error(`old_string matches ${count} times. Add more context or set replace_all=true.`);
        }
        const updated = a.replace_all
          ? text.split(a.old_string).join(a.new_string)
          : text.replace(a.old_string, () => a.new_string);
        await writeText(uri, updated);
        return `Edited ${shown(a.path)} (${count} replacement${count > 1 ? 's' : ''})`;
      }
    },
    {
      name: 'remember',
      description:
        'Save a short, lasting fact about the project or the user (preferences, conventions, stack, important decisions) to project memory. It is shown to you in every future chat.',
      parameters: {
        type: 'object',
        properties: { note: { type: 'string', description: 'One short sentence' } },
        required: ['note']
      },
      readOnly: true,
      describe: (a) => ({ title: 'Remember: ' + clip(a.note, 120), detail: String(a.note || '') }),
      run: async (a) => {
        await ctx.appendMemory(a.note);
        return 'Saved to project memory.';
      }
    },
    {
      name: 'run_command',
      description: 'Run a shell command in the workspace root and return its output (120s timeout).',
      parameters: {
        type: 'object',
        properties: { command: { type: 'string' } },
        required: ['command']
      },
      readOnly: false,
      describe: (a) => ({ title: 'Run command', detail: a.command }),
      run: (a, opts) =>
        new Promise((resolve) => {
          cp.exec(
            a.command,
            { cwd: workspaceRoot().fsPath, timeout: 120000, maxBuffer: 2 * 1024 * 1024, signal: opts?.signal },
            (err, stdout, stderr) => {
              const code = err ? (typeof err.code === 'number' ? err.code : 'error') : 0;
              resolve(
                clip(`exit code: ${code}\n${stdout || ''}${stderr ? '\n[stderr]\n' + stderr : ''}`, MAX_OUT)
              );
            }
          );
        })
    }
  ];
}

/** Compact tree of the workspace (2 levels) so the model knows what exists. */
async function workspaceTree(maxEntries = 60) {
  const SKIP = new Set(['node_modules', '.git', '.llm-context', '__pycache__', '.venv', 'venv', '.idea', 'dist', 'build']);
  const lines = [];
  async function walk(uri, prefix, depth) {
    let entries;
    try {
      entries = await vscode.workspace.fs.readDirectory(uri);
    } catch {
      return;
    }
    entries.sort((a, b) => a[0].localeCompare(b[0]));
    for (const [name, type] of entries) {
      if (lines.length >= maxEntries) return;
      if (SKIP.has(name)) continue;
      const isDir = !!(type & vscode.FileType.Directory);
      lines.push(prefix + name + (isDir ? '/' : ''));
      if (isDir && depth < 2) await walk(vscode.Uri.joinPath(uri, name), prefix + '  ', depth + 1);
    }
  }
  await walk(workspaceRoot(), '', 1);
  if (lines.length >= maxEntries) lines.push('...');
  return lines.join('\n') || '(empty folder)';
}

function toOpenAiDef(tool) {
  return {
    type: 'function',
    function: { name: tool.name, description: tool.description, parameters: tool.parameters }
  };
}

module.exports = { getBuiltinTools, toOpenAiDef, workspaceTree };
