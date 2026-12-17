import * as assert from 'assert';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import * as vscode from 'vscode';
import { WorkspaceIndex } from '../workspaceIndex';

function updateFile(index: WorkspaceIndex, uri: vscode.Uri): Promise<void> {
	const update = Reflect.get(index, 'updateFile') as (uri: vscode.Uri) => Promise<void>;
	return Reflect.apply(update, index, [uri]) as Promise<void>;
}

function updateDocument(index: WorkspaceIndex, document: vscode.TextDocument): Promise<void> {
	const update = Reflect.get(index, 'updateDocument') as (document: vscode.TextDocument) => Promise<void>;
	return Reflect.apply(update, index, [document]) as Promise<void>;
}

suite('Workspace symbol index', () => {
	test('resolves symbols according to scope and kind boundaries', async () => {
		const workspaceRoot = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath ?? path.resolve(__dirname, '..', '..');
		const file = path.join(workspaceRoot, `workspace-index-scope-${process.pid}.rb`);
		const source = [
			'outer = 1',
			'class Wallet',
			'end',
			'class Example',
			'  class_local = 2',
			'  def run(argument)',
			'    method_local = 3',
			'    before_argument = argument',
			'    argument = "reassigned"',
			'    values.each do |item|',
			'      block_local = item',
			'      helper',
			'      Example',
			'    end',
			'  end',
			'  def helper',
			'  end',
			'  def Wallet.credit(amount)',
			'  end',
			'  def Payments::Wallet.debit amount',
			'  end',
			'  def Wallet::refund(amount)',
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
			assert.strictEqual(index.findSymbol(file, 8, 'argument')?.kind, 'param');
			assert.strictEqual(index.findSymbol(file, 9, 'argument')?.kind, 'lvar');
			assert.strictEqual(index.findSymbol(file, 10, 'argument')?.kind, 'lvar');
			assert.strictEqual(index.findSymbol(file, 10, 'argument')?.inferredType, 'String');
			assert.strictEqual(index.findSymbol(file, 11, 'method_local')?.kind, 'lvar');
			assert.strictEqual(index.findSymbol(file, 11, 'item')?.kind, 'param');
			assert.strictEqual(index.findSymbol(file, 11, 'block_local')?.kind, 'lvar');
			assert.strictEqual(index.findSymbol(file, 11, 'outer'), undefined);
			assert.strictEqual(index.findSymbol(file, 11, 'class_local'), undefined);
			assert.strictEqual(index.findSymbol(file, 11, 'helper')?.kind, 'method');
			assert.strictEqual(index.findSymbol(file, 11, 'Example')?.kind, 'class');
			assert.strictEqual(index.findSymbol(file, 18, 'Wallet.credit')?.kind, 'method');
			assert.strictEqual(index.findSymbol(file, 20, 'Payments::Wallet.debit')?.kind, 'method');
			assert.strictEqual(index.findSymbol(file, 22, 'Wallet::refund')?.kind, 'method');
			assert.strictEqual(index.findSymbol(file, 24, 'Wallet')?.kind, 'class');
		} finally {
			index.dispose();
			rmSync(file, { force: true });
		}
	});

	test('does not let stale disk reads overwrite newer document or removal state', async () => {
		const workspaceRoot = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath ?? path.resolve(__dirname, '..', '..');
		const firstFile = path.join(workspaceRoot, `workspace-index-race-document-${process.pid}.rb`);
		const secondFile = path.join(workspaceRoot, `workspace-index-race-remove-${process.pid}.rb`);
		let release: (() => void) | undefined;
		const gate = new Promise<void>(resolve => { release = resolve; });
		const index = new WorkspaceIndex(async () => {
			await gate;
			return Buffer.from('old_value = 1');
		});
		writeFileSync(firstFile, 'old_value = 1');
		writeFileSync(secondFile, 'old_value = 1');

		try {
			const firstRead = updateFile(index, vscode.Uri.file(firstFile));
			const secondRead = updateFile(index, vscode.Uri.file(secondFile));
			const document = await vscode.workspace.openTextDocument(vscode.Uri.file(firstFile));
			const edit = new vscode.WorkspaceEdit();
			edit.replace(document.uri, new vscode.Range(document.positionAt(0), document.positionAt(document.getText().length)),
				'new_value = 2');
			assert.ok(await vscode.workspace.applyEdit(edit));
			await updateDocument(index, document);

			const remove = Reflect.get(index, 'remove') as (filePath: string) => void;
			Reflect.apply(remove, index, [secondFile]);
			release!();
			await Promise.all([firstRead, secondRead]);

			assert.strictEqual(index.findSymbol(firstFile, 1, 'new_value')?.kind, 'lvar');
			assert.strictEqual(index.findSymbol(firstFile, 1, 'old_value'), undefined);
			assert.deepStrictEqual(index.getScopeAt(secondFile, 1), []);
		} finally {
			release?.();
			index.dispose();
			rmSync(firstFile, { force: true });
			rmSync(secondFile, { force: true });
		}
	});

	test('isolates file read failures from index updates', async () => {
		const file = path.join(
			vscode.workspace.workspaceFolders?.[0]?.uri.fsPath ?? path.resolve(__dirname, '..', '..'),
			`workspace-index-unreadable-${process.pid}.rb`
		);
		const index = new WorkspaceIndex(async () => {
			throw vscode.FileSystemError.NoPermissions(file);
		});
		try {
			await updateFile(index, vscode.Uri.file(file));
			assert.deepStrictEqual(index.getScopeAt(file, 1), []);
		} finally {
			index.dispose();
		}
	});

	test('reloads disk content when a dirty Ruby document closes before its debounce', async () => {
		const file = path.join(
			vscode.workspace.workspaceFolders?.[0]?.uri.fsPath ?? path.resolve(__dirname, '..', '..'),
			`workspace-index-close-${process.pid}.rb`
		);
		writeFileSync(file, 'saved_value = 1');
		const index = new WorkspaceIndex();

		try {
			await index.initialize();
			const document = await vscode.workspace.openTextDocument(vscode.Uri.file(file));
			await vscode.window.showTextDocument(document);
			const edit = new vscode.WorkspaceEdit();
			edit.replace(document.uri, new vscode.Range(document.positionAt(0), document.positionAt(document.getText().length)),
				'discarded_value = 2');
			assert.ok(await vscode.workspace.applyEdit(edit));
			assert.strictEqual(document.isDirty, true);

			await vscode.commands.executeCommand('workbench.action.revertAndCloseActiveEditor');
			await new Promise(resolve => setTimeout(resolve, 350));

			assert.strictEqual(index.findSymbol(file, 1, 'saved_value')?.kind, 'lvar');
			assert.strictEqual(index.findSymbol(file, 1, 'discarded_value'), undefined);
		} finally {
			index.dispose();
			rmSync(file, { force: true });
		}
	});

	test('indexes Ruby documents opened outside the workspace without an edit', async () => {
		const directory = mkdtempSync(path.join(os.tmpdir(), 'picoruby-workspace-index-'));
		const file = path.join(directory, 'external.rb');
		writeFileSync(file, 'external_value = 1');
		const index = new WorkspaceIndex();

		try {
			await index.initialize();
			const document = await vscode.workspace.openTextDocument(vscode.Uri.file(file));
			await new Promise(resolve => setTimeout(resolve, 350));

			assert.strictEqual(index.findSymbol(file, 1, 'external_value')?.inferredType, 'Integer');
			assert.strictEqual(document.isDirty, false);
		} finally {
			index.dispose();
			rmSync(directory, { recursive: true, force: true });
		}
	});

	test('uses only local declarations visible at the requested line', async () => {
		const file = path.join(
			vscode.workspace.workspaceFolders?.[0]?.uri.fsPath ?? path.resolve(__dirname, '..', '..'),
			`workspace-index-visibility-${process.pid}.rb`
		);
		const source = [
			'value = 1',
			'current = value',
			'value = "text"',
			'later = value',
			'future_method',
			'FutureConstant',
			'def future_method',
			'end',
			'class FutureConstant',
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

			assert.strictEqual(index.findSymbol(file, 2, 'value')?.inferredType, 'Integer');
			assert.strictEqual(index.findSymbol(file, 4, 'value')?.inferredType, 'String');
			assert.strictEqual(index.findSymbol(file, 5, 'future_method')?.kind, 'method');
			assert.strictEqual(index.findSymbol(file, 6, 'FutureConstant')?.kind, 'class');
		} finally {
			index.dispose();
			rmSync(file, { force: true });
		}
	});

	test('keeps instance and class variables within their owning class or module', async () => {
		const file = path.join(
			vscode.workspace.workspaceFolders?.[0]?.uri.fsPath ?? path.resolve(__dirname, '..', '..'),
			`workspace-index-owner-${process.pid}.rb`
		);
		const source = [
			'@global_value = "global"',
			'class A',
			'  def initialize',
			'    @value = 1',
			'    @@shared = "A"',
			'  end',
			'  def read',
			'    @value',
			'    @@shared',
			'  end',
			'  class Nested',
			'    @nested = :nested',
			'  end',
			'  def nested_reader',
			'    @nested',
			'  end',
			'end',
			'class B',
			'  def read',
			'    @value',
			'    @@shared',
			'    @global_value',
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

			assert.strictEqual(index.findSymbol(file, 8, '@value')?.inferredType, 'Integer');
			assert.strictEqual(index.findSymbol(file, 9, '@@shared')?.inferredType, 'String');
			assert.strictEqual(index.findSymbol(file, 15, '@nested'), undefined);
			assert.strictEqual(index.findSymbol(file, 20, '@value'), undefined);
			assert.strictEqual(index.findSymbol(file, 21, '@@shared'), undefined);
			assert.strictEqual(index.findSymbol(file, 22, '@global_value'), undefined);
			assert.strictEqual(index.findSymbol(file, 26, '@value'), undefined);
			assert.strictEqual(index.findSymbol(file, 26, '@@shared'), undefined);
		} finally {
			index.dispose();
			rmSync(file, { force: true });
		}
	});
});
