import * as assert from 'assert';
import { rmSync, writeFileSync } from 'node:fs';
import * as path from 'node:path';
import * as vscode from 'vscode';
import { WorkspaceIndex } from '../workspaceIndex';

suite('Workspace symbol index', () => {
	test('keeps locals inside Ruby local scope boundaries', async () => {
		const workspaceRoot = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath ?? path.resolve(__dirname, '..', '..');
		const file = path.join(workspaceRoot, `workspace-index-scope-${process.pid}.rb`);
		const source = [
			'outer = 1',
			'class Example',
			'  class_local = 2',
			'  def run(argument)',
			'    method_local = 3',
			'    values.each do |item|',
			'      block_local = item',
			'      helper',
			'      Example',
			'    end',
			'  end',
			'  def helper',
			'  end',
			'end'
		].join('\n');
		writeFileSync(file, source);
		const index = new WorkspaceIndex();

		try {
			await index.initialize();
			const document = await vscode.workspace.openTextDocument(vscode.Uri.file(file));
			const edit = new vscode.WorkspaceEdit();
			edit.insert(document.uri, document.positionAt(document.getText().length), '\n');
			assert.ok(await vscode.workspace.applyEdit(edit));
			await new Promise(resolve => setTimeout(resolve, 350));

			assert.strictEqual(index.findSymbol(file, 1, 'outer')?.kind, 'lvar');
			assert.strictEqual(index.findSymbol(file, 7, 'argument')?.kind, 'param');
			assert.strictEqual(index.findSymbol(file, 7, 'method_local')?.kind, 'lvar');
			assert.strictEqual(index.findSymbol(file, 7, 'item')?.kind, 'param');
			assert.strictEqual(index.findSymbol(file, 7, 'block_local')?.kind, 'lvar');
			assert.strictEqual(index.findSymbol(file, 7, 'outer'), undefined);
			assert.strictEqual(index.findSymbol(file, 7, 'class_local'), undefined);
			assert.strictEqual(index.findSymbol(file, 7, 'helper')?.kind, 'method');
			assert.strictEqual(index.findSymbol(file, 7, 'Example')?.kind, 'class');
		} finally {
			index.dispose();
			rmSync(file, { force: true });
		}
	});
});
