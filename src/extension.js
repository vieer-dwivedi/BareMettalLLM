const vscode = require('vscode');
const ctx = require('./context');
const { McpManager } = require('./mcp');
const { ChatViewProvider } = require('./chatView');

function activate(context) {
  const output = vscode.window.createOutputChannel('Internal LLM');
  const mcp = new McpManager((m) => output.appendLine(m));
  const provider = new ChatViewProvider(context.extensionUri, mcp, output);

  async function loadMcp() {
    const servers = vscode.workspace.getConfiguration('internalLlm').get('mcpServers', {});
    await mcp.load(servers);
    provider.sendInfo();
  }
  loadMcp();

  context.subscriptions.push(
    output,
    { dispose: () => mcp.dispose() },
    vscode.window.registerWebviewViewProvider('internalLlm.chatView', provider, {
      webviewOptions: { retainContextWhenHidden: true }
    }),

    vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration('internalLlm.mcpServers')) loadMcp();
      if (e.affectsConfiguration('internalLlm.approvalMode') || e.affectsConfiguration('internalLlm.autoApprove'))
        provider.sendApprovalMode();
      if (e.affectsConfiguration('internalLlm.pace')) provider.sendPace();
      if (e.affectsConfiguration('internalLlm.model') || e.affectsConfiguration('internalLlm.apiUrl')) provider.sendModels();
    }),

    vscode.commands.registerCommand('internalLlm.openChat', () =>
      vscode.commands.executeCommand('workbench.view.extension.internalLlm')
    ),

    vscode.commands.registerCommand('internalLlm.newChat', async () => {
      try {
        // Finish a running reply first, otherwise it would save the old chat again after clearing.
        await provider.abortAndWait();
        await ctx.clearContext();
        await provider.reset();
      } catch (err) {
        vscode.window.showErrorMessage(err.message);
      }
    }),

    vscode.commands.registerCommand('internalLlm.reloadMcp', async () => {
      await loadMcp();
      vscode.window.showInformationMessage('MCP: ' + mcp.summary());
    }),

    vscode.commands.registerCommand('internalLlm.openContext', async () => {
      try {
        const doc = await vscode.workspace.openTextDocument(ctx.getContextFileUri());
        await vscode.window.showTextDocument(doc);
      } catch {
        vscode.window.showErrorMessage('No saved context yet, or no folder is open.');
      }
    }),

    vscode.commands.registerCommand('internalLlm.openMemory', async () => {
      try {
        const doc = await vscode.workspace.openTextDocument(ctx.getMemoryFileUri());
        await vscode.window.showTextDocument(doc);
      } catch {
        vscode.window.showInformationMessage('No project memory saved yet. The assistant adds notes with its "remember" tool.');
      }
    }),

    vscode.commands.registerCommand('internalLlm.clearMemory', async () => {
      try {
        await ctx.clearMemory();
        vscode.window.showInformationMessage('Project memory cleared.');
      } catch (err) {
        vscode.window.showErrorMessage(err.message);
      }
    })
  );
}

function deactivate() {}

module.exports = { activate, deactivate };
